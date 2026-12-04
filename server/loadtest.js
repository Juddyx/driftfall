#!/usr/bin/env node
/*
 * Driftfall load test: starts a server, connects simulated players over real
 * WebSockets with artificial latency, and plays consecutive matches.
 *
 *   node server/loadtest.js                      # 32 clients, 20 matches, real time (~90 min)
 *   node server/loadtest.js --matches 2 --speed 4    # quick check
 *
 * Options: --clients 32 --matches 20 --speed 1 --ping 100-150 --port 0
 *
 * Each simulated client runs the real client netcode (prediction,
 * reconciliation, interpolation) and a simple AI on what it receives.
 * Checks per match:
 *  - server stays up, logs no errors, keeps up with 60 Hz
 *  - every client sees the match end, with the same winner
 *  - replay: re-simulating the recorded inputs reproduces the server's final state
 *  - prediction: own-position mispredictions stay small (no desync)
 */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Sim = require('../sim.js');
const Net = require('../netcode.js');
const { replay } = require('./replay.js');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : def;
}
const CLIENTS = +arg('clients', 32);
const MATCHES = +arg('matches', 20);
const SPEED = +arg('speed', 1);
const [PING_LO, PING_HI] = arg('ping', '100-150').split('-').map(Number);
const PORT = +arg('port', 20000 + Math.floor(Math.random() * 20000));
const replayDir = fs.mkdtempSync(path.join(os.tmpdir(), 'driftfall-replays-'));
const vnow = () => performance.now() * SPEED;          // "virtual" ms (server time scale)

// ------------------------------------------------------------- server process
const srv = spawn(process.execPath, [path.join(__dirname, 'server.js'), '--port', String(PORT),
  '--lobby-wait', '3', '--speed', String(SPEED), '--replays', replayDir], { stdio: ['ignore', 'pipe', 'pipe'] });
let srvLog = '';
let srvDead = false;
srv.stdout.on('data', d => { srvLog += d; });
srv.stderr.on('data', d => { srvLog += d; });
srv.on('exit', (code) => { srvDead = true; if (!finished) fail(`server exited with code ${code}\n${srvLog.slice(-3000)}`); });

let finished = false;
function fail(msg) {
  finished = true;
  console.error('\nFAIL: ' + msg);
  try { srv.kill(); } catch (e) { /* gone */ }
  process.exit(1);
}

// ------------------------------------------------------------- simulated client
class Bot {
  constructor(i) {
    this.i = i;
    this.oneWay = (PING_LO + Math.random() * (PING_HI - PING_LO)) / 2;  // ms, each direction
    this.sendAt = 0; this.recvAt = 0;
    this.net = null; this.matches = 0; this.state = 'connecting';
    this.wander = Math.random() * 6.28; this.wanderT = 0;
    this.interact = 0; this.reload = 0;
    this.ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
    this.ws.onmessage = (ev) => this.delayed('recv', () => this.onMessage(JSON.parse(ev.data)));
    this.ws.onerror = () => {};
    this.ws.onclose = () => { if (!finished) this.state = 'closed'; };
  }
  // simulated network delay, scaled with --speed. A FIFO per direction keeps
  // messages in order like TCP (separate setTimeouts can fire out of order).
  delayed(dir, fn) {
    const jitter = (Math.random() - 0.5) * 20;
    const key = dir === 'send' ? 'sendAt' : 'recvAt';
    const at = Math.max(this[key], performance.now() + (this.oneWay + jitter) / SPEED);
    this[key] = at;
    const q = this[dir + 'Q'] || (this[dir + 'Q'] = []);
    q.push({ at, fn });
    if (q.length === 1) this.pump(q);
  }
  pump(q) {
    setTimeout(() => {
      const now = performance.now();
      while (q.length && q[0].at <= now + 0.5) q.shift().fn();
      if (q.length) this.pump(q);
    }, Math.max(0, q[0].at - performance.now()));
  }
  send(msg) { this.delayed('send', () => { if (this.ws.readyState === 1) this.ws.send(JSON.stringify(msg)); }); }

  onMessage(m) {
    if (m.t === 'hi') { this.state = 'idle'; return; }
    if (m.t === 'lobby') {
      if (this.state !== 'lobby') { this.state = 'lobby'; this.send({ t: 'land', x: 200 + Math.random() * 2600, y: 200 + Math.random() * 2600 }); }
      return;
    }
    if (m.t === 'start') {
      this.net = new Net.NetClient(m, vnow());
      this.state = 'playing'; this.result = null;
      return;
    }
    if (m.t === 's' && this.net) {
      this.net.onSnapshot(m, vnow());
      if (m.o === 1 && !this.result) this.result = { winner: m.w, alive: m.n, tick: m.k };
    }
  }

