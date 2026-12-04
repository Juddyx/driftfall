/*
 * Driftfall — browser client. Renders the simulation and collects input.
 * All game rules live in sim.js; nothing here changes game state except
 * through the input object handed to Sim.step().
 */
(function () {
  'use strict';
  const Sim = window.Sim;
  const Net = window.Net;
  const W_ = Sim.WEAPONS;
  const TAU = Math.PI * 2;

  // ------------------------------------------------------------------ canvas
  const canvas = document.getElementById('game');
  const ctx = canvas.getContext('2d');
  const ui = document.getElementById('ui');
  const muteBtn = document.getElementById('mute');
  let W = 0, H = 0, DPR = 1;
  function resize() {
    DPR = Math.min(window.devicePixelRatio || 1, 2);
    W = window.innerWidth; H = window.innerHeight;
    canvas.width = Math.round(W * DPR); canvas.height = Math.round(H * DPR);
    canvas.style.width = W + 'px'; canvas.style.height = H + 'px';
  }
  window.addEventListener('resize', resize);
  resize();

  // ------------------------------------------------------------------ storage
  const store = {
    get() { try { return JSON.parse(localStorage.getItem('driftfall') || '{}'); } catch (e) { return {}; } },
    set(v) { try { localStorage.setItem('driftfall', JSON.stringify(v)); } catch (e) { /* private mode */ } },
  };
  const profile = Object.assign({ games: 0, wins: 0, kills: 0, best: 0, mute: false, name: '' }, store.get());

  // -------------------------------------------------------------------- sound
  // Tiny synthesized sound effects: no audio files.
  const Snd = {
    ac: null, noise: null, last: {}, master: null,
    init() {
      if (this.ac) { if (this.ac.state === 'suspended') this.ac.resume(); return; }
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      this.ac = new AC();
      this.master = this.ac.createGain();
      this.master.gain.value = profile.mute ? 0 : 0.5;
      this.master.connect(this.ac.destination);
      const len = this.ac.sampleRate * 0.6;
      this.noise = this.ac.createBuffer(1, len, this.ac.sampleRate);
      const d = this.noise.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    },
    setMute(m) { if (this.master) this.master.gain.value = m ? 0 : 0.5; },
    burst(vol, freq, decay, type) {
      const ac = this.ac, t = ac.currentTime;
      const src = ac.createBufferSource(); src.buffer = this.noise;
      const f = ac.createBiquadFilter(); f.type = type || 'lowpass'; f.frequency.value = freq;
      const g = ac.createGain(); g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.001, t + decay);
      src.connect(f); f.connect(g); g.connect(this.master);
      src.start(t, Math.random() * 0.2); src.stop(t + decay + 0.05);
    },
    tone(vol, f0, f1, dur, type) {
      const ac = this.ac, t = ac.currentTime;
      const o = ac.createOscillator(); o.type = type || 'sine';
      o.frequency.setValueAtTime(f0, t); o.frequency.exponentialRampToValueAtTime(f1, t + dur);
      const g = ac.createGain(); g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.001, t + dur);
      o.connect(g); g.connect(this.master); o.start(t); o.stop(t + dur + 0.05);
    },
    play(kind, vol) {
      if (!this.ac || profile.mute || vol < 0.04) return;
      const now = this.ac.currentTime;
      if (this.last[kind] && now - this.last[kind] < 0.035) return;
      this.last[kind] = now;
      switch (kind) {
        case 'pistol': this.burst(vol * 0.5, 2200, 0.12); break;
        case 'smg': this.burst(vol * 0.35, 2600, 0.07); break;
        case 'rifle': this.burst(vol * 0.45, 1800, 0.11); break;
        case 'shotgun': this.burst(vol * 0.7, 1200, 0.25); break;
        case 'sniper': this.burst(vol * 0.8, 3000, 0.35); this.tone(vol * 0.2, 400, 60, 0.3, 'triangle'); break;
        case 'rocket': this.burst(vol * 0.4, 600, 0.35); break;
        case 'fists': this.tone(vol * 0.3, 180, 80, 0.08, 'square'); break;
        case 'explode': this.burst(vol * 0.9, 380, 0.8); this.tone(vol * 0.5, 90, 30, 0.6); break;
        case 'hit': this.tone(vol * 0.25, 900, 500, 0.06, 'square'); break;
        case 'hurt': this.tone(vol * 0.35, 220, 110, 0.15, 'sawtooth'); break;
        case 'pickup': this.tone(vol * 0.25, 600, 1300, 0.12); break;
        case 'kill': this.tone(vol * 0.3, 500, 1000, 0.1, 'triangle'); setTimeout(() => this.tone(vol * 0.3, 800, 1600, 0.15, 'triangle'), 90); break;
        case 'alert': this.tone(vol * 0.25, 300, 300, 0.25, 'triangle'); setTimeout(() => this.tone(vol * 0.25, 450, 450, 0.3, 'triangle'), 220); break;
        case 'land': this.burst(vol * 0.3, 500, 0.2); break;
      }
    },
  };
  muteBtn.addEventListener('click', () => {
    profile.mute = !profile.mute; store.set(profile); Snd.setMute(profile.mute);
    muteBtn.textContent = 'Sound: ' + (profile.mute ? 'off' : 'on');
  });
  muteBtn.textContent = 'Sound: ' + (profile.mute ? 'off' : 'on');

  // -------------------------------------------------------------------- state
  const randSeed = () => (Math.random() * 0x7fffffff) >>> 0 || 1;
  const app = {
    mode: 'picker',            // picker | play | dead | won
    mapSeed: randSeed(), map: null, land: null,
    s: null, me: 0, acc: 0, ff: false,
    cam: { x: 1500, y: 1500 }, look: { x: 0, y: 0 },
    feed: [], banners: [], fx: [], nums: [], toasts: [],
    shake: 0, hurtFlash: 0, hitMark: 0,
    spectate: -1, deathInfo: null, overShown: false, lastAim: 0,
    startTime: 0,
    online: false, net: null, lobby: null, localFireCd: 0, ping: 0,
  };
  const minimap = { canvas: null, seed: -1 };

  // -------------------------------------------------------------------- input
  const keys = Object.create(null);
  const mouse = { x: 0, y: 0, down: false };
  let touchMode = matchMedia('(pointer: coarse)').matches;
  const sticks = {
    move: { id: null, ox: 0, oy: 0, x: 0, y: 0 },
    aim: { id: null, ox: 0, oy: 0, x: 0, y: 0 },
  };
  const ctl = { interact: 0, reload: 0, slot: -1 };
  let hudButtons = [];
  const stickR = () => Math.max(44, Math.min(70, Math.min(W, H) * 0.12));

  window.addEventListener('keydown', (e) => {
    const k = e.key.toLowerCase();
    keys[k] = true;
    if (app.mode === 'play') {
      if (k === 'e' || k === 'f') ctl.interact++;
      if (k === 'r') ctl.reload++;
      if (k === '1') ctl.slot = 0;
      if (k === '2') ctl.slot = 1;
      if (k === 'q' || k === 'tab') { e.preventDefault(); const p = me(); if (p) ctl.slot = 1 - p.cur; }
    }
    if (k === ' ' || k.startsWith('arrow')) e.preventDefault();
    if (k === 'enter' && app.mode === 'picker' && document.activeElement && document.activeElement.tagName !== 'INPUT') startMatch();
  });
  window.addEventListener('keyup', (e) => { keys[e.key.toLowerCase()] = false; });
  window.addEventListener('blur', () => { for (const k in keys) keys[k] = false; mouse.down = false; });
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener('wheel', (e) => {
    const p = me();
    if (app.mode === 'play' && p && Math.abs(e.deltaY) > 2) ctl.slot = 1 - p.cur;
  }, { passive: true });

  canvas.addEventListener('pointerdown', (e) => {
    touchMode = e.pointerType !== 'mouse';
    Snd.init();
    const x = e.clientX, y = e.clientY;
    if (app.mode === 'picker' || app.mode === 'lobby') { pickLanding(x, y); return; }
    for (const b of hudButtons) {
      if (x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h) { b.action(); return; }
    }
    if (app.mode !== 'play') return;
    if (touchMode) {
      const st = x < W / 2 ? sticks.move : sticks.aim;
      if (st.id !== null) return;
      st.id = e.pointerId; st.ox = x; st.oy = y; st.x = x; st.y = y;
      try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    } else {
      mouse.x = x; mouse.y = y;
      if (e.button === 0) mouse.down = true;
      if (e.button === 2) { const p = me(); if (p) ctl.slot = 1 - p.cur; }
    }
  });
  canvas.addEventListener('pointermove', (e) => {
    const x = e.clientX, y = e.clientY;
    for (const st of [sticks.move, sticks.aim]) {
      if (st.id === e.pointerId) {
        st.x = x; st.y = y;
        // let the base follow the thumb if it drags too far
        const R = stickR(), dx = x - st.ox, dy = y - st.oy, d = Math.hypot(dx, dy);
        if (d > R * 1.4) { st.ox = x - dx / d * R * 1.4; st.oy = y - dy / d * R * 1.4; }
        return;
      }
    }
    if (e.pointerType === 'mouse') { mouse.x = x; mouse.y = y; }
  });
  const release = (e) => {
    for (const st of [sticks.move, sticks.aim]) if (st.id === e.pointerId) st.id = null;
    if (e.pointerType === 'mouse' && e.button === 0) mouse.down = false;
  };
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);
  window.addEventListener('mouseup', () => { mouse.down = false; });

  function me() { return app.s ? app.s.players[app.me] : null; }

  function stickVec(st) {
    if (st.id === null) return null;
    const R = stickR();
    let dx = (st.x - st.ox) / R, dy = (st.y - st.oy) / R;
    const m = Math.hypot(dx, dy);
    if (m > 1) { dx /= m; dy /= m; }
    return { x: dx, y: dy, m: Math.min(m, 1) };
  }

  function buildInput() {
    const p = me();
    let mx = 0, my = 0;
    if (keys.w || keys.arrowup) my -= 1;
    if (keys.s || keys.arrowdown) my += 1;
    if (keys.a || keys.arrowleft) mx -= 1;
    if (keys.d || keys.arrowright) mx += 1;
    const mv = stickVec(sticks.move);
    if (mv && mv.m > 0.12) { mx = mv.x; my = mv.y; }
    let aim = app.lastAim, fire = false;
    if (touchMode) {
      const av = stickVec(sticks.aim);
      if (av && av.m > 0.2) {
        aim = aimAssist(p, Math.atan2(av.y, av.x));
        fire = av.m > 0.45;
      } else if (mx || my) aim = Math.atan2(my, mx);
    } else {
      const zoom = viewZoom();
      const wx = app.cam.x + (mouse.x - W / 2) / zoom, wy = app.cam.y + (mouse.y - H / 2) / zoom;
      aim = Math.atan2(wy - p.y, wx - p.x);
      fire = mouse.down || !!keys[' '];
    }
    app.lastAim = aim;
    const inp = { mx, my, aim, fire, slot: ctl.slot, interact: ctl.interact, reload: ctl.reload };
    ctl.slot = -1;
    return inp;
  }

  // Touch aim assist: nudge the aim onto a visible enemy near the stick direction.
  function aimAssist(p, a) {
    const s = app.s, w = Sim.curWeapon(p);
    const range = w && Sim.hasAmmo(w) ? W_[w.type].range : 80;
    let best = null, bestD = 0.32;
    for (const q of s.players) {
      if (q === p || !q.alive || q.culled || q.drop > 0) continue;
      const d = Math.hypot(q.x - p.x, q.y - p.y);
      if (d > range || (q.hidden && d > Sim.BUSH_REVEAL_DIST)) continue;
      let diff = Math.atan2(q.y - p.y, q.x - p.x) - a;
      while (diff > Math.PI) diff -= TAU;
      while (diff < -Math.PI) diff += TAU;
      if (Math.abs(diff) < bestD && Sim.hasLOS(s.map, p.x, p.y, q.x, q.y)) { bestD = Math.abs(diff); best = diff; }
    }
    return best === null ? a : a + best * 0.75;
  }

  // ------------------------------------------------------------------ screens
  function html(strings) { ui.innerHTML = strings; }
  function fmtTime(t) { t = Math.max(0, Math.ceil(t)); return Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0'); }

  function showPicker() {
    app.mode = 'picker';
    app.s = null; app.ff = false;
    app.map = Sim.getMap(app.mapSeed);
    muteBtn.classList.add('hidden');
    const st = profile.games ? `Games ${profile.games} · Wins ${profile.wins} · Kills ${profile.kills}` +
      (profile.best ? ` · Best #${profile.best}` : '') : '';
    const online = conn.ready;
    html(`
      <div class="bar"><div class="title">DRIFTFALL</div>
        <div class="sub" id="pickhint">${app.land ? 'Landing spot set. Ready?' : 'Tap the map to choose where you land'}</div></div>
      <div class="bar bottom">
        ${online ? `<input class="name" id="name" maxlength="16" placeholder="Your name" value="${esc(profile.name)}">
        <button id="online">Play online</button>` : ''}
        <button class="alt" id="newmap">New map</button>
        <button ${online ? 'class="alt"' : ''} id="drop">${online ? 'Practice vs bots' : app.land ? 'Drop!' : 'Drop anywhere'}</button>
        <div class="stats">${st}</div>
      </div>`);
    document.getElementById('newmap').onclick = () => { app.mapSeed = randSeed(); app.land = null; showPicker(); };
    document.getElementById('drop').onclick = () => startMatch();
    if (online) document.getElementById('online').onclick = () => joinOnline();
  }

  // ------------------------------------------------------------------ online
  // Available when the page is served by the Driftfall server (not from a file).
  const conn = { ws: null, ready: false, pingT: 0 };
  function connect() {
    if (!/^https?:$/.test(location.protocol) || !Net) return;
    let ws;
    try { ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws'); } catch (e) { return; }
    conn.ws = ws;
    ws.onmessage = (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      onServer(m);
    };
    ws.onclose = () => {
      const was = conn.ready;
      conn.ready = false; conn.ws = null;
      if (app.online && (app.mode === 'play' || app.mode === 'lobby')) { app.online = false; app.net = null; showPicker(); banner('Connection lost', 3, '#ff8787'); }
      else if (was && app.mode === 'picker') showPicker();
      setTimeout(connect, 3000);
    };
    ws.onerror = () => {};
  }
  function netSend(m) { if (conn.ws && conn.ws.readyState === 1) conn.ws.send(JSON.stringify(m)); }

  function onServer(m) {
    switch (m.t) {
      case 'hi':
        conn.ready = true;
        if (app.mode === 'picker') showPicker();
        break;
      case 'pong': app.ping = performance.now() - m.c; break;
      case 'lobby': {
        if (app.mode !== 'lobby') return;
        if (!app.lobby || app.lobby.mapSeed !== m.mapSeed) { app.map = Sim.getMap(m.mapSeed); app.land = null; }
        app.lobby = m;
        const el = document.getElementById('lobbyinfo');
        if (el) el.textContent = `${m.count} / ${m.max} players · starting in ${Math.ceil(m.startsIn)}s · bots fill empty spots`;
        break;
      }
      case 'start': startOnline(m); break;
      case 's': if (app.net) app.net.onSnapshot(m, performance.now()); break;
    }
  }

  function joinOnline() {
    const n = document.getElementById('name');
    profile.name = n ? n.value.trim().slice(0, 16) : profile.name;
    store.set(profile);
    Snd.init();
    app.mode = 'lobby'; app.lobby = null; app.land = null; app.s = null; app.online = true; app.net = null;
    muteBtn.classList.add('hidden');
    netSend({ t: 'join', name: profile.name || 'Player' });
    html(`
      <div class="bar"><div class="title">DRIFTFALL</div>
        <div class="sub" id="pickhint">Online lobby. Tap the map to choose where you land</div>
        <div class="sub" id="lobbyinfo" style="width:100%">Joining…</div></div>
      <div class="bar bottom"><button class="alt" id="leave">Leave</button></div>`);
    document.getElementById('leave').onclick = () => { netSend({ t: 'leave' }); app.online = false; showPicker(); };
  }

  function startOnline(m) {
    app.net = new Net.NetClient(m, performance.now());
    app.online = true;
    app.s = app.net.view; app.me = m.id; app.map = app.net.map;
    resetMatchUi(app.s.players[m.id]);
  }

  function pickerView() {
    const top = 90, bottom = 110;
    const avail = Math.max(120, Math.min(W - 24, H - top - bottom));
    const zoom = avail / Sim.MAP_SIZE;
    const cy = top + (H - top - bottom) / 2;
    return { zoom, ox: W / 2 - Sim.MAP_SIZE * zoom / 2, oy: cy - Sim.MAP_SIZE * zoom / 2 };
  }
  function pickLanding(x, y) {
    const v = pickerView();
    const wx = (x - v.ox) / v.zoom, wy = (y - v.oy) / v.zoom;
    if (wx < 0 || wy < 0 || wx > Sim.MAP_SIZE || wy > Sim.MAP_SIZE) return;
    app.land = Sim.nearestWalkable(app.map, wx, wy);
    if (app.mode === 'lobby') netSend({ t: 'land', x: app.land.x, y: app.land.y });
    const h = document.getElementById('pickhint'); if (h) h.textContent = 'Landing spot set. Ready?';
    const d = document.getElementById('drop'); if (d && !conn.ready) d.textContent = 'Drop!';
    Snd.play('pickup', 0.6);
  }

  function startMatch() {
    Snd.init();
    let land = app.land;
    if (!land) { // random town
      const towns = app.map.towns, t = towns[Math.floor(Math.random() * towns.length)];
      land = Sim.nearestWalkable(app.map, t.x + (Math.random() - 0.5) * t.r, t.y + (Math.random() - 0.5) * t.r);
    }
    app.s = Sim.createMatch({ seed: randSeed(), mapSeed: app.mapSeed, humans: [{ id: 0, name: 'You', x: land.x, y: land.y }] });
    app.me = 0; app.online = false; app.net = null;
    resetMatchUi(land);
  }

  function resetMatchUi(land) {
    app.mode = 'play'; app.acc = 0; app.ff = false; app.localFireCd = 0;
    app.feed = []; app.banners = []; app.fx = []; app.nums = []; app.toasts = [];
    app.shake = 0; app.hurtFlash = 0; app.spectate = -1; app.deathInfo = null; app.overShown = false;
    app.cam.x = land.x; app.cam.y = land.y; app.look.x = 0; app.look.y = 0;
    app.startTime = performance.now();
    ctl.interact = 0; ctl.reload = 0; ctl.slot = -1;
    sticks.move.id = null; sticks.aim.id = null; mouse.down = false;
    html('');
    muteBtn.classList.remove('hidden');
    banner(touchMode ? 'Left thumb: move · Right thumb: aim & shoot' : 'WASD: move · Mouse: aim · Click: shoot', 6, '#fff');
    banner('Grab a weapon!', 3.5, '#ffe066');
  }

  function showDeath(info) {
    app.mode = 'dead';
    const s = app.s, p = me();
    app.deathInfo = info;
    const killer = info.by >= 0 ? s.players[info.by] : null;
    app.spectate = killer && killer.alive ? killer.id : -1;
    recordGame(p.place, p.kills);
    renderDeathPanel();
  }
  function renderDeathPanel() {
    const s = app.s, p = me(), info = app.deathInfo;
    const killer = info.by >= 0 ? s.players[info.by] : null;
    const how = info.by < 0 ? 'Swept away by the squall'
      : `Eliminated by <b>${esc(killer.name)}</b> (${W_[info.w] ? W_[info.w].name : info.w})`;
    const winner = s.over && s.winner >= 0 ? s.players[s.winner] : null;
    html(`<div class="panel">
      <div class="line">${how}</div>
      <div class="big">#${p.place}<small> / ${s.players.length}</small></div>
      <div class="row"><div><b>${p.kills}</b><span>Kills</span></div><div><b>${Math.round(p.dmg)}</b><span>Damage</span></div>
        <div><b>${fmtTime(p.deathT)}</b><span>Survived</span></div></div>
      <div class="line" id="deadstatus">${winner ? `Winner: <b>${esc(winner.name)}</b> with ${winner.kills} kills` : `${s.aliveCount} players left`}</div>
      <div class="btns" style="margin-top:14px">
        <button id="again">Play again</button>
        ${s.over || app.online ? '' : `<button class="alt" id="skip">${app.ff ? 'Skipping…' : 'Skip ahead ⏩'}</button>`}
      </div></div>`);
    document.getElementById('again').onclick = () => (app.online && conn.ready ? joinOnline() : showPicker());
    const sk = document.getElementById('skip');
    if (sk) sk.onclick = () => { app.ff = true; sk.textContent = 'Skipping…'; };
  }

  function showWin() {
    app.mode = 'won';
    const p = me();
    recordGame(1, p.kills);
    for (let i = 0; i < 140; i++) {
      app.fx.push({ k: 'confetti', x: Math.random() * W, y: -Math.random() * H * 0.6, vx: (Math.random() - 0.5) * 80,
        vy: 60 + Math.random() * 120, c: ['#ffe066', '#ff6b6b', '#4ecdc4', '#a29bfe', '#69db7c'][i % 5], t: 0, life: 6, rot: Math.random() * 6 });
    }
    Snd.play('kill', 1); setTimeout(() => Snd.play('alert', 1), 250);
    html(`<div class="panel">
      <div class="big win">VICTORY!</div>
      <div class="line">Last one standing out of ${app.s.players.length}</div>
      <div class="row"><div><b>${p.kills}</b><span>Kills</span></div><div><b>${Math.round(p.dmg)}</b><span>Damage</span></div>
        <div><b>${fmtTime(app.s.time)}</b><span>Time</span></div></div>
      <div class="btns"><button id="again">Play again</button></div></div>`);
    document.getElementById('again').onclick = () => (app.online && conn.ready ? joinOnline() : showPicker());
  }

  function recordGame(place, kills) {
    profile.games++; profile.kills += kills;
    if (place === 1) profile.wins++;
    if (!profile.best || place < profile.best) profile.best = place;
    store.set(profile);
  }
  function esc(t) { return String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

  function banner(text, secs, color) { app.banners.push({ text, t: 0, life: secs || 2.5, color: color || '#fff' }); }
  function toast(text, color) { app.toasts.push({ text, t: 0, life: 1.6, color: color || '#fff' }); }

  // --------------------------------------------------------------- game loop
  let lastT = performance.now();
  function frame(now) {
    const dt = Math.min(0.1, (now - lastT) / 1000);
    lastT = now;
    if (app.s && app.mode !== 'picker') update(dt);
    render(dt);
    requestAnimationFrame(frame);
  }

  function update(dt) {
    if (app.online) { updateOnline(dt); return; }
    const s = app.s;
    if (app.ff && !s.over) {
      const t0 = performance.now();
      while (!s.over && performance.now() - t0 < 12) { Sim.step(s); handleEvents(s.events, true); }
      app.acc = 0;
    } else {
      app.acc += dt;
      let n = 0;
      while (app.acc >= Sim.DT && n < 8) {
        const inputs = {};
        if (app.mode === 'play') inputs[app.me] = buildInput();
        Sim.step(s, inputs);
        handleEvents(s.events, false);
        app.acc -= Sim.DT; n++;
      }
      if (n === 8) app.acc = 0;
    }
    if (app.mode === 'dead' && s.over && !app.overShown) { app.overShown = true; app.ff = false; renderDeathPanel(); }
    else if (app.mode === 'dead' && Math.floor(s.time * 2) !== Math.floor((s.time - dt) * 2)) {
      const el = document.getElementById('deadstatus');
      if (el && !s.over) el.textContent = `${s.aliveCount} players left`;
    }
  }

  function updateOnline(dt) {
    const net = app.net, now = performance.now();
    app.acc += dt;
    let n = 0;
    while (app.acc >= Sim.DT && n < 8) {
      if (app.mode === 'play') {
        const inp = buildInput();
        conn.ws && conn.ws.readyState === 1 && conn.ws.send(JSON.stringify(net.localInput(inp)));
        localShotFeedback(inp);
      }
      app.acc -= Sim.DT; n++;
    }
    if (n === 8) app.acc = 0;
    net.frame(now, dt);
    if (app.mode === 'dead' && net.focus >= 0) app.spectate = net.focus;
    handleEvents(net.takeEvents(), false);
    if (now - conn.pingT > 2000) { conn.pingT = now; netSend({ t: 'ping', c: now }); }
    const s = app.s;
    if (app.mode === 'dead' && s.over && !app.overShown) { app.overShown = true; renderDeathPanel(); }
  }

  // Online: play your own gunshot at once instead of waiting a round trip.
  function localShotFeedback(inp) {
    app.localFireCd = Math.max(0, app.localFireCd - Sim.DT);
    const p = me();
    if (!inp.fire || app.localFireCd > 0 || !p.alive || p.drop > 0 || p.reloadT > 0) return;
    const w = Sim.curWeapon(p);
    if (w && w.mag > 0) {
      app.localFireCd = W_[w.type].rate;
      app.fx.push({ k: 'flash', id: p.id, t: 0, life: 0.06 });
      Snd.play(w.type, 1);
      if (w.type === 'shotgun' || w.type === 'sniper' || w.type === 'rocket') app.shake = Math.max(app.shake, 4);
    }
  }

  function hearVol(x, y) {
    const d = Math.hypot(x - app.cam.x, y - app.cam.y);
    return Math.max(0, 1 - d / 950);
  }

  function handleEvents(events, quiet) {
    const s = app.s;
    for (const e of events) {
      switch (e.t) {
        case 'shot': {
          if (quiet || (app.online && e.id === app.me)) break;
          const p = s.players[e.id];
          app.fx.push({ k: 'flash', id: e.id, t: 0, life: 0.06 });
          Snd.play(e.w, hearVol(p.x, p.y) * (e.id === app.me ? 1 : 0.7));
          if (e.id === app.me && (e.w === 'shotgun' || e.w === 'sniper' || e.w === 'rocket')) app.shake = Math.max(app.shake, 4);
          break;
        }
        case 'punch': if (!quiet) Snd.play('fists', hearVol(s.players[e.id].x, s.players[e.id].y)); break;
        case 'hit': {
          if (quiet) break;
          const p = s.players[e.id];
          for (let i = 0; i < 4; i++) app.fx.push({ k: 'spark', x: p.x, y: p.y, vx: (Math.random() - 0.5) * 220, vy: (Math.random() - 0.5) * 220, t: 0, life: 0.3, c: e.shield ? '#74c0fc' : '#ff6b6b' });
          if (e.by === app.me) {
            app.nums.push({ x: p.x + (Math.random() - 0.5) * 20, y: p.y - 24, v: e.dmg, t: 0, c: e.shield ? '#9fd3ff' : '#fff' });
            app.hitMark = 0.15; Snd.play('hit', 0.7);
          }
          if (e.id === app.me) { app.hurtFlash = 0.35; app.shake = Math.max(app.shake, 6); Snd.play('hurt', 0.8); }
          break;
        }
        case 'kill': {
          const victim = s.players[e.id], killer = e.by >= 0 ? s.players[e.by] : null;
          app.feed.push({ killer: killer ? killer.name : null, kId: e.by, victim: victim.name, vId: e.id, w: e.w, t: 0 });
          if (app.feed.length > 5) app.feed.shift();
          if (quiet) break;
          if (e.by === app.me && e.id !== app.me) {
            banner(`Eliminated ${victim.name}`, 2, '#ffe066'); Snd.play('kill', 1);
          }
          if (e.id === app.me && app.mode === 'play') showDeath(e);
          for (let i = 0; i < 14; i++) app.fx.push({ k: 'spark', x: victim.x, y: victim.y, vx: (Math.random() - 0.5) * 300, vy: (Math.random() - 0.5) * 300, t: 0, life: 0.5, c: victim.color });
          break;
        }
        case 'explode':
          if (quiet) break;
          app.fx.push({ k: 'boom', x: e.x, y: e.y, r: e.r, t: 0, life: 0.5 });
          for (let i = 0; i < 16; i++) {
            const a = Math.random() * TAU, sp = 80 + Math.random() * 260;
            app.fx.push({ k: 'smoke', x: e.x, y: e.y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, t: 0, life: 0.6 + Math.random() * 0.5, r: 8 + Math.random() * 14 });
          }
          Snd.play('explode', hearVol(e.x, e.y));
          if (hearVol(e.x, e.y) > 0.4) app.shake = Math.max(app.shake, 10 * hearVol(e.x, e.y));
          break;
        case 'spark':
          if (!quiet) app.fx.push({ k: 'spark', x: e.x, y: e.y, vx: (Math.random() - 0.5) * 120, vy: (Math.random() - 0.5) * 120, t: 0, life: 0.18, c: '#ffe8a0' });
          break;
        case 'drop_incoming':
          if (!quiet) { banner('Supply drop incoming! (see map)', 3, '#ffd43b'); Snd.play('alert', 0.8); }
          break;
        case 'drop_landed':
          if (!quiet) { banner('Supply drop landed!', 3, '#ffd43b'); Snd.play('land', 1); }
          break;
        case 'zone':
          if (quiet) break;
          if (e.stage === 'shrink') { banner('The squall is closing in!', 3, '#d0a6ff'); Snd.play('alert', 0.9); }
          else if (e.stage === 'wait') banner('New safe zone revealed', 2.5, '#d0a6ff');
          else banner('Final squall: last one standing wins!', 3, '#d0a6ff');
          break;
        case 'pickup':
          if (e.id === app.me && !quiet) {
            Snd.play('pickup', 0.8);
            if (e.kind === 'weapon') toast('+ ' + W_[e.type].name, W_[e.type].color);
            else if (e.kind === 'health') toast('+ Health', '#ff8787');
            else if (e.kind === 'shield') toast('+ Shield', '#74c0fc');
            else toast('+ Ammo', '#ffd43b');
          }
          break;
        case 'land':
          if (e.id === app.me && !quiet) Snd.play('land', 0.8);
          break;
        case 'over':
          if (e.winner === app.me && app.mode === 'play') showWin();
          break;
      }
    }
  }

  // ---------------------------------------------------------------- rendering
  const viewZoom = () => Math.sqrt(W * H) / 800;
  const lerp = (a, b, t) => a + (b - a) * t;

  function render(dt) {
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    if (app.mode === 'picker' || app.mode === 'lobby') { renderPicker(); return; }
    const s = app.s;
    const alpha = app.ff || app.online ? 1 : Math.min(1, app.acc / Sim.DT);
    // camera target
    let focus = me();
    if (app.mode === 'dead') {
      let t = app.spectate >= 0 ? s.players[app.spectate] : null;
      if (!t || !t.alive || t.culled) {
        t = s.players.filter(q => q.alive && !q.culled).sort((a, b) => b.kills - a.kills)[0] || null;
        app.spectate = t ? t.id : -1;
      }
      if (t) focus = t;
    }
    const fx = lerp(focus.px ?? focus.x, focus.x, alpha), fy = lerp(focus.py ?? focus.y, focus.y, alpha);
    const zoom = viewZoom();
    // look-ahead towards the aim (mostly useful for long guns)
    let lx = 0, ly = 0;
    if (app.mode === 'play') {
      const w = Sim.curWeapon(focus);
      const reach = w && (w.type === 'sniper' || w.type === 'rifle') ? 0.28 : 0.12;
      if (touchMode) { const av = stickVec(sticks.aim); if (av) { lx = av.x * Math.min(W, H) * reach / zoom * 1.2; ly = av.y * Math.min(W, H) * reach / zoom * 1.2; } }
      else { lx = (mouse.x - W / 2) / zoom * reach; ly = (mouse.y - H / 2) / zoom * reach; }
    }
    app.look.x = lerp(app.look.x, lx, Math.min(1, dt * 6));
    app.look.y = lerp(app.look.y, ly, Math.min(1, dt * 6));
    app.cam.x = fx + app.look.x; app.cam.y = fy + app.look.y;
    app.shake = Math.max(0, app.shake - dt * 30);
    const shx = (Math.random() - 0.5) * app.shake, shy = (Math.random() - 0.5) * app.shake;

    ctx.fillStyle = '#1d5d80';
    ctx.fillRect(0, 0, W, H);
    ctx.setTransform(DPR * zoom, 0, 0, DPR * zoom, DPR * (W / 2 - app.cam.x * zoom + shx), DPR * (H / 2 - app.cam.y * zoom + shy));
    const view = { x0: app.cam.x - W / 2 / zoom - 80, y0: app.cam.y - H / 2 / zoom - 80, x1: app.cam.x + W / 2 / zoom + 80, y1: app.cam.y + H / 2 / zoom + 80 };
    drawGround(s.map, view, false);
    drawPickups(s, view);
    drawSupplyDrops(s);
    drawObstacles(s.map, view);
    drawProjectiles(s, view, alpha);
    drawPlayers(s, view, alpha);
    drawBushes(s.map, view, focus);
    drawFx(dt, view);
    drawZone(s, view, zoom);
    drawZoneArrow(s, focus);
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    drawHud(s, dt, focus);
  }

  function inView(v, x, y, r) { return x + r > v.x0 && x - r < v.x1 && y + r > v.y0 && y - r < v.y1; }

  function drawGround(map, v, overview) {
    const S = Sim.MAP_SIZE;
    // beach + grass
    ctx.fillStyle = '#e9d8a6';
    roundRect(-40, -40, S + 80, S + 80, 90); ctx.fill();
    ctx.fillStyle = '#7cc26b';
    roundRect(0, 0, S, S, 60); ctx.fill();
    ctx.save();
    roundRect(0, 0, S, S, 60); ctx.clip();
    for (const d of map.decor) {
      if (!inView(v, d.x, d.y, d.r)) continue;
      ctx.fillStyle = d.c === 'town' ? '#c9b48a' : d.c === 'dark' ? '#6fb35f' : '#88cb76';
      ctx.globalAlpha = d.c === 'town' ? 0.55 : 0.6;
      ctx.beginPath(); ctx.arc(d.x, d.y, d.r, 0, TAU); ctx.fill();
    }
    ctx.globalAlpha = 1;
    if (!overview) { // subtle grid helps judge movement speed
      ctx.strokeStyle = 'rgba(0,0,0,0.05)'; ctx.lineWidth = 2;
      ctx.beginPath();
      for (let x = Math.max(0, Math.floor(v.x0 / 150) * 150); x <= Math.min(S, v.x1); x += 150) { ctx.moveTo(x, Math.max(0, v.y0)); ctx.lineTo(x, Math.min(S, v.y1)); }
      for (let y = Math.max(0, Math.floor(v.y0 / 150) * 150); y <= Math.min(S, v.y1); y += 150) { ctx.moveTo(Math.max(0, v.x0), y); ctx.lineTo(Math.min(S, v.x1), y); }
      ctx.stroke();
    }
    for (const f of map.floors) {
      if (!inView(v, f.x + f.w / 2, f.y + f.h / 2, Math.max(f.w, f.h))) continue;
      ctx.fillStyle = '#b08d68'; ctx.fillRect(f.x, f.y, f.w, f.h);
      ctx.fillStyle = 'rgba(0,0,0,0.06)';
      for (let yy = f.y + 20; yy < f.y + f.h; yy += 28) ctx.fillRect(f.x, yy, f.w, 3);
    }
    ctx.restore();
    if (!overview) {
      ctx.font = 'bold 44px system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillStyle = 'rgba(60,40,20,0.18)';
      for (const t of map.towns) if (inView(v, t.x, t.y, 300)) ctx.fillText(t.name.toUpperCase(), t.x, t.y - t.r - 10);
    }
  }

  function drawObstacles(map, v) {
    for (const o of map.obstacles) {
      if (o.t === 'c') {
        if (!inView(v, o.x, o.y, o.r)) continue;
        if (o.kind === 'tree') {
          ctx.fillStyle = 'rgba(0,0,0,0.16)';
          ctx.beginPath(); ctx.arc(o.x + 6, o.y + 8, o.r * 1.15, 0, TAU); ctx.fill();
          ctx.fillStyle = '#2f7d32'; ctx.beginPath(); ctx.arc(o.x, o.y, o.r * 1.15, 0, TAU); ctx.fill();
          ctx.fillStyle = '#3f9a43'; ctx.beginPath(); ctx.arc(o.x - o.r * 0.25, o.y - o.r * 0.25, o.r * 0.75, 0, TAU); ctx.fill();
          ctx.fillStyle = '#5db35d'; ctx.beginPath(); ctx.arc(o.x - o.r * 0.4, o.y - o.r * 0.4, o.r * 0.32, 0, TAU); ctx.fill();
        } else {
          ctx.fillStyle = 'rgba(0,0,0,0.18)';
          ctx.beginPath(); ctx.arc(o.x + 4, o.y + 6, o.r, 0, TAU); ctx.fill();
          ctx.fillStyle = '#8e9aa6'; ctx.beginPath(); ctx.arc(o.x, o.y, o.r, 0, TAU); ctx.fill();
          ctx.fillStyle = '#a9b4bf'; ctx.beginPath(); ctx.arc(o.x - o.r * 0.25, o.y - o.r * 0.3, o.r * 0.6, 0, TAU); ctx.fill();
        }
      } else {
        if (!inView(v, o.x + o.w / 2, o.y + o.h / 2, Math.max(o.w, o.h))) continue;
        if (o.kind === 'crate') {
          ctx.fillStyle = 'rgba(0,0,0,0.18)'; ctx.fillRect(o.x + 4, o.y + 6, o.w, o.h);
          ctx.fillStyle = '#c98b3f'; ctx.fillRect(o.x, o.y, o.w, o.h);
          ctx.strokeStyle = '#8f5f25'; ctx.lineWidth = 4; ctx.strokeRect(o.x + 2, o.y + 2, o.w - 4, o.h - 4);
          ctx.beginPath(); ctx.moveTo(o.x + 4, o.y + 4); ctx.lineTo(o.x + o.w - 4, o.y + o.h - 4);
          ctx.moveTo(o.x + o.w - 4, o.y + 4); ctx.lineTo(o.x + 4, o.y + o.h - 4); ctx.stroke();
        } else {
          ctx.fillStyle = '#5b4636'; ctx.fillRect(o.x, o.y, o.w, o.h);
          ctx.fillStyle = '#7a604b'; ctx.fillRect(o.x + 2, o.y + 2, o.w - 4, o.h - 4);
        }
      }
    }
  }

  function drawBushes(map, v, focus) {
    for (const b of map.bushes) {
      if (!inView(v, b.x, b.y, b.r)) continue;
      const inside = focus && Math.hypot(focus.x - b.x, focus.y - b.y) < b.r;
      ctx.globalAlpha = inside ? 0.45 : 0.92;
      ctx.fillStyle = '#3c9a4a';
      ctx.beginPath();
      for (let i = 0; i < 7; i++) {
        const a = i / 7 * TAU;
        ctx.moveTo(b.x + Math.cos(a) * b.r * 0.5 + b.r * 0.5, b.y + Math.sin(a) * b.r * 0.5);
        ctx.arc(b.x + Math.cos(a) * b.r * 0.5, b.y + Math.sin(a) * b.r * 0.5, b.r * 0.5, 0, TAU);
      }
      ctx.arc(b.x, b.y, b.r * 0.6, 0, TAU);
      ctx.fill();
      ctx.fillStyle = '#56b35f';
      ctx.beginPath(); ctx.arc(b.x - b.r * 0.2, b.y - b.r * 0.25, b.r * 0.35, 0, TAU); ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  function drawPickups(s, v) {
    const t = s.time;
    for (const k of s.pickups) {
      if (!inView(v, k.x, k.y, 30)) continue;
      const bob = Math.sin(t * 3 + k.id) * 2;
      const x = k.x, y = k.y + bob;
      if (k.gold) {
        ctx.fillStyle = 'rgba(255, 212, 59, 0.35)';
        ctx.beginPath(); ctx.arc(x, y, 26 + Math.sin(t * 5) * 3, 0, TAU); ctx.fill();
      }
      ctx.fillStyle = 'rgba(0,0,0,0.2)';
      ctx.beginPath(); ctx.ellipse(k.x, k.y + 14, 14, 5, 0, 0, TAU); ctx.fill();
      if (k.kind === 'weapon') {
        const W = W_[k.type];
        ctx.fillStyle = '#20262e'; roundRect(x - 20, y - 11, 40, 22, 7); ctx.fill();
        ctx.strokeStyle = W.color; ctx.lineWidth = 3; roundRect(x - 20, y - 11, 40, 22, 7); ctx.stroke();
        ctx.fillStyle = W.color;
        ctx.fillRect(x - W.len / 2 + 2, y - 2.5, W.len - 4, 5);
        ctx.fillRect(x - W.len / 2 + 2, y, 5, 6);
        ctx.font = 'bold 11px system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
        ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(0,0,0,0.7)'; ctx.lineJoin = 'round';
        ctx.strokeText(W.name, x, y - 13); ctx.fillStyle = W.color; ctx.fillText(W.name, x, y - 13);
      } else if (k.kind === 'health') {
        ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(x, y, 13, 0, TAU); ctx.fill();
        ctx.fillStyle = '#e03131'; ctx.fillRect(x - 3.5, y - 9, 7, 18); ctx.fillRect(x - 9, y - 3.5, 18, 7);
      } else if (k.kind === 'shield') {
        ctx.fillStyle = '#1c7ed6';
        ctx.beginPath();
        for (let i = 0; i < 6; i++) { const a = i / 6 * TAU - Math.PI / 2; ctx.lineTo(x + Math.cos(a) * 14, y + Math.sin(a) * 14); }
        ctx.closePath(); ctx.fill();
        ctx.fillStyle = '#74c0fc';
        ctx.beginPath();
        for (let i = 0; i < 6; i++) { const a = i / 6 * TAU - Math.PI / 2; ctx.lineTo(x + Math.cos(a) * 8, y + Math.sin(a) * 8); }
        ctx.closePath(); ctx.fill();
      } else {
        ctx.fillStyle = '#ad8b00'; roundRect(x - 12, y - 9, 24, 18, 4); ctx.fill();
        ctx.fillStyle = '#ffd43b'; roundRect(x - 10, y - 7, 20, 14, 3); ctx.fill();
        ctx.fillStyle = '#ad8b00'; ctx.fillRect(x - 6, y - 4, 3, 8); ctx.fillRect(x - 1, y - 4, 3, 8); ctx.fillRect(x + 4, y - 4, 3, 8);
      }
    }
  }

  function drawSupplyDrops(s) {
    for (const d of s.drops) {
      const left = Math.max(0, d.landT - s.time);
      const f = left / 10; // 1 = high up, 0 = landed
      ctx.fillStyle = 'rgba(0,0,0,0.25)';
      ctx.beginPath(); ctx.arc(d.x, d.y, 26 * (1 - f * 0.6), 0, TAU); ctx.fill();
      ctx.strokeStyle = 'rgba(255,212,59,0.8)'; ctx.lineWidth = 3; ctx.setLineDash([10, 8]);
      ctx.beginPath(); ctx.arc(d.x, d.y, 60, s.time, s.time + TAU); ctx.stroke(); ctx.setLineDash([]);
      const y = d.y - f * 380, sc = 1 + f * 0.8;
      if (f > 0) {
        ctx.strokeStyle = '#ddd'; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.moveTo(d.x - 20 * sc, y - 10 * sc); ctx.lineTo(d.x - 40 * sc, y - 60 * sc);
        ctx.moveTo(d.x + 20 * sc, y - 10 * sc); ctx.lineTo(d.x + 40 * sc, y - 60 * sc); ctx.stroke();
        ctx.fillStyle = '#ff6b6b';
        ctx.beginPath(); ctx.arc(d.x, y - 60 * sc, 44 * sc, Math.PI, 0); ctx.fill();
        ctx.fillStyle = '#fff';
        ctx.beginPath(); ctx.moveTo(d.x - 15 * sc, y - 60 * sc); ctx.arc(d.x, y - 60 * sc, 15 * sc, Math.PI, 0); ctx.fill();
      }
      ctx.fillStyle = '#ffd43b'; ctx.fillRect(d.x - 22 * sc, y - 22 * sc, 44 * sc, 44 * sc);
      ctx.strokeStyle = '#a07c00'; ctx.lineWidth = 4; ctx.strokeRect(d.x - 22 * sc, y - 22 * sc, 44 * sc, 44 * sc);
    }
  }

  function drawProjectiles(s, v, alpha) {
    ctx.lineCap = 'round';
    for (const b of s.projectiles) {
      const x = b.x - b.vx * Sim.DT * (1 - alpha), y = b.y - b.vy * Sim.DT * (1 - alpha);
      if (!inView(v, x, y, 40)) continue;
      const W = W_[b.type];
      if (b.type === 'rocket') {
        const a = Math.atan2(b.vy, b.vx);
        ctx.save(); ctx.translate(x, y); ctx.rotate(a);
        ctx.fillStyle = '#ddd'; ctx.fillRect(-12, -4, 18, 8);
        ctx.fillStyle = '#ff6b6b'; ctx.beginPath(); ctx.moveTo(6, -4); ctx.lineTo(12, 0); ctx.lineTo(6, 4); ctx.fill();
        ctx.fillStyle = '#ffa94d'; ctx.beginPath(); ctx.arc(-14, 0, 4 + Math.random() * 3, 0, TAU); ctx.fill();
        ctx.restore();
        if (Math.random() < 0.6) app.fx.push({ k: 'smoke', x: x - Math.cos(a) * 14, y: y - Math.sin(a) * 14, vx: 0, vy: 0, t: 0, life: 0.5, r: 6 });
        continue;
      }
      const sp = Math.hypot(b.vx, b.vy), tail = Math.min(b.travel + 1, b.type === 'sniper' ? 90 : 34);
      ctx.strokeStyle = W.color; ctx.lineWidth = b.type === 'sniper' ? 4 : 3;
      ctx.beginPath(); ctx.moveTo(x - b.vx / sp * tail, y - b.vy / sp * tail); ctx.lineTo(x, y); ctx.stroke();
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(x - b.vx / sp * 8, y - b.vy / sp * 8); ctx.lineTo(x, y); ctx.stroke();
    }
  }

  function drawPlayers(s, v, alpha) {
    const mine = me();
    for (const p of s.players) {
      if (!p.alive || p.culled) continue;
      const x = lerp(p.px ?? p.x, p.x, alpha), y = lerp(p.py ?? p.y, p.y, alpha);
      if (!inView(v, x, y, 120)) continue;
      const isMe = p.id === app.me;
      // hidden in a bush: invisible to others unless close
      if (!isMe && p.hidden && app.mode === 'play' && mine && Math.hypot(mine.x - p.x, mine.y - p.y) > Sim.BUSH_REVEAL_DIST) continue;
      if (p.drop > 0) { drawParachute(p, x, y); continue; }
      drawPlayerBody(p, x, y, isMe);
      // name + health bar
      if (!isMe) {
        ctx.font = 'bold 13px system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
        ctx.fillStyle = 'rgba(0,0,0,0.45)'; ctx.fillText(p.name, x + 1, y - 29);
        ctx.fillStyle = '#fff'; ctx.fillText(p.name, x, y - 30);
        const hpW = 40;
        ctx.fillStyle = 'rgba(0,0,0,0.5)'; ctx.fillRect(x - hpW / 2 - 1, y - 28, hpW + 2, 6);
        ctx.fillStyle = '#51cf66'; ctx.fillRect(x - hpW / 2, y - 27, hpW * p.hp / 100, 4);
        if (p.shield > 0) { ctx.fillStyle = '#74c0fc'; ctx.fillRect(x - hpW / 2, y - 27, hpW * p.shield / 100, 2); }
      }
    }
  }

  function drawPlayerBody(p, x, y, isMe) {
    const R = Sim.PLAYER_R, a = p.angle;
    const w = Sim.curWeapon(p);
    ctx.globalAlpha = p.hidden ? 0.55 : 1;
    ctx.fillStyle = 'rgba(0,0,0,0.2)';
    ctx.beginPath(); ctx.arc(x + 3, y + 5, R, 0, TAU); ctx.fill();
    // weapon
    ctx.save(); ctx.translate(x, y); ctx.rotate(a);
    if (w && Sim.hasAmmo(w)) {
      const W = W_[w.type];
      ctx.fillStyle = '#2b2f36'; ctx.fillRect(R - 6, -5, W.len + 4, 10);
      ctx.fillStyle = W.color; ctx.fillRect(R - 4, -3, W.len, 6);
    }
    // hands
    ctx.fillStyle = p.color; ctx.strokeStyle = '#1c1c1c'; ctx.lineWidth = 2.5;
    const punch = p.fireCd > 0.3 && (!w || !Sim.hasAmmo(w)) ? 10 : 0;
    ctx.beginPath(); ctx.arc(R * 0.75 + punch, R * 0.55, 6, 0, TAU); ctx.fill(); ctx.stroke();
    ctx.beginPath(); ctx.arc(R * 0.75 + (w ? 8 : 0), -R * 0.55, 6, 0, TAU); ctx.fill(); ctx.stroke();
    ctx.restore();
    // body
    ctx.fillStyle = p.color;
    ctx.beginPath(); ctx.arc(x, y, R, 0, TAU); ctx.fill();
    ctx.lineWidth = isMe ? 4 : 3; ctx.strokeStyle = isMe ? '#fff' : '#1c1c1c'; ctx.stroke();
    // a little face so direction reads instantly
    ctx.fillStyle = '#1c1c1c';
    ctx.beginPath(); ctx.arc(x + Math.cos(a - 0.45) * R * 0.5, y + Math.sin(a - 0.45) * R * 0.5, 2.6, 0, TAU); ctx.fill();
    ctx.beginPath(); ctx.arc(x + Math.cos(a + 0.45) * R * 0.5, y + Math.sin(a + 0.45) * R * 0.5, 2.6, 0, TAU); ctx.fill();
    // muzzle flash
    for (const f of app.fx) {
      if (f.k === 'flash' && f.id === p.id && w) {
        const L = R + W_[w.type].len + 6;
        ctx.fillStyle = 'rgba(255,230,140,0.9)';
        ctx.beginPath(); ctx.arc(x + Math.cos(a) * L, y + Math.sin(a) * L, 9, 0, TAU); ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
  }

  function drawParachute(p, x, y) {
    const f = p.drop / Sim.DROP_TIME; // 1 high, 0 landed
    const sc = 1 + f * 0.9;
    ctx.fillStyle = 'rgba(0,0,0,0.22)';
    ctx.beginPath(); ctx.arc(x, y, Sim.PLAYER_R * (1 - f * 0.4), 0, TAU); ctx.fill();
    const yy = y - f * 90;
    ctx.strokeStyle = '#eee'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(x - 10 * sc, yy); ctx.lineTo(x - 30 * sc, yy - 40 * sc); ctx.moveTo(x + 10 * sc, yy); ctx.lineTo(x + 30 * sc, yy - 40 * sc); ctx.stroke();
    ctx.fillStyle = p.color;
    ctx.beginPath(); ctx.arc(x, yy - 40 * sc, 34 * sc, Math.PI, 0); ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,0.6)';
    ctx.beginPath(); ctx.moveTo(x - 12 * sc, yy - 40 * sc); ctx.arc(x, yy - 40 * sc, 12 * sc, Math.PI, 0); ctx.fill();
    ctx.fillStyle = p.color; ctx.strokeStyle = p.id === app.me ? '#fff' : '#1c1c1c'; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.arc(x, yy, Sim.PLAYER_R * sc * 0.8, 0, TAU); ctx.fill(); ctx.stroke();
  }

  function drawFx(dt, v) {
    const keep = [];
    for (const f of app.fx) {
      f.t += dt;
      if (f.t >= f.life) continue;
      keep.push(f);
      if (f.k === 'confetti' || f.k === 'flash') continue;
      const k = f.t / f.life;
      if (f.vx !== undefined) { f.x += f.vx * dt; f.y += f.vy * dt; f.vx *= 0.92; f.vy *= 0.92; }
      if (!inView(v, f.x, f.y, 140)) continue;
      if (f.k === 'spark') {
        ctx.globalAlpha = 1 - k; ctx.fillStyle = f.c;
        ctx.beginPath(); ctx.arc(f.x, f.y, 3.5, 0, TAU); ctx.fill();
      } else if (f.k === 'smoke') {
        ctx.globalAlpha = 0.45 * (1 - k); ctx.fillStyle = '#777';
        ctx.beginPath(); ctx.arc(f.x, f.y, f.r * (1 + k), 0, TAU); ctx.fill();
      } else if (f.k === 'boom') {
        ctx.globalAlpha = 1 - k;
        ctx.fillStyle = '#ffd43b'; ctx.beginPath(); ctx.arc(f.x, f.y, f.r * (0.3 + 0.7 * Math.sqrt(k)), 0, TAU); ctx.fill();
        ctx.fillStyle = '#ff922b'; ctx.beginPath(); ctx.arc(f.x, f.y, f.r * 0.6 * (0.3 + 0.7 * Math.sqrt(k)), 0, TAU); ctx.fill();
        ctx.strokeStyle = '#fff'; ctx.lineWidth = 4; ctx.beginPath(); ctx.arc(f.x, f.y, f.r * k * 1.2, 0, TAU); ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
    app.fx = keep;
    // floating damage numbers
    ctx.font = 'bold 18px system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    app.nums = app.nums.filter(n => (n.t += dt) < 0.8);
    for (const n of app.nums) {
      ctx.globalAlpha = 1 - n.t / 0.8;
      ctx.fillStyle = '#000'; ctx.fillText(n.v, n.x + 1.5, n.y - n.t * 50 + 1.5);
      ctx.fillStyle = n.c; ctx.fillText(n.v, n.x, n.y - n.t * 50);
    }
    ctx.globalAlpha = 1;
  }

  function drawZone(s, v, zoom) {
    const z = s.zone;
    // purple squall outside the circle (even-odd fill)
    ctx.fillStyle = 'rgba(110, 50, 190, 0.32)';
    ctx.beginPath();
    ctx.rect(v.x0 - 200, v.y0 - 200, v.x1 - v.x0 + 400, v.y1 - v.y0 + 400);
    ctx.arc(z.x, z.y, Math.max(0.1, z.r), 0, TAU, true);
    ctx.fill('evenodd');
    ctx.strokeStyle = 'rgba(200, 150, 255, 0.9)'; ctx.lineWidth = 6 / Math.max(zoom, 0.5);
    ctx.beginPath(); ctx.arc(z.x, z.y, Math.max(0.1, z.r), 0, TAU); ctx.stroke();
    if (z.stage !== 'done') {
      ctx.strokeStyle = 'rgba(255,255,255,0.85)'; ctx.lineWidth = 4 / Math.max(zoom, 0.5);
      ctx.setLineDash([22, 16]);
      ctx.beginPath(); ctx.arc(z.nx, z.ny, Math.max(0.1, z.nr), 0, TAU); ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  // Arrow towards the safe circle when you're outside the next one.
  function drawZoneArrow(s, p) {
    if (!p || !p.alive || app.mode !== 'play') return;
    const z = s.zone;
    const tx = z.stage === 'done' ? z.x : z.nx, ty = z.stage === 'done' ? z.y : z.ny, tr = z.stage === 'done' ? z.r : z.nr;
    const d = Math.hypot(p.x - tx, p.y - ty);
    if (d < tr) return;
    const a = Math.atan2(ty - p.y, tx - p.x);
    const pulse = 0.6 + 0.4 * Math.sin(s.time * 6);
    ctx.save(); ctx.translate(p.x + Math.cos(a) * 58, p.y + Math.sin(a) * 58); ctx.rotate(a);
    ctx.globalAlpha = pulse; ctx.fillStyle = '#fff'; ctx.strokeStyle = '#5f3dc4'; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.moveTo(14, 0); ctx.lineTo(-8, -11); ctx.lineTo(-3, 0); ctx.lineTo(-8, 11); ctx.closePath(); ctx.fill(); ctx.stroke();
    ctx.restore(); ctx.globalAlpha = 1;
  }

  function roundRect(x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
  }

  // ------------------------------------------------------------------- HUD
  function hudText(text, x, y, size, color, align, weight) {
    ctx.font = `${weight || 800} ${size}px system-ui, sans-serif`;
    ctx.textAlign = align || 'center'; ctx.textBaseline = 'middle';
    ctx.lineWidth = Math.max(3, size / 5); ctx.strokeStyle = 'rgba(0,0,0,0.65)'; ctx.lineJoin = 'round';
    ctx.strokeText(text, x, y);
    ctx.fillStyle = color || '#fff'; ctx.fillText(text, x, y);
  }
  function pill(x, y, w, h, color) {
    ctx.fillStyle = color || 'rgba(10,24,38,0.65)'; roundRect(x, y, w, h, h / 2); ctx.fill();
  }

  function drawHud(s, dt, focus) {
    hudButtons = [];
    const p = me();
    const u = Math.max(0.75, Math.min(1.25, Math.min(W, H) / 560)); // ui scale
    const safeTop = 10;
    // hurt / squall vignette
    const z = s.zone;
    const inSquall = p.alive && p.drop <= 0 && Math.hypot(p.x - z.x, p.y - z.y) > z.r;
    app.hurtFlash = Math.max(0, app.hurtFlash - dt);
    if (app.hurtFlash > 0 || inSquall) {
      const g = ctx.createRadialGradient(W / 2, H / 2, Math.min(W, H) * 0.35, W / 2, H / 2, Math.max(W, H) * 0.75);
      const col = inSquall ? '120,50,200' : '220,30,30';
      g.addColorStop(0, `rgba(${col},0)`); g.addColorStop(1, `rgba(${col},${inSquall ? 0.45 : app.hurtFlash * 1.4})`);
      ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    }

    // top centre: alive / kills / zone
    const cx = W / 2;
    const pw = 108 * u, ph = 30 * u;
    pill(cx - pw - 4, safeTop, pw, ph); pill(cx + 4, safeTop, pw, ph);
    hudText(`${s.aliveCount} alive`, cx - pw / 2 - 4, safeTop + ph / 2, 15 * u, '#fff');
    hudText(`${p.kills} kills`, cx + pw / 2 + 4, safeTop + ph / 2, 15 * u, '#ffe066');
    let zt;
    if (z.stage === 'wait') zt = `Squall closes in ${fmtTime(z.tEnd - s.time)}`;
    else if (z.stage === 'shrink') zt = `Squall closing… ${fmtTime(z.tEnd - s.time)}`;
    else zt = 'Final squall!';
    hudText(zt, cx, safeTop + ph + 16 * u, 14 * u, z.stage === 'wait' ? '#e5dbff' : '#d0a6ff');
    if (inSquall) hudText('You are in the squall! Follow the arrow', cx, safeTop + ph + 40 * u, 15 * u, '#ffb3ff');

    if (app.online) hudText(`ping ${Math.round(app.ping)} ms`, W - 12, Math.min(150 * u, Math.min(W, H) * 0.3) + 30, 11 * u, 'rgba(255,255,255,0.75)', 'right', 700);
    // minimap (top-right)
    drawMinimap(s, focus, u);
    // kill feed (top-left)
    let fy = safeTop + 12 * u;
    for (const f of app.feed) f.t += dt;
    app.feed = app.feed.filter(f => f.t < 7);
    for (const f of app.feed) {
      ctx.globalAlpha = Math.min(1, (7 - f.t) / 1.0);
      const wname = f.w === 'zone' ? 'squall' : W_[f.w] ? W_[f.w].name : f.w;
      const text = f.killer ? `${f.killer} › ${f.victim}  [${wname}]` : `${f.victim} ${f.vId === app.me ? 'were' : 'was'} swept away`;
      const mineLine = f.kId === app.me || f.vId === app.me;
      hudText(text, 12, fy, 12.5 * u, mineLine ? '#ffe066' : '#fff', 'left', 700);
      fy += 19 * u;
    }
    ctx.globalAlpha = 1;

    // banners (centre)
    app.banners = app.banners.filter(b => (b.t += dt) < b.life);
    let by = H * 0.27;
    for (const b of app.banners) {
      const a = Math.min(1, b.t * 5, (b.life - b.t) * 2);
      ctx.globalAlpha = a;
      hudText(b.text, cx, by, 20 * u, b.color);
      by += 30 * u;
    }
    ctx.globalAlpha = 1;
    // pickup toasts (above player)
    app.toasts = app.toasts.filter(t => (t.t += dt) < t.life);
    let ty = H / 2 - 50 * u;
    for (const t of app.toasts) {
      ctx.globalAlpha = Math.min(1, (t.life - t.t) * 2);
      hudText(t.text, cx, ty - t.t * 20, 16 * u, t.color);
      ty -= 22 * u;
    }
    ctx.globalAlpha = 1;
    // hit marker
    if (app.hitMark > 0 && app.mode === 'play') {
      app.hitMark -= dt;
      const hx = touchMode ? W / 2 : mouse.x, hy = touchMode ? H / 2 : mouse.y;
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 2.5;
      ctx.beginPath();
      for (const [sx, sy] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) { ctx.moveTo(hx + sx * 6, hy + sy * 6); ctx.lineTo(hx + sx * 13, hy + sy * 13); }
      ctx.stroke();
    }

    if (app.mode === 'dead') {
      const t = app.spectate >= 0 ? s.players[app.spectate] : null;
      if (t) hudText(`${app.ff ? 'Skipping ahead' : 'Spectating'}: ${t.name} (${t.kills} kills)`, cx, H - 30, 15 * u, '#fff');
      return;
    }
    if (app.mode !== 'play') return;

    // bottom centre: health + shield + weapons
    const barW = Math.min(300 * u, W * 0.5), barH = 14 * u;
    const bx = cx - barW / 2;
    const slotW = 92 * u, slotH = 54 * u, gap = 8 * u;
    const slotsY = H - slotH - 14 * u;
    const barY = slotsY - barH - 14 * u;
    pill(bx - 4, barY - 4 - barH * 0.6, barW + 8, barH * 1.6 + 8);
    ctx.fillStyle = 'rgba(0,0,0,0.4)'; ctx.fillRect(bx, barY, barW, barH);
    ctx.fillStyle = p.hp > 35 ? '#51cf66' : '#ff6b6b'; ctx.fillRect(bx, barY, barW * Math.max(0, p.hp) / 100, barH);
    ctx.fillStyle = 'rgba(0,0,0,0.4)'; ctx.fillRect(bx, barY - barH * 0.6 - 1, barW, barH * 0.6);
    ctx.fillStyle = '#4dabf7'; ctx.fillRect(bx, barY - barH * 0.6 - 1, barW * p.shield / 100, barH * 0.6);
    hudText(`${Math.ceil(p.hp)}`, bx + barW / 2, barY + barH / 2, 12 * u, '#fff');

    for (let i = 0; i < 2; i++) {
      const w = p.slots[i];
      const x = cx + (i === 0 ? -slotW - gap / 2 : gap / 2), y = slotsY;
      const active = i === p.cur;
      ctx.fillStyle = active ? 'rgba(255,224,102,0.25)' : 'rgba(10,24,38,0.65)';
      roundRect(x, y, slotW, slotH, 12 * u); ctx.fill();
      ctx.strokeStyle = active ? '#ffe066' : 'rgba(255,255,255,0.25)'; ctx.lineWidth = active ? 3 : 1.5;
      roundRect(x, y, slotW, slotH, 12 * u); ctx.stroke();
      if (w) {
        const W = W_[w.type];
        hudText(W.name, x + slotW / 2, y + 17 * u, 14 * u, W.color);
        const ammoTxt = p.reloadT > 0 && active ? 'reloading…' : `${w.mag} / ${w.ammo}`;
        hudText(ammoTxt, x + slotW / 2, y + 38 * u, 13 * u, w.mag === 0 && w.ammo === 0 ? '#ff8787' : '#fff', 'center', 700);
        if (active && p.reloadT > 0) {
          ctx.fillStyle = '#ffe066';
          ctx.fillRect(x + 8, y + slotH - 7, (slotW - 16) * (1 - p.reloadT / W.reload), 3);
        }
      } else hudText(i === 0 && !p.slots[1] ? 'Fists' : 'empty', x + slotW / 2, y + slotH / 2, 13 * u, 'rgba(255,255,255,0.5)', 'center', 700);
      if (!touchMode) hudText(String(i + 1), x + 10 * u, y + 10 * u, 10 * u, 'rgba(255,255,255,0.6)');
      hudButtons.push({ x, y, w: slotW, h: slotH, action: () => { if (active) ctl.reload++; else ctl.slot = i; } });
    }

    // swap prompt when standing on a different weapon and both slots are full
    const near = nearbySwap(s, p);
    if (near) {
      const label = `${touchMode ? 'Tap' : 'E'}: swap for ${W_[near.type].name}`;
      ctx.font = `800 ${15 * u}px system-ui, sans-serif`;
      const tw = ctx.measureText(label).width + 30 * u, th = 40 * u;
      const x = cx - tw / 2, y = barY - barH - th - 16 * u;
      ctx.fillStyle = 'rgba(255,224,102,0.92)'; roundRect(x, y, tw, th, 12 * u); ctx.fill();
      ctx.fillStyle = '#1b1b1b'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(label, cx, y + th / 2);
      hudButtons.push({ x, y, w: tw, h: th, action: () => { ctl.interact++; } });
    }

    if (touchMode) drawSticks();
    else if (app.mode === 'play') { // crosshair
      ctx.strokeStyle = 'rgba(255,255,255,0.9)'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(mouse.x, mouse.y, 9, 0, TAU);
      ctx.moveTo(mouse.x - 15, mouse.y); ctx.lineTo(mouse.x - 5, mouse.y); ctx.moveTo(mouse.x + 5, mouse.y); ctx.lineTo(mouse.x + 15, mouse.y);
      ctx.moveTo(mouse.x, mouse.y - 15); ctx.lineTo(mouse.x, mouse.y - 5); ctx.moveTo(mouse.x, mouse.y + 5); ctx.lineTo(mouse.x, mouse.y + 15);
      ctx.stroke();
    }
  }

  function nearbySwap(s, p) {
    if (!p.slots[0] || !p.slots[1] || p.drop > 0) return null;
    let best = null, bd = (Sim.PLAYER_R + Sim.PICKUP_R + 10) ** 2;
    for (const k of s.pickups) {
      if (k.kind !== 'weapon' || p.slots.some(w => w && w.type === k.type)) continue;
      const d = (k.x - p.x) ** 2 + (k.y - p.y) ** 2;
      if (d < bd) { bd = d; best = k; }
    }
    return best;
  }

  function drawSticks() {
    const R = stickR();
    const defaults = { move: [R + 40, H - R - 50], aim: [W - R - 40, H - R - 50] };
    for (const name of ['move', 'aim']) {
      const st = sticks[name];
      const active = st.id !== null;
      const ox = active ? st.ox : defaults[name][0], oy = active ? st.oy : defaults[name][1];
      ctx.globalAlpha = active ? 0.55 : 0.22;
      ctx.fillStyle = 'rgba(255,255,255,0.18)'; ctx.strokeStyle = '#fff'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(ox, oy, R, 0, TAU); ctx.fill(); ctx.stroke();
      let kx = ox, ky = oy;
      if (active) {
        const v = stickVec(st); kx = ox + v.x * R; ky = oy + v.y * R;
      }
      ctx.fillStyle = name === 'aim' ? (active && stickVec(st).m > 0.45 ? '#ff6b6b' : '#ffa8a8') : '#fff';
      ctx.beginPath(); ctx.arc(kx, ky, R * 0.42, 0, TAU); ctx.fill();
      if (!active) hudText(name === 'move' ? 'MOVE' : 'AIM + FIRE', ox, oy, 11, '#fff');
    }
    ctx.globalAlpha = 1;
  }

  function buildMinimap(map) {
    const c = document.createElement('canvas');
    const N = 256; c.width = N; c.height = N;
    const g = c.getContext('2d');
    const k = N / Sim.MAP_SIZE;
    g.fillStyle = '#1d5d80'; g.fillRect(0, 0, N, N);
    g.fillStyle = '#7cc26b'; g.fillRect(0, 0, N, N);
    for (const d of map.decor) if (d.c === 'town') { g.fillStyle = '#c9b48a'; g.beginPath(); g.arc(d.x * k, d.y * k, d.r * k, 0, TAU); g.fill(); }
    g.fillStyle = '#9c7a57'; for (const f of map.floors) g.fillRect(f.x * k, f.y * k, f.w * k, f.h * k);
    for (const o of map.obstacles) {
      if (o.t === 'c') { g.fillStyle = o.kind === 'tree' ? '#2f7d32' : '#8e9aa6'; g.beginPath(); g.arc(o.x * k, o.y * k, Math.max(1.2, o.r * k), 0, TAU); g.fill(); }
      else if (o.kind === 'crate') { g.fillStyle = '#c98b3f'; g.fillRect(o.x * k, o.y * k, Math.max(1.5, o.w * k), Math.max(1.5, o.h * k)); }
      else { g.fillStyle = '#5b4636'; g.fillRect(o.x * k, o.y * k, Math.max(1, o.w * k), Math.max(1, o.h * k)); }
    }
    minimap.canvas = c; minimap.seed = map.seed;
  }

  function drawMinimap(s, focus, u) {
    if (minimap.seed !== s.map.seed) buildMinimap(s.map);
    const size = Math.round(Math.min(150 * u, Math.min(W, H) * 0.3));
    const x = W - size - 10, y = 10;
    const k = size / Sim.MAP_SIZE;
    ctx.save();
    ctx.fillStyle = 'rgba(10,24,38,0.7)'; roundRect(x - 4, y - 4, size + 8, size + 8, 10); ctx.fill();
    roundRect(x, y, size, size, 6); ctx.clip();
    ctx.drawImage(minimap.canvas, x, y, size, size);
    const z = s.zone;
    ctx.fillStyle = 'rgba(110,50,190,0.45)';
    ctx.beginPath(); ctx.rect(x, y, size, size); ctx.arc(x + z.x * k, y + z.y * k, Math.max(0.1, z.r * k), 0, TAU, true); ctx.fill('evenodd');
    if (z.stage !== 'done') {
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5; ctx.setLineDash([4, 3]);
      ctx.beginPath(); ctx.arc(x + z.nx * k, y + z.ny * k, Math.max(0.1, z.nr * k), 0, TAU); ctx.stroke(); ctx.setLineDash([]);
    }
    for (const d of s.drops) {
      ctx.fillStyle = '#ffd43b'; ctx.strokeStyle = '#000'; ctx.lineWidth = 1;
      ctx.fillRect(x + d.x * k - 4, y + d.y * k - 4, 8, 8); ctx.strokeRect(x + d.x * k - 4, y + d.y * k - 4, 8, 8);
    }
    // gold loot from landed drops
    ctx.fillStyle = '#ffd43b';
    for (const p of s.pickups) if (p.gold && p.kind === 'weapon') { ctx.beginPath(); ctx.arc(x + p.x * k, y + p.y * k, 3, 0, TAU); ctx.fill(); }
    if (focus) {
      const px = x + focus.x * k, py = y + focus.y * k;
      ctx.save(); ctx.translate(px, py); ctx.rotate(focus.angle);
      ctx.fillStyle = focus.id === app.me ? '#ffe066' : '#fff'; ctx.strokeStyle = '#000'; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(6, 0); ctx.lineTo(-4, -4.5); ctx.lineTo(-4, 4.5); ctx.closePath(); ctx.fill(); ctx.stroke();
      ctx.restore();
    }
    ctx.restore();
  }

  function renderPicker() {
    const map = app.map;
    ctx.fillStyle = '#16324a'; ctx.fillRect(0, 0, W, H);
    const v = pickerView();
    ctx.setTransform(DPR * v.zoom, 0, 0, DPR * v.zoom, DPR * v.ox, DPR * v.oy);
    // ocean waves backdrop
    const all = { x0: -1e4, y0: -1e4, x1: 1e4, y1: 1e4 };
    drawGround(map, all, true);
    drawObstacles(map, all);
    drawBushes(map, all, null);
    ctx.font = `bold ${Math.round(16 / v.zoom)}px system-ui, sans-serif`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    for (const t of map.towns) {
      ctx.lineWidth = 5 / v.zoom; ctx.strokeStyle = 'rgba(0,0,0,0.65)'; ctx.lineJoin = 'round';
      ctx.strokeText(t.name, t.x, t.y); ctx.fillStyle = '#fff'; ctx.fillText(t.name, t.x, t.y);
    }
    if (app.land) {
      const pulse = 1 + 0.15 * Math.sin(performance.now() / 180);
      ctx.strokeStyle = '#ffe066'; ctx.lineWidth = 6 / v.zoom;
      ctx.beginPath(); ctx.arc(app.land.x, app.land.y, 26 / v.zoom * pulse, 0, TAU); ctx.stroke();
      ctx.fillStyle = '#ffe066';
      ctx.beginPath(); ctx.arc(app.land.x, app.land.y, 7 / v.zoom, 0, TAU); ctx.fill();
      ctx.lineWidth = 5 / v.zoom; ctx.strokeStyle = 'rgba(0,0,0,0.7)';
      ctx.strokeText('YOU', app.land.x, app.land.y - 40 / v.zoom); ctx.fillText('YOU', app.land.x, app.land.y - 40 / v.zoom);
    }
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  }

  // -------------------------------------------------------------------- boot
  showPicker();
  connect();
  requestAnimationFrame(frame);

  // debug/testing hook (used by the headless smoke test)
  window.__driftfall = { app, startMatch, showPicker, pickLanding, joinOnline, conn };
})();
