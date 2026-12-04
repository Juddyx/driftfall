/*
 * Driftfall — network protocol, shared by server, browser client and load test.
 *
 * Server -> client: per-client snapshots at 20 Hz (every 3 sim ticks) with
 *   interest management (only things near the player), pickup deltas and events.
 * Client -> server: one input per local 60 Hz tick, with a sequence number.
 * Client: predicts its own movement with Sim.moveStep (the exact server code),
 *   reconciles on every snapshot, and renders everyone else interpolated
 *   INTERP_TICKS in the past.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./sim.js'));
  else root.Net = factory(root.Sim);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Sim) {
  'use strict';

  const SNAP_EVERY = 3;          // ticks between snapshots (20 Hz)
  const INTEREST_R = 1400;       // world units around the player that get sent
  const INTERP_TICKS = 6;        // others are drawn 100 ms in the past
  const WTYPES = ['fists'].concat(Sim.GUN_TYPES);
  const WIDX = {}; WTYPES.forEach((t, i) => { WIDX[t] = i; });
  const KINDS = ['weapon', 'ammo', 'health', 'shield'];
  const KIDX = { weapon: 0, ammo: 1, health: 2, shield: 3 };
  const STAGES = ['wait', 'shrink', 'done'];
  const GLOBAL_EVENTS = { kill: 1, zone: 1, drop_incoming: 1, drop_landed: 1, over: 1 };

  let Net_DEBUG = null;
  const r1 = (v) => Math.round(v * 10) / 10;
  const r2 = (v) => Math.round(v * 100) / 100;
  const r3 = (v) => Math.round(v * 1000) / 1000;

  // ------------------------------------------------------------- inputs
  /** Quantise an input the same way on both ends (prediction must match the server). */
  function packInput(seq, inp) {
    return { t: 'i', q: seq, mx: r3(inp.mx || 0), my: r3(inp.my || 0), a: r3(inp.aim || 0),
      f: inp.fire ? 1 : 0, sl: inp.slot === 0 || inp.slot === 1 ? inp.slot : -1, it: inp.interact | 0, rl: inp.reload | 0 };
  }
  /** Server side: validate an untrusted input message into a sim input. */
  function unpackInput(m) {
    const num = (v, lo, hi) => (typeof v === 'number' && isFinite(v) ? Math.max(lo, Math.min(hi, v)) : 0);
    return {
      seq: Number.isInteger(m.q) ? m.q : -1,
      inp: { mx: num(m.mx, -1, 1), my: num(m.my, -1, 1), aim: num(m.a, -10, 10), fire: m.f === 1,
        slot: m.sl === 0 || m.sl === 1 ? m.sl : -1, interact: Number.isInteger(m.it) ? m.it : 0, reload: Number.isInteger(m.rl) ? m.rl : 0 },
    };
  }

  // ------------------------------------------------------------- server
  const encWeapon = (w) => (w ? [WIDX[w.type], w.mag, w.ammo] : 0);
  const encPickup = (k) => [k.id, KIDX[k.kind], k.type ? WIDX[k.type] : 0, r1(k.x), r1(k.y), k.gold ? 1 : 0];

  function encodeStart(s, playerId) {
    return {
      t: 'start', id: playerId, seed: s.seed, mapSeed: s.mapSeed, k: s.tick,
      roster: s.players.map(p => [p.name, p.color]),
      pickups: s.pickups.map(encPickup),
    };
  }

  /** One per match on the server. */
  class SnapshotEncoder {
    constructor(s) {
      this.known = new Set(s.pickups.map(k => k.id));
      this.events = [];
    }
    /** call after every Sim.step */
    collect(s) {
      for (const e of s.events) { const c = Object.assign({}, e); c.k = s.tick; this.events.push(c); }
    }
    /** call once per snapshot interval, before forClient */
    beginSnapshot(s) {
      const add = [], cur = new Set();
      for (const k of s.pickups) { cur.add(k.id); if (!this.known.has(k.id)) add.push(encPickup(k)); }
      const rem = [];
      for (const id of this.known) if (!cur.has(id)) rem.push(id);
      this.known = cur;
      this.delta = { add, rem };
    }
    endSnapshot() { this.events = []; }

    /** Who a client's camera is on: themselves, or who they spectate after dying. */
    static focusFor(s, id, prev) {
      const me = s.players[id];
      if (me.alive) return id;
      const cand = prev >= 0 && s.players[prev].alive ? prev : (me.killer >= 0 && s.players[me.killer].alive ? me.killer : -1);
      if (cand >= 0) return cand;
      let best = -1;
      for (const p of s.players) if (p.alive && (best < 0 || p.kills > s.players[best].kills)) best = p.id;
      return best < 0 ? id : best;
    }

    forClient(s, id, ack, focusId) {
      const me = s.players[id], f = s.players[focusId];
      const R2 = INTEREST_R * INTEREST_R;
      const near = (x, y) => (x - f.x) * (x - f.x) + (y - f.y) * (y - f.y) < R2;
      const z = s.zone;
      const players = [];
      for (const q of s.players) {
        if (!q.alive || q.id === id || !near(q.x, q.y)) continue;
        // hidden in a bush: not even sent, unless close to the viewer
        if (q.hidden && q.id !== focusId && Math.hypot(q.x - f.x, q.y - f.y) > Sim.BUSH_REVEAL_DIST) continue;
        const w = q.slots[q.cur];
        const flags = (q.hidden ? 1 : 0) | (q.moving ? 2 : 0) | (q.fireCd > 0.3 ? 4 : 0);
        players.push([q.id, r1(q.x), r1(q.y), r2(q.angle), Math.ceil(q.hp), Math.ceil(q.shield), flags,
          w && Sim.hasAmmo(w) ? WIDX[w.type] : 0, r2(q.drop), q.kills]);
      }
      const proj = [];
      for (const b of s.projectiles) {
        if (near(b.x, b.y)) proj.push([b.id, WIDX[b.type], r1(b.x), r1(b.y), r1(b.vx), r1(b.vy), r1(b.travel), b.range]);
      }
      const events = [];
      for (const e of this.events) {
        if (GLOBAL_EVENTS[e.t] || e.id === id || e.by === id) { events.push(e); continue; }
        let x = e.x, y = e.y;
        if (x === undefined && e.id !== undefined) { const p = s.players[e.id]; x = p.x; y = p.y; }
        if (x !== undefined && near(x, y)) events.push(e);
      }
      const msg = {
        t: 's', k: s.tick, a: ack, n: s.aliveCount, o: s.over ? 1 : 0, w: s.winner, f: focusId,
        z: [r1(z.x), r1(z.y), r1(z.r), r1(z.nx), r1(z.ny), r1(z.nr), STAGES.indexOf(z.stage), r2(z.tEnd), z.phase],
        // own player at full precision (prediction is reconciled against it)
        m: [me.x, me.y, Math.ceil(me.hp), Math.ceil(me.shield), me.cur, encWeapon(me.slots[0]), encWeapon(me.slots[1]),
          r2(me.reloadT), r2(me.fireCd), me.drop, me.kills, Math.round(me.dmg), me.alive ? 1 : 0, me.place, r2(me.deathT), r2(me.angle), me.killer],
        p: players, b: proj,
        d: s.drops.map(d => [d.id, r1(d.x), r1(d.y), d.landT]),
        e: events,
      };
      if (this.delta.add.length) msg.pa = this.delta.add;
      if (this.delta.rem.length) msg.pr = this.delta.rem;
      return msg;
    }
  }

  // ------------------------------------------------------------- client
  const decWeapon = (a) => (a ? { type: WTYPES[a[0]], mag: a[1], ammo: a[2] } : null);
  const decPickup = (a) => ({ id: a[0], kind: KINDS[a[1]], type: a[1] === 0 ? WTYPES[a[2]] : undefined, x: a[3], y: a[4], gold: !!a[5] });
  const lerp = (a, b, t) => a + (b - a) * t;
  function lerpAngle(a, b, t) {
    let d = b - a;
    while (d > Math.PI) d -= 2 * Math.PI;
    while (d < -Math.PI) d += 2 * Math.PI;
    return a + d * t;
  }

  /**
   * Client-side match state. Feed it server messages and local inputs; read
   * `view`, which has the same shape the renderer uses for an offline match.
   */
  class NetClient {
    constructor(start, nowMs) {
      this.id = start.id;
      this.map = Sim.getMap(start.mapSeed);
      this.seq = 0;
      this.pending = [];           // inputs not yet acknowledged: {seq, mx, my, x, y}
      this.snaps = [];             // snapshot buffer for interpolation
      this.latest = null;
      this.offset = start.k - nowMs * 0.06;
      this.haveClock = false;
      this.evq = [];               // events waiting for render time
      this.offX = 0; this.offY = 0; // visual smoothing of prediction corrections
      this.stats = { snaps: 0, predN: 0, predSum: 0, predMax: 0, predBig: 0, gapMax: 0, lastArrive: 0 };
      this.pred = { x: 0, y: 0, drop: Sim.DROP_TIME, slots: [null, null], cur: 0, moving: false, moved: 0, wantMove: 0 };
      const pickups = new Map();
      for (const a of start.pickups) { const k = decPickup(a); pickups.set(k.id, k); }
      this.pickupMap = pickups;
      this.view = {
        map: this.map, tick: start.k, time: start.k / 60, events: [],
        players: start.roster.map((r, i) => ({
          id: i, name: r[0], color: r[1], alive: true, culled: true, x: 0, y: 0, px: 0, py: 0, angle: 0,
          hp: 100, shield: 0, slots: [null, null], cur: 0, reloadT: 0, fireCd: 0, drop: Sim.DROP_TIME,
          hidden: false, moving: false, kills: 0, dmg: 0, place: 0, deathT: 0, killer: -1,
        })),
        projectiles: [], pickups: Array.from(pickups.values()), drops: [],
        zone: { x: 1500, y: 1500, r: 2200, nx: 1500, ny: 1500, nr: 1200, stage: 'wait', tEnd: 0, phase: 0, dps: 0 },
        aliveCount: start.roster.length, over: false, winner: -1, stats: {},
      };
      this.started = false;        // true after the first snapshot
      this.aim = 0;
    }

    /** Local 60 Hz tick: predict own movement and return the message to send. */
    localInput(inp) {
      const msg = packInput(++this.seq, inp);
      this.aim = msg.a;
      const me = this.view.players[this.id];
      if (this.started && me.alive) {
        const p = this.pred;
        p.drop = Math.max(0, p.drop - Sim.DT);
        Sim.moveStep(this.map, p, msg.mx, msg.my);
        this.pending.push({ seq: msg.q, mx: msg.mx, my: msg.my, x: p.x, y: p.y });
        if (this.pending.length > 240) this.pending.shift();
      }
      return msg;
    }

    onSnapshot(m, nowMs) {
      const st = this.stats;
      st.snaps++;
      if (st.lastArrive) st.gapMax = Math.max(st.gapMax, nowMs - st.lastArrive);
      st.lastArrive = nowMs;
      // server clock: keep the earliest-arriving estimate, drift down slowly
      const sample = m.k - nowMs * 0.06;
      if (!this.haveClock || sample > this.offset || this.offset - sample > 40) { this.offset = sample; this.haveClock = true; }
      else this.offset -= 0.02;

      // pickups (applied immediately)
      if (m.pa) for (const a of m.pa) { const k = decPickup(a); this.pickupMap.set(k.id, k); }
      if (m.pr) for (const id of m.pr) this.pickupMap.delete(id);
      if (m.pa || m.pr) this.view.pickups = Array.from(this.pickupMap.values());

      // own player: reconcile prediction
      const mm = m.m;
      const p = this.pred;
      const slots = [decWeapon(mm[5]), decWeapon(mm[6])];
      if (!this.started) { p.x = mm[0]; p.y = mm[1]; this.started = true; }
      const i = this.pending.findIndex(e => e.seq === m.a);
      if (i >= 0) {
        const err = Math.hypot(this.pending[i].x - mm[0], this.pending[i].y - mm[1]);
        st.predN++; st.predSum += err; st.predMax = Math.max(st.predMax, err);
        if (err > 1) st.predBig++;
        if (err > 10) st.predHuge = (st.predHuge || 0) + 1;
        if (err > 1 && Net_DEBUG) Net_DEBUG(err, this.pending[i], mm, this);
      }
      this.pending = this.pending.filter(e => e.seq > m.a);
      const ox = p.x, oy = p.y;
      p.x = mm[0]; p.y = mm[1]; p.drop = mm[9]; p.slots = slots; p.cur = mm[4];
      for (const e of this.pending) {
        p.drop = Math.max(0, p.drop - Sim.DT);
        Sim.moveStep(this.map, p, e.mx, e.my);
        e.x = p.x; e.y = p.y;
      }
      this.offX += ox - p.x; this.offY += oy - p.y;
      if (Math.hypot(this.offX, this.offY) > 120) { this.offX = 0; this.offY = 0; } // teleport: snap

      const me = this.view.players[this.id];
      me.hp = mm[2]; me.shield = mm[3]; me.cur = mm[4]; me.slots = slots;
      me.reloadT = mm[7]; me.fireCd = mm[8]; me.drop = mm[9]; me.kills = mm[10]; me.dmg = mm[11];
      me.alive = mm[12] === 1; me.place = mm[13]; me.deathT = mm[14]; me.killer = mm[16];
      if (!me.alive) { me.angle = mm[15]; }

      // events: about me -> now, everything else -> when render time reaches them
      for (const e of m.e) {
        if (e.id === this.id || e.by === this.id || e.t === 'over') this.view.events.push(e);
        else this.evq.push(e);
      }
      this.view.aliveCount = m.n; this.view.over = m.o === 1; this.view.winner = m.w;
      this.focus = m.f;
      this.snaps.push(m);
      if (this.snaps.length > 40) this.snaps.shift();
      this.latest = m;
    }

    /** Build the view for this render frame. Returns view (with .events to handle). */
    frame(nowMs, dt) {
      const v = this.view;
      if (!this.latest) return v;
      const newest = this.latest.k;
      let rt = nowMs * 0.06 + this.offset - INTERP_TICKS;
      rt = Math.min(rt, newest);
      rt = Math.max(rt, this.snaps[0].k);
      // find bracketing snapshots
      let a = this.snaps[0], b = null;
      for (let i = 0; i < this.snaps.length; i++) {
        if (this.snaps[i].k <= rt) { a = this.snaps[i]; b = this.snaps[i + 1] || null; }
      }
      const t = b ? (rt - a.k) / (b.k - a.k) : 0;
      v.tick = rt; v.time = rt / 60;
      // zone
      const za = a.z, zb = b ? b.z : a.z, z = v.zone;
      z.x = lerp(za[0], zb[0], t); z.y = lerp(za[1], zb[1], t); z.r = lerp(za[2], zb[2], t);
      z.nx = za[3]; z.ny = za[4]; z.nr = za[5]; z.stage = STAGES[za[6]]; z.tEnd = za[7]; z.phase = za[8];
      // other players
      for (const p of v.players) if (p.id !== this.id) p.culled = true;
      const bmap = new Map();
      if (b) for (const q of b.p) bmap.set(q[0], q);
      for (const qa of a.p) {
        const p = v.players[qa[0]];
        const qb = bmap.get(qa[0]) || qa;
        p.culled = false; p.alive = true;
        p.x = lerp(qa[1], qb[1], t); p.y = lerp(qa[2], qb[2], t); p.px = p.x; p.py = p.y;
        p.angle = lerpAngle(qa[3], qb[3], t);
        p.hp = qa[4]; p.shield = qa[5];
        p.hidden = !!(qa[6] & 1); p.moving = !!(qa[6] & 2); p.fireCd = qa[6] & 4 ? 0.4 : 0;
        p.slots[0] = qa[7] ? { type: WTYPES[qa[7]], mag: 1, ammo: 0 } : null; p.cur = 0;
        p.drop = lerp(qa[8], qb[8], t); p.kills = qa[9];
      }
      // own player: predicted position plus decaying correction offset
      const me = v.players[this.id];
      me.culled = false;
      const decay = Math.pow(0.0005, dt || 0.016); // ~halves every 90 ms
      this.offX *= decay; this.offY *= decay;
      if (me.alive) {
        me.x = this.pred.x + this.offX; me.y = this.pred.y + this.offY; me.px = me.x; me.py = me.y;
        me.angle = this.aim; me.moving = this.pred.moving;
      }
      // projectiles: straight-line motion from snapshot a
      const dtT = (rt - a.k) / 60;
      v.projectiles = [];
      for (const q of a.b) {
        const sp = Math.hypot(q[4], q[5]), travel = q[6] + sp * dtT;
        if (travel > q[7]) continue;
        v.projectiles.push({ id: q[0], type: WTYPES[q[1]], x: q[2] + q[4] * dtT, y: q[3] + q[5] * dtT, vx: q[4], vy: q[5], travel, range: q[7] });
      }
      v.drops = a.d.map(d => ({ id: d[0], x: d[1], y: d[2], landT: d[3] }));
      // release events that are due
      const keep = [];
      for (const e of this.evq) { if (e.k <= rt) v.events.push(e); else keep.push(e); }
      this.evq = keep;
      return v;
    }

    takeEvents() { const e = this.view.events; this.view.events = []; return e; }
  }

  return { setDebug: (f) => { Net_DEBUG = f; }, SNAP_EVERY, INTEREST_R, INTERP_TICKS, WTYPES, packInput, unpackInput, encodeStart, SnapshotEncoder, NetClient };
});