  tick() {
    if (this.state !== 'playing' || !this.net || !this.net.started) return;
    const v = this.net.frame(vnow(), 1 / 60);
    this.net.takeEvents();
    const msg = this.net.localInput(this.think(v));
    this.send(msg);
  }

  think(v) {
    const me = v.players[this.net.id];
    const inp = { mx: 0, my: 0, aim: this.net.aim, fire: false, slot: -1, interact: this.interact, reload: this.reload };
    if (!me.alive) return inp;
    const z = v.zone;
    const tx = z.stage === 'done' ? z.x : z.nx, ty = z.stage === 'done' ? z.y : z.ny, tr = z.stage === 'done' ? z.r : z.nr;
    // nearest visible enemy
    let enemy = null, ed = 650;
    for (const p of v.players) {
      if (p.id === me.id || p.culled || !p.alive || p.drop > 0) continue;
      const d = Math.hypot(p.x - me.x, p.y - me.y);
      if (d < ed) { ed = d; enemy = p; }
    }
    if (Math.hypot(me.x - tx, me.y - ty) > tr * 0.8) {          // get to the safe zone
      const a = Math.atan2(ty - me.y, tx - me.x) + (Math.random() - 0.5) * 0.6;
      inp.mx = Math.cos(a); inp.my = Math.sin(a);
    } else {
      const gun = me.slots.some(w => w && Sim.hasAmmo(w));
      let goal = null, gd = 450;
      if (!gun || Math.random() < 0.002) for (const k of v.pickups) {
        const d = Math.hypot(k.x - me.x, k.y - me.y);
        if (d < gd) { gd = d; goal = k; }
      }
      if (goal) { const a = Math.atan2(goal.y - me.y, goal.x - me.x); inp.mx = Math.cos(a); inp.my = Math.sin(a); }
      else {
        this.wanderT -= 1 / 60;
        if (this.wanderT <= 0) { this.wander += (Math.random() - 0.5) * 3; this.wanderT = 0.5 + Math.random() * 2; }
        inp.mx = Math.cos(this.wander); inp.my = Math.sin(this.wander);
      }
    }
    if (enemy) {
      inp.aim = Math.atan2(enemy.y - me.y, enemy.x - me.x) + (Math.random() - 0.5) * 0.2;
      inp.fire = true;
    } else if (inp.mx || inp.my) inp.aim = Math.atan2(inp.my, inp.mx);
    // exercise the other controls now and then
    if (Math.random() < 0.003) this.interact++;
    if (Math.random() < 0.002) this.reload++;
    if (Math.random() < 0.002) inp.slot = Math.random() < 0.5 ? 0 : 1;
    inp.interact = this.interact; inp.reload = this.reload;
    return inp;
  }
}

// ------------------------------------------------------------- driver
async function getStats() {
  try { return await (await fetch(`http://127.0.0.1:${PORT}/stats`)).json(); } catch (e) { return null; }
}

