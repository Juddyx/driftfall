#!/usr/bin/env node
/*
 * Re-simulate a recorded match from its inputs and compare the final state
 * hash with what the server had. Proves the authoritative state is fully
 * determined by (seed, map, humans, inputs): no hidden nondeterminism.
 *
 *   node server/replay.js replays/match-1.json [...]
 */
'use strict';
const Sim = require('../sim.js');

function replay(r) {
  const s = Sim.createMatch({ seed: r.seed, mapSeed: r.mapSeed, humans: r.humans });
  const cur = {};
  let li = 0, ti = 0;
  while (s.tick < r.finalTick) {
    const next = s.tick + 1;
    while (ti < r.takeovers.length && r.takeovers[ti][0] <= next) Sim.takeOverWithBot(s, r.takeovers[ti++][1]);
    while (li < r.log.length && r.log[li][0] <= next) {
      const e = r.log[li++];
      cur[e[1]] = e[2] === null ? undefined
        : { mx: e[2], my: e[3], aim: e[4], fire: e[5] === 1, slot: e[6], interact: e[7], reload: e[8] };
    }
    const inputs = {};
    for (const id in cur) if (cur[id]) inputs[id] = cur[id];
    Sim.step(s, inputs);
  }
  const hash = Sim.hashState(s);
  return { ok: hash === r.finalHash, hash, expected: r.finalHash, ticks: s.tick };
}

module.exports = { replay };

if (require.main === module) {
  let bad = 0;
  for (const f of process.argv.slice(2)) {
    const r = replay(JSON.parse(require('fs').readFileSync(f, 'utf8')));
    console.log(`${r.ok ? 'OK  ' : 'FAIL'} ${f}  ticks ${r.ticks}  ${r.hash} vs ${r.expected}`);
    if (!r.ok) bad++;
  }
  process.exit(bad ? 1 : 0);
}
