#!/usr/bin/env node
/*
 * Driftfall balance + health test: runs bot-only matches over many seeds.
 *   node test.js            (40 seeds)
 *   node test.js 100        (100 seeds)
 * Exits non-zero if any check fails.
 */
'use strict';
const Sim = require('./sim.js');

const SEEDS = parseInt(process.argv[2], 10) || 40;
const MAX_TIME = 420;                 // a match that runs longer than this "did not finish"
const TARGET = [150, 200];            // average match length target, seconds
const STUCK_BLOCKED_SECS = 4;         // pushing into a wall continuously this long = stuck
const STUCK_IDLE_SECS = 20;           // not in a fight yet barely moving this long = stuck

function runMatch(seed) {
  const s = Sim.createMatch({ seed });
  const track = s.players.map(() => ({ blocked: 0, maxBlocked: 0, hist: [], stuckIdle: false }));
  const stuck = [];
  while (!s.over && s.time < MAX_TIME) {
    Sim.step(s);
    for (const p of s.players) {
      if (!p.alive || p.drop > 0) continue;
      const tr = track[p.id];
      // 1) blocked: commanded to move but making < 30% progress, continuously
      if (p.wantMove > 0 && p.moved < p.wantMove * 0.3) tr.blocked += Sim.DT; else tr.blocked = 0;
      if (tr.blocked > tr.maxBlocked) tr.maxBlocked = tr.blocked;
      // 2) idle: sample once per second; flag if a non-fighting bot hasn't
      //    left a small area for STUCK_IDLE_SECS
      if (s.tick % 60 === 0) {
        tr.hist.push({ x: p.x, y: p.y, fight: p.bot.mode === 'fight' || p.bot.mode === 'camp' || p.bot.target >= 0 });
        if (tr.hist.length > STUCK_IDLE_SECS) tr.hist.shift();
        if (tr.hist.length === STUCK_IDLE_SECS && !tr.stuckIdle && !tr.hist.some(h => h.fight)) {
          let maxD = 0;
          for (const h of tr.hist) maxD = Math.max(maxD, Math.hypot(h.x - tr.hist[0].x, h.y - tr.hist[0].y));
          if (maxD < 60) {
            tr.stuckIdle = true;
            stuck.push({ seed, id: p.id, kind: 'idle', t: +s.time.toFixed(1), x: Math.round(p.x), y: Math.round(p.y), mode: p.bot.mode });
          }
        }
      }
    }
  }
  track.forEach((tr, id) => {
    if (tr.maxBlocked >= STUCK_BLOCKED_SECS) stuck.push({ seed, id, kind: 'blocked', secs: +tr.maxBlocked.toFixed(1) });
  });
  return {
    seed, time: s.time, over: s.over, winner: s.winner,
    winnerKills: s.over ? s.players[s.winner].kills : 0,
    stats: s.stats, stuck,
    unstuckCount: s.players.reduce((a, p) => a + (p.bot ? p.bot.unstuckCount : 0), 0),
    hash: stateHash(s),
  };
}

function stateHash(s) {
  let h = 2166136261;
  const add = (v) => { h ^= Math.round(v * 1000) | 0; h = Math.imul(h, 16777619); };
  add(s.tick);
  for (const p of s.players) { add(p.x); add(p.y); add(p.hp); add(p.shield); add(p.kills); }
  add(s.pickups.length); add(s.projectiles.length);
  return (h >>> 0).toString(16);
}

const t0 = Date.now();
const results = [];
for (let seed = 1; seed <= SEEDS; seed++) results.push(runMatch(seed));
const wall = (Date.now() - t0) / 1000;

const checks = [];
const check = (name, ok, detail) => checks.push({ name, ok, detail });

// --- match length
const times = results.map(r => r.time);
const avg = times.reduce((a, b) => a + b, 0) / times.length;
const sorted = times.slice().sort((a, b) => a - b);
const pct = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
check('average match length in target', avg >= TARGET[0] && avg <= TARGET[1],
  `avg ${avg.toFixed(1)}s (target ${TARGET[0]}-${TARGET[1]}), min ${sorted[0].toFixed(0)}  p10 ${pct(0.1).toFixed(0)}  median ${pct(0.5).toFixed(0)}  p90 ${pct(0.9).toFixed(0)}  max ${sorted[sorted.length - 1].toFixed(0)}`);

// --- every match finishes
const unfinished = results.filter(r => !r.over);
check('every match finishes', unfinished.length === 0,
  unfinished.length ? `unfinished seeds: ${unfinished.map(r => r.seed).join(', ')}` : `${results.length}/${results.length} finished`);

// --- winners vary
const winners = new Map();
for (const r of results) winners.set(r.winner, (winners.get(r.winner) || 0) + 1);
const topWin = Math.max(...winners.values());
check('winners vary', winners.size >= Math.min(10, Math.ceil(SEEDS * 0.4)) && topWin <= Math.max(3, SEEDS * 0.15),
  `${winners.size} different winning slots, most wins by one slot: ${topWin}; avg winner kills ${(results.reduce((a, r) => a + r.winnerKills, 0) / results.length).toFixed(1)}`);

// --- all weapons used
const shots = {}, kills = {};
for (const r of results) {
  for (const k in r.stats.shots) shots[k] = (shots[k] || 0) + r.stats.shots[k];
  for (const k in r.stats.kills) kills[k] = (kills[k] || 0) + r.stats.kills[k];
}
const totalKills = Object.values(kills).reduce((a, b) => a + b, 0);
const unused = Sim.GUN_TYPES.filter(w => !(kills[w] > 0));
check('all weapons get kills', unused.length === 0,
  Sim.GUN_TYPES.concat(['fists', 'zone']).map(w => `${w} ${((kills[w] || 0) / totalKills * 100).toFixed(1)}%`).join('  '));

// --- kills spread across the match
const buckets = [0, 30, 60, 90, 120, 150, 180, 210, 240, Infinity];
const counts = new Array(buckets.length - 1).fill(0);
for (const r of results) for (const t of r.stats.killTimes) {
  for (let i = 0; i < buckets.length - 1; i++) if (t >= buckets[i] && t < buckets[i + 1]) { counts[i]++; break; }
}
const first30 = counts[0] / totalKills;
const first60 = (counts[0] + counts[1]) / totalKills;
check('kills spread across match', first60 <= 0.35,
  `${(first30 * 100).toFixed(0)}% of kills in first 30s, ${(first60 * 100).toFixed(0)}% in first 60s\n      ` +
  counts.map((c, i) => `${buckets[i]}-${buckets[i + 1] === Infinity ? '' : buckets[i + 1]}s: ${(c / totalKills * 100).toFixed(0)}%`).join('  '));

// --- stuck bots
const stuck = results.flatMap(r => r.stuck);
check('no stuck bots', stuck.length === 0,
  stuck.length ? stuck.slice(0, 8).map(x => JSON.stringify(x)).join('\n      ') : `0 stuck (bots self-recovered from ${results.reduce((a, r) => a + r.unstuckCount, 0)} brief blocks)`);

// --- determinism
const again = runMatch(1);
check('deterministic (same seed => same result)', again.hash === results[0].hash && again.time === results[0].time,
  `seed 1: ${results[0].hash} vs ${again.hash}`);

// --- report
console.log(`Driftfall bot-only test: ${SEEDS} matches x 32 bots in ${wall.toFixed(1)}s\n`);
for (const c of checks) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}\n      ${c.detail}`);
const failed = checks.filter(c => !c.ok).length;
console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
