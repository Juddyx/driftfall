# Driftfall

A casual top-down battle royale for the browser. 32 players parachute onto a
procedurally generated island, grab weapons, and fight while **the Squall** (the
shrinking zone) closes in. Last one standing wins. A match lasts about 3 minutes.

Original game: own name, characters (round blobs), maps, art (flat canvas
shapes, no image/audio files; sounds are synthesized with WebAudio).

## Run

**Offline (you vs 31 bots)** needs no install:

- **Play the single file:** `npm run build`, then open `dist/index.html` in a browser.
  It also works when served from any static host, including on phones.
- **During development:** open `index.html` directly, which loads `sim.js`, `netcode.js` and `client.js`.

**Online** needs Node 18+ and one dependency (`ws`):

```bash
npm install
```

```bash
npm start            # builds, then serves the game + WebSocket server on http://localhost:8080
```

Open `http://<your-ip>:8080/` on each device. When the page comes from the server,
the menu shows a name field and a **Play online** button; "Practice vs bots" still
works offline. The lobby starts 15 s after the first player joins (or as soon as
32 are in), and bots fill the empty slots. Server options:
`node server/server.js --port 8080 --lobby-wait 15 --replays replays/`.
`GET /stats` returns tick timing, bandwidth and connection counts.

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

Online test:

```bash
npm run loadtest:quick   # 8 clients, 1 match at 2x speed, ~2 min
```

```bash
npm run loadtest         # 32 clients, 20 consecutive matches, real time, 100-150 ms ping (~90 min)
```

```bash
node server/replay.js replays/match-1.json   # re-simulate a recorded match
```

## Layout

| File | What |
|---|---|
| `sim.js` | The whole game simulation. No DOM, no `Math.random`, no timers. Seeded RNG in the state, fixed 60 Hz `step(state, inputs)`. UMD: `require('./sim.js')` in Node, `window.Sim` in the browser. The server runs this same file. |
| `netcode.js` | Shared network protocol: snapshot encoding (server), prediction, reconciliation and interpolation (client). UMD like `sim.js`. |
| `client.js` | Rendering (canvas), input (keyboard/mouse/touch), HUD, screens, sound, online mode. It only reads state and passes inputs on. |
| `index.html` | Page shell and CSS. |
| `build.js` | Inlines `sim.js` + `netcode.js` + `client.js` into `dist/index.html`. |
| `test.js` | Bot-only balance and health test. |
| `server/server.js` | Authoritative game server (HTTP + WebSocket on one port). |
| `server/loadtest.js` | Simulated players over real WebSockets with artificial latency. |
| `server/replay.js` | Re-simulates a recorded match from its inputs and checks the final state hash. |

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

## Netcode decisions (Phase 1)

- **Authoritative server, inputs only.** Clients send one input per local 60 Hz tick
  `{q: seq, mx, my, a, f, sl, it, rl}`. The server validates and clamps it, and nothing
  else from the client affects the game.
- **One input per server tick per player.** If a client's input is late, the player
  stands still for that tick but keeps aiming and firing. If more than 6 inputs are queued
  (a lag burst), the oldest are dropped, so latency stays bounded. Out-of-order or
  duplicate inputs are ignored.
- **Snapshots at 20 Hz, per client.** Each snapshot includes:
  - only what's within 1400 units of the player (or of the player being spectated)
  - pickups as add/remove deltas
  - your own player at full precision
  - events that are global (kills, zone, drops) or nearby.

  Players hidden in bushes aren't sent at all unless the viewer is close, so a modified
  client can't see them.
- **Prediction.** Your own movement runs locally through `Sim.moveStep`, the same function
  the server uses. Inputs are quantised before both predicting and sending, so both ends
  compute identical numbers. Each snapshot carries the last acknowledged input; the client
  resets to the server position and replays unacknowledged inputs. Remaining corrections
  are blended out over about 100 ms, and anything above 120 units snaps.
- **Interpolation.** Everyone else is drawn 6 ticks (100 ms) in the past, between two
  snapshots. The server clock estimate follows the earliest-arriving snapshot. Bullets move
  in straight lines from the last snapshot. Events are released when render time reaches
  them, except events about you, which show at once.
- **Instant feel.** Your own gunshot sound and muzzle flash play locally when you fire.
  Bullets and damage stay server-side.
- **Disconnects.** A player who leaves or drops mid-match is taken over by a bot, using the
  match RNG so the outcome stays deterministic.
- **Replays prove there is no desync.** The server records the inputs it actually used
  (only when they change) plus bot takeovers, with the final state hash. Re-simulating
  offline must reproduce the hash exactly; the load test checks this for every match.
- **Bandwidth.** About 11–12 KB/s per client downstream as JSON (about 370 KB/s for a
  full 32-player match). A binary encoding and delta-compressed players would cut this a
  lot, and are worth doing before paying for hosting.

## Load test result

Full run: 32 clients, 20 back-to-back matches in real time, simulated 100–150 ms ping,
67 minutes in total.

| Check | Result |
|---|---|
| All 20 matches finished | PASS (150–226 s each) |
| No server crash or error | PASS (memory steady at about 165 MB) |
| Every client agreed on the winner | PASS |
| Replays reproduce the server state exactly (no desync) | PASS, all 20 |
| Server keeps up | PASS (0.29 ms average tick; worst single tick 141 ms) |
| Own-movement prediction: < 2% of acks off by > 1 unit, in every match | **FAIL in 1 of 20** (match 3: 2.32%; the other 19 were 0.35–1.83%) |

The prediction misses are small (0.01–0.08 units on average, about 20 units at worst)
and are smoothed out on screen. They come from things the client can't know in advance:
being shoved by another player, and picking up a weapon that changes your move speed.
The simulated players crowd together more than people do, so a real game should see fewer.
The largest gap between snapshots was 205 ms, and 291 of 7.4 million inputs arrived too
bunched up and were dropped.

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

- **Phase 0 (done, awaiting playtest):** offline prototype, you vs 31 bots.
- **Phase 1 (in progress):** online play. Done: authoritative server, prediction and
  interpolation, lobby with bot fill, load test. Not done: hosting on a public server
  (costs money, not set up) and a playtest over real mobile networks.
