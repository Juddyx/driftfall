#!/usr/bin/env node
/*
 * Driftfall game server: authoritative, runs the same sim.js as the browser.
 *
 *   node server/server.js [--port 8080] [--lobby-wait 15] [--speed 1] [--replays dir]
 *
 * Clients send inputs only; the server steps the simulation at 60 Hz and sends
 * per-client snapshots at 20 Hz. A lobby fills its empty slots with bots after
 * --lobby-wait seconds (or starts at once when 32 players are in).
 * Serves the game itself on the same port: http://host:port/
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const Sim = require('../sim.js');
const Net = require('../netcode.js');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : def;
}
const PORT = +arg('port', process.env.PORT || 8080);
const LOBBY_WAIT = +arg('lobby-wait', 15);          // seconds before bots fill the lobby
const SPEED = +arg('speed', 1);                     // >1 only for load tests
const REPLAYS = arg('replays', '');                 // directory to save match replays in
const MAX_PLAYERS = 32;
const END_LINGER = 6;                               // seconds a finished match keeps sending
const ROOT = path.join(__dirname, '..');
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// --------------------------------------------------------------- http
const STATIC = {
  '/': ['dist/index.html', 'index.html'], '/index.html': ['index.html'],
  '/sim.js': ['sim.js'], '/netcode.js': ['netcode.js'], '/client.js': ['client.js'],
};
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
const stats = { started: Date.now(), ticks: 0, tickMsSum: 0, tickMsMax: 0, bytesOut: 0, msgsIn: 0, matchesPlayed: 0, errors: 0, inputsDropped: 0, inputsStarved: 0, inputsUsed: 0 };

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/stats') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(statsSnapshot()));
    return;
  }
  const files = STATIC[url];
  if (!files) { res.writeHead(404); res.end('not found'); return; }
  const file = files.map(f => path.join(ROOT, f)).find(f => fs.existsSync(f));
  if (!file) { res.writeHead(404); res.end('not built'); return; }
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)], 'cache-control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
});

// --------------------------------------------------------------- lobby + matches
let lobby = newLobby();
const matches = new Set();
const conns = new Set();

function newLobby() {
  return { mapSeed: (Math.random() * 0x7fffffff) >>> 0 || 1, members: new Set(), deadline: 0, lastInfo: 0 };
}

function send(c, msg) {
  if (c.ws.readyState !== 1) return;
  const data = JSON.stringify(msg);
  stats.bytesOut += data.length;
  c.ws.send(data);
}

function cleanName(n) {
  n = typeof n === 'string' ? n.replace(/[^\p{L}\p{N} _\-.]/gu, '').trim().slice(0, 16) : '';
  return n || 'Player';
}

function joinLobby(c, name) {
  if (c.match) leaveMatch(c);
  c.name = cleanName(name || c.name);
  c.land = null;
  lobby.members.add(c);
  c.lobby = lobby;
  if (!lobby.deadline) lobby.deadline = Date.now() + LOBBY_WAIT * 1000 / SPEED;
  lobbyInfo(true);
}

function lobbyInfo(force) {
  const now = Date.now();
  if (!force && now - lobby.lastInfo < 500) return;
  lobby.lastInfo = now;
  const msg = { t: 'lobby', mapSeed: lobby.mapSeed, count: lobby.members.size, max: MAX_PLAYERS,
    startsIn: lobby.deadline ? Math.max(0, (lobby.deadline - now) / 1000 * SPEED) : LOBBY_WAIT };
  for (const c of lobby.members) send(c, msg);
}

function startMatch() {
  const members = Array.from(lobby.members).filter(c => c.ws.readyState === 1).slice(0, MAX_PLAYERS);
  const L = lobby;
  lobby = newLobby();
  if (!members.length) return;
  const humans = members.map((c, i) => ({ id: i, name: c.name, x: c.land ? c.land.x : null, y: c.land ? c.land.y : null }));
  const seed = (Math.random() * 0x7fffffff) >>> 0 || 1;
  const s = Sim.createMatch({ seed, mapSeed: L.mapSeed, humans });
  const m = { s, enc: new Net.SnapshotEncoder(s), clients: new Map(), endAt: 0, id: ++stats.matchesPlayed,
    replay: { seed, mapSeed: L.mapSeed, humans, log: [], takeovers: [] }, lastRec: new Map() };
  members.forEach((c, i) => {
    c.lobby = null; c.match = m; c.pid = i; c.queue = []; c.last = null; c.ack = 0; c.focus = i; c.lastSeq = 0;
    m.clients.set(i, c);
    send(c, Net.encodeStart(s, i));
  });
  matches.add(m);
  log(`match ${m.id} started: ${members.length} human(s) + ${s.players.length - members.length} bots, map ${L.mapSeed}`);
}

function leaveMatch(c) {
  const m = c.match;
  if (!m) return;
  m.clients.delete(c.pid);
  if (!m.s.over && m.s.players[c.pid].alive && m.s.players[c.pid].human) {
    m.replay.takeovers.push([m.s.tick + 1, c.pid]);
    m.pendingTakeovers = (m.pendingTakeovers || []).concat(c.pid);
  }
  c.match = null;
}

// Pick this tick's input for a human: one queued input per tick. If the client
// is behind (nothing queued) the player stands still but keeps aiming/firing;
// if far ahead (lag burst), old inputs are dropped to bound latency.
function nextInput(c) {
  const q = c.queue;
  while (q.length > 6) {
    const d = q.shift();
    stats.inputsDropped++;
    if (d.inp.slot >= 0 && q[0].inp.slot < 0) q[0].inp.slot = d.inp.slot; // keep weapon switches
  }
  if (q.length) {
    const x = q.shift();
    c.ack = x.seq; c.last = x.inp;
    stats.inputsUsed++;
    return x.inp;
  }
  stats.inputsStarved++;
  const l = c.last;
  return l ? { mx: 0, my: 0, aim: l.aim, fire: l.fire, slot: -1, interact: l.interact, reload: l.reload } : null;
}

function tickMatch(m) {
  const s = m.s;
  if (s.over) {
    if (!m.endAt) {
      m.endAt = Date.now() + END_LINGER * 1000 / SPEED;
      log(`match ${m.id} over at ${s.time.toFixed(1)}s, winner ${s.players[s.winner] ? s.players[s.winner].name : '-'}`);
      saveReplay(m);
    }
    if (Date.now() > m.endAt) {
      for (const c of m.clients.values()) c.match = null;
      matches.delete(m);
    }
    return;
  }
  if (m.pendingTakeovers) {
    for (const id of m.pendingTakeovers) Sim.takeOverWithBot(s, id);
    m.pendingTakeovers = null;
  }
  const inputs = {};
  for (const [id, c] of m.clients) {
    if (!s.players[id].human) continue;
    const inp = nextInput(c);
    if (!inp) continue;
    inputs[id] = inp;
    // record changes for the replay
    const prev = m.lastRec.get(id);
    const row = [inp.mx, inp.my, inp.aim, inp.fire ? 1 : 0, inp.slot, inp.interact, inp.reload];
    if (!prev || row.some((v, i) => v !== prev[i])) { m.replay.log.push([s.tick + 1, id].concat(row)); m.lastRec.set(id, row); }
  }
  // humans without an input this tick get the sim's empty input; record that too
  for (const p of s.players) {
    if (p.human && !inputs[p.id] && m.lastRec.has(p.id) && m.lastRec.get(p.id) !== null) {
      m.replay.log.push([s.tick + 1, p.id, null]); m.lastRec.set(p.id, null);
    }
  }
  Sim.step(s, inputs);
  m.enc.collect(s);
  if (s.tick % Net.SNAP_EVERY === 0 || s.over) {
    m.enc.beginSnapshot(s);
    for (const [id, c] of m.clients) {
      if (c.ws.bufferedAmount > 512 * 1024) continue; // slow client: skip a frame
      c.focus = Net.SnapshotEncoder.focusFor(s, id, c.focus);
      send(c, m.enc.forClient(s, id, c.ack, c.focus));
    }
    m.enc.endSnapshot();
  }
}

function saveReplay(m) {
  m.replay.finalTick = m.s.tick;
  m.replay.finalHash = Sim.hashState(m.s);
  if (!REPLAYS) return;
  try {
    fs.mkdirSync(REPLAYS, { recursive: true });
    fs.writeFileSync(path.join(REPLAYS, `match-${m.id}.json`), JSON.stringify(m.replay));
  } catch (e) { log('replay save failed', e.message); }
}

// --------------------------------------------------------------- websocket
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16 * 1024 });
wss.on('connection', (ws) => {
  const c = { ws, name: 'Player', lobby: null, match: null, pid: -1, queue: [], last: null, ack: 0, focus: -1, land: null };
  conns.add(c);
  send(c, { t: 'hi', lobbyWait: LOBBY_WAIT });
  ws.on('message', (data) => {
    stats.msgsIn++;
    let m;
    try { m = JSON.parse(data); } catch (e) { return; }
    if (!m || typeof m.t !== 'string') return;
    try {
      switch (m.t) {
        case 'i': {
          if (!c.match || c.queue.length >= 120) break;
          const x = Net.unpackInput(m);
          if (x.seq <= c.lastSeq) break;               // duplicate or out of order: ignore
          c.lastSeq = x.seq;
          c.queue.push(x);
          break;
        }
        case 'join': joinLobby(c, m.name); break;
        case 'land':
          if (c.lobby && typeof m.x === 'number' && typeof m.y === 'number' && isFinite(m.x) && isFinite(m.y)) {
            c.land = { x: Math.max(0, Math.min(Sim.MAP_SIZE, m.x)), y: Math.max(0, Math.min(Sim.MAP_SIZE, m.y)) };
          }
          break;
        case 'leave':
          if (c.lobby) { c.lobby.members.delete(c); c.lobby = null; }
          leaveMatch(c);
          break;
        case 'ping': send(c, { t: 'pong', c: m.c }); break;
      }
    } catch (e) { stats.errors++; log('message error', e.stack); }
  });
  ws.on('close', () => {
    conns.delete(c);
    if (c.lobby) c.lobby.members.delete(c);
    leaveMatch(c);
  });
  ws.on('error', () => {});
});

// --------------------------------------------------------------- loop
const TICK_MS = 1000 / 60 / SPEED;
let next = performance.now();
function loop() {
  const now = performance.now();
  let n = 0;
  while (now >= next && n < 10) {
    const t0 = performance.now();
    try {
      if (lobby.members.size && (Date.now() >= lobby.deadline || lobby.members.size >= MAX_PLAYERS)) startMatch();
      if (lobby.members.size) lobbyInfo(false);
      for (const m of matches) tickMatch(m);
    } catch (e) { stats.errors++; log('tick error', e.stack); }
    const ms = performance.now() - t0;
    stats.ticks++; stats.tickMsSum += ms; if (ms > stats.tickMsMax) stats.tickMsMax = ms;
    next += TICK_MS; n++;
  }
  if (n === 10) next = performance.now(); // fell far behind: don't spiral
  setTimeout(loop, Math.max(0, Math.min(4, next - performance.now())));
}

function statsSnapshot() {
  const up = (Date.now() - stats.started) / 1000;
  return {
    uptime: Math.round(up), connections: conns.size, lobby: lobby.members.size,
    matches: Array.from(matches).map(m => ({ id: m.id, time: +m.s.time.toFixed(1), alive: m.s.aliveCount, humans: m.clients.size, over: m.s.over })),
    matchesPlayed: stats.matchesPlayed, errors: stats.errors,
    tickMsAvg: +(stats.tickMsSum / Math.max(1, stats.ticks)).toFixed(3), tickMsMax: +stats.tickMsMax.toFixed(2),
    kbOutPerSec: +(stats.bytesOut / 1024 / Math.max(1, up)).toFixed(1), msgsInPerSec: +(stats.msgsIn / Math.max(1, up)).toFixed(0),
    inputsUsed: stats.inputsUsed, inputsDropped: stats.inputsDropped, inputsStarved: stats.inputsStarved,
    memMB: Math.round(process.memoryUsage().rss / 1048576),
  };
}

server.listen(PORT, () => {
  log(`Driftfall server on http://localhost:${PORT}  (lobby wait ${LOBBY_WAIT}s${SPEED !== 1 ? `, speed x${SPEED}` : ''})`);
  loop();
});
process.on('uncaughtException', (e) => { stats.errors++; log('uncaught', e.stack); });