async function main() {
  console.log(`Load test: ${CLIENTS} clients, ${MATCHES} matches, ping ${PING_LO}-${PING_HI} ms, speed x${SPEED}, port ${PORT}`);
  // wait for the server
  for (let i = 0; i < 50 && !(await getStats()); i++) await new Promise(r => setTimeout(r, 100));
  if (!(await getStats())) fail('server did not start');

  const bots = [];
  for (let i = 0; i < CLIENTS; i++) bots.push(new Bot(i));
  // one shared 60 Hz (virtual) loop for every client's local tick
  let nextT = performance.now();
  const tickMs = 1000 / 60 / SPEED;
  const timer = setInterval(() => {
    const now = performance.now();
    let n = 0;
    while (now >= nextT && n < 8) { for (const b of bots) b.tick(); nextT += tickMs; n++; }
    if (n === 8) nextT = now;
  }, Math.max(1, Math.floor(tickMs / 2)));

  const results = [];
  const t0 = Date.now();
  for (let mi = 1; mi <= MATCHES; mi++) {
    // everyone joins the lobby
    for (let i = 0; i < 100 && bots.some(b => b.state === 'connecting'); i++) await new Promise(r => setTimeout(r, 50));
    for (const b of bots) { if (b.state === 'closed') fail(`client ${b.i} disconnected`); b.state = 'joining'; b.net = null; b.result = null; b.send({ t: 'join', name: `Load${String(b.i).padStart(2, '0')}` }); }
    // wait for the start
    const startWait = Date.now();
    while (bots.some(b => b.state !== 'playing')) {
      if (Date.now() - startWait > 30000) fail(`match ${mi} did not start: ${bots.filter(b => b.state !== 'playing').length} clients not in`);
      await new Promise(r => setTimeout(r, 50));
    }
    const mStart = Date.now();
    // wait until every client has seen the end (5 min of game time + slack)
    while (bots.some(b => !b.result)) {
      if (srvDead) return;
      if ((Date.now() - mStart) * SPEED > 330000) fail(`match ${mi} did not finish within 5.5 minutes`);
      await new Promise(r => setTimeout(r, 200));
    }
    const winners = new Set(bots.map(b => b.result.winner));
    const st = bots.reduce((a, b) => {
      const s = b.net.stats;
      a.n += s.predN; a.sum += s.predSum; a.max = Math.max(a.max, s.predMax); a.big += s.predBig; a.gap = Math.max(a.gap, s.gapMax);
      a.snaps += s.snaps; return a;
    }, { n: 0, sum: 0, max: 0, big: 0, gap: 0, snaps: 0 });
    // server replay check
    await new Promise(r => setTimeout(r, 300));
    const files = fs.readdirSync(replayDir).filter(f => f.endsWith('.json'));
    const file = files.sort((a, b) => parseInt(a.slice(6)) - parseInt(b.slice(6))).pop();
    const rec = JSON.parse(fs.readFileSync(path.join(replayDir, file), 'utf8'));
    const rp = replay(rec);
    const sv = await getStats();
    const r = {
      match: mi, gameSecs: rec.finalTick / 60, wallSecs: (Date.now() - mStart) / 1000, winners: winners.size,
      predAvg: st.sum / Math.max(1, st.n), predMax: st.max, predOff: st.big / Math.max(1, st.n), gapMax: st.gap * SPEED,
      replayOk: rp.ok, dropped: sv.inputsDropped, starved: sv.inputsStarved, used: sv.inputsUsed, tickAvg: sv.tickMsAvg, tickMax: sv.tickMsMax, errors: sv.errors, kbps: sv.kbOutPerSec, mem: sv.memMB,
    };
    results.push(r);
    console.log(`match ${String(mi).padStart(2)}: ${r.gameSecs.toFixed(0)}s game (${r.wallSecs.toFixed(0)}s wall)  ` +
      `winner agreed: ${r.winners === 1 ? 'yes' : 'NO'}  replay: ${r.replayOk ? 'identical' : 'MISMATCH'}  ` +
      `mispredicted: ${(r.predOff * 100).toFixed(2)}% of acks (avg ${r.predAvg.toFixed(2)}, max ${r.predMax.toFixed(1)} units)  ` +
      `max snapshot gap ${r.gapMax.toFixed(0)} ms  server tick avg ${r.tickAvg} ms max ${r.tickMax} ms  errors ${r.errors}  inputs used/dropped/starved ${r.used}/${r.dropped}/${r.starved}  ${r.kbps} KB/s  ${r.mem} MB`);
    // wait for the server to wrap the match up
    await new Promise(r => setTimeout(r, 7000 / SPEED));
    for (const b of bots) b.state = 'idle';
  }
  clearInterval(timer);
  finished = true;

  // verdict
  const checks = [
    ['all matches completed', results.length === MATCHES],
    ['server never crashed or logged an error', !srvDead && results.every(r => r.errors === 0)],
    ['every client agreed on the winner', results.every(r => r.winners === 1)],
    ['replays reproduce the server state exactly (no desync)', results.every(r => r.replayOk)],
    ['own-movement prediction: < 2% of acks off by > 1 unit', results.every(r => r.predOff < 0.02)],
    ['server keeps up (avg tick < 4 ms)', results.every(r => r.tickAvg < 4)],
  ];
  console.log(`\n${MATCHES} matches in ${((Date.now() - t0) / 60000).toFixed(1)} min`);
  for (const [name, ok] of checks) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  srv.kill();
  for (const b of bots) b.ws.close();
  fs.rmSync(replayDir, { recursive: true, force: true });
  process.exit(checks.every(c => c[1]) ? 0 : 1);
}
main().catch(e => fail(e.stack));
