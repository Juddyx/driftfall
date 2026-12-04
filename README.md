# Driftfall

A casual top-down battle royale for the browser. 32 players parachute onto a
procedurally generated island, grab weapons, and fight while **the Squall** (the
shrinking zone) closes in. Last one standing wins. A match lasts about 3 minutes.

Original game: own name, characters (round blobs), maps, art (flat canvas
shapes, no image/audio files; sounds are synthesized with WebAudio).

## Run

No install step and no dependencies.

- **Play the single file:** `npm run build`, then open `dist/index.html` in a browser.
  It also works when served from any static host, including on phones.
- **During development:** open `index.html` directly, which loads `sim.js` and `client.js`.

Controls:

| | Desktop | Phone / tablet |
|---|---|---|
| Move | WASD / arrows | left thumb (stick appears where you touch) |
| Aim + shoot | mouse + click/hold (or Space) | right thumb: drag to aim, push past halfway to fire (light aim assist) |
| Switch weapon | 1 / 2, Q, mouse wheel, right-click | tap a weapon card |
| Reload | R (automatic when empty) | tap the active weapon card |
| Swap with weapon on ground | E | tap the yellow "swap" button |

## Test

```bash
node test.js        # 40 bot-only matches (32 bots each), ~15 s
```

```bash
node test.js 100    # more seeds
```

It checks and exits non-zero on failure:

- average match length is 150–200 s
- every match finishes
- winners vary (many different winning slots, no slot dominates)
- all 6 weapons get kills
- kills are spread out (≤ 35% in the first 60 s)
- **no stuck bots**: a bot pushing into a wall for 4 s, or a bot not fighting/camping yet staying in a 60-unit area for 20 s
- determinism: the same seed gives the same final state

## Layout

| File | What |
|---|---|
| `sim.js` | The whole game simulation. No DOM, no `Math.random`, no timers. Seeded RNG in the state, fixed 60 Hz `step(state, inputs)`. UMD: `require('./sim.js')` in Node, `window.Sim` in the browser. This is the file the Phase 1 server will run. |
| `client.js` | Rendering (canvas), input (keyboard/mouse/touch), HUD, screens, sound. It only reads state and passes inputs to `Sim.step`. |
| `index.html` | Page shell and CSS. |
| `build.js` | Inlines `sim.js` + `client.js` into `dist/index.html`. |
| `test.js` | Bot-only balance and health test. |

Input format (one per human per tick): `{ mx, my, aim, fire, slot, interact, reload }`.
`interact` and `reload` are counters (the sim acts when they change), so repeating
the same input object is harmless. That matters once inputs arrive over a network.

## Tuning decisions

Starting point: 32 bots, matches averaged **~95 s**, with **75% of kills in the first
30 s**. Bots landed on top of each other and fought immediately, and every hit started
a fight to the death.

What changed, in order of impact (numbers are from `node test.js 60`):

1. **Spread-out landings.** Bots try a few landing spots and keep the one furthest
   from players who already landed. Towns are still popular.
2. **Peaceful looting phase.** Each bot gets a personal "loot until" time, random
   between 70 and 240 s (`TUNING.lootMin/lootMax`). Until then it doesn't start fights:
   - only about 1 in 8 "hot-headed" bots fight, and only at point-blank range
   - it steers around visible rivals and avoids loot right next to them
   - if shot while weak, it runs instead of trading shots.

   This alone moved first-60 s kills from 94% to about 15%.
3. **Gradual aggression.** After its loot time, a bot's engage range ramps from 90 to
   up to 620 units over 120 s (`engageBase`, `engageFull`, `lateRamp`).
4. **Camping.** Bots with nothing to do often sit in a bush or building for 6–18 s,
   as players do. This lowers mid-game encounter rates.
5. **The zone runs the late game.** From zone phase 3 on, the peaceful phase ends
   for everyone and aggression jumps. Zone waits are 52/36/30/22/16 s with
   24/20/18/16/20 s shrinks, and the final circle closes to nothing at about 4:14.
   The zone, not a clock, forces the finale.
6. **Balance.** Bot aim error was raised (bots should be beatable), and shotgun damage
   was cut from 11 to 9 per pellet (it had 47% of kills).

Results across 60 seeds:

- average match length **≈ 171 s** (p10 154 s, p90 189 s)
- **13% of kills in the first 60 s**, peak at 90–150 s
- 29 different winning slots
- every weapon gets kills (shotgun 33%, SMG 27%, rifle 25%, rocket 8%, sniper 5%, pistol 2%)
- 0 stuck bots

Bug fixes the stuck-bot check caught along the way:
- a bot chasing a pickup it couldn't reach (now blacklisted after 2.5 s without progress)
- zone/loot flip-flopping at the circle edge (hysteresis added)
- two bots stalling against each other's avoidance (avoidance now only bends the path)
- dithering between two pickups (3 s commitment)
- ping-ponging between an empty gun and a pistol (empty guns are no longer dropped or valued)
- two peaceful bots standing together forever in the final circle

Knobs live in `Sim.TUNING` (bot behaviour) and `Sim.ZONE` (zone schedule).

## Playtest (Phase 0 "done" check)

Goal: **5 people each play 10 matches without being told how, and most want another game.**

How to run it:
1. Run `npm run build` and send `dist/index.html` (or a hosted link) to five people.
   At least two should use phones.
2. Say only "it's a battle royale, try it". No instructions.
3. Ask each person to note, per session:
   - Did you understand how to move/shoot within the first match? (y/n)
   - Placements across 10 matches (shown on the death/win screen; the landing screen keeps totals)
   - Anything confusing, frustrating, or unfair?
   - Did you want to play another game at the end? (y/n, 1–5)
4. Pass: ≥ 4/5 understood controls in match 1, and ≥ 3/5 want another game.

Things to watch for: time until first weapon pickup, whether players find the
swap button, whether deaths feel fair, and whether the Squall arrow is noticed.

Results so far: _not yet playtested with people_. Automated checks only: bot test
above, plus a headless browser smoke test of the picker, play, death, skip-ahead and
play-again flows on desktop and phone viewports.

## Roadmap

- **Phase 0 (current):** offline prototype, you vs 31 bots.
- **Phase 1 (after playtest):** Node WebSocket server running `sim.js` authoritatively.
  Clients send inputs and receive snapshots, with client-side prediction and
  interpolation. A lobby fills empty slots with bots after ~15 s. Load test with 32
  simulated clients.
