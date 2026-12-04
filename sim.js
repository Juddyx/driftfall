/*
 * Driftfall — game simulation.
 *
 * Pure logic: no DOM, no timers, no Math.random. The same file runs in the
 * browser (window.Sim) and in Node (require('./sim.js')).
 * Deterministic: all randomness comes from a seeded RNG stored in the state,
 * and the simulation is advanced with step() at a fixed 60 Hz.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Sim = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // ---------------------------------------------------------------- constants
  const TICK_RATE = 60;
  const DT = 1 / TICK_RATE;
  const MAP_SIZE = 3000;
  const CELL = 25;                       // pathfinding grid cell
  const GRID_N = MAP_SIZE / CELL;        // 120
  const SH_CELL = 150;                   // obstacle spatial hash cell
  const SH_N = MAP_SIZE / SH_CELL;       // 20
  const PLAYER_R = 18;
  const SPEED = 235;                     // units / second
  const MAX_HP = 100;
  const MAX_SHIELD = 100;
  const DROP_TIME = 2.0;                 // parachute descent, seconds
  const PICKUP_R = 22;
  const MAX_PLAYERS = 32;
  const BUSH_REVEAL_DIST = 150;

  // tier = how much bots like it. range = max bullet travel.
  const WEAPONS = {
    fists:   { name: 'Fists',   melee: true, dmg: 15, rate: 0.45, range: 52, tier: 0, color: '#e8c39e' },
    pistol:  { name: 'Pistol',  dmg: 17, pellets: 1, rate: 0.30, mag: 10, reload: 1.1, speed: 1150, range: 560,  spread: 0.035, moveMul: 1.0,  tier: 1, len: 14, color: '#c9ccd1' },
    smg:     { name: 'SMG',     dmg: 10, pellets: 1, rate: 0.085, mag: 28, reload: 1.6, speed: 1150, range: 470, spread: 0.10,  moveMul: 1.0,  tier: 3, len: 20, color: '#7fd1ff' },
    shotgun: { name: 'Shotgun', dmg: 9, pellets: 7, rate: 0.85, mag: 5,  reload: 2.0, speed: 1000, range: 300,  spread: 0.26,  moveMul: 0.96, tier: 3, len: 24, color: '#ff9f43' },
    rifle:   { name: 'Rifle',   dmg: 15, pellets: 1, rate: 0.14, mag: 24, reload: 1.8, speed: 1450, range: 740,  spread: 0.045, moveMul: 0.96, tier: 4, len: 28, color: '#7bed9f' },
    sniper:  { name: 'Sniper',  dmg: 78, pellets: 1, rate: 1.35, mag: 4,  reload: 2.3, speed: 2500, range: 1300, spread: 0.004, moveMul: 0.9,  tier: 3, len: 36, color: '#a29bfe' },
    rocket:  { name: 'Rockets', dmg: 75, pellets: 1, rate: 1.6, mag: 2,  reload: 2.6, speed: 620,  range: 900,  spread: 0.02,  moveMul: 0.88, tier: 3, len: 30, color: '#ff6b81', splash: 125 },
  };
  const GUN_TYPES = ['pistol', 'smg', 'shotgun', 'rifle', 'sniper', 'rocket'];
  const GUN_WEIGHTS = [26, 20, 18, 15, 8, 6];

  // The Squall (shrinking zone): 5 phases of wait -> shrink.
  const ZONE = [
    { wait: 52, shrink: 24, r: 1200, dps: 2 },
    { wait: 36, shrink: 20, r: 720,  dps: 4 },
    { wait: 30, shrink: 18, r: 400,  dps: 7 },
    { wait: 22, shrink: 16, r: 190,  dps: 12 },
    { wait: 16, shrink: 20, r: 0,    dps: 20 },
  ];
  const ZONE_START_R = 2200;
  const SUPPLY_DROP_TIMES = [55, 110, 160];

  // Bot tuning knobs (see README "Tuning decisions"). Exported so test.js can sweep them.
  const TUNING = {
    lootMin: 70, lootMax: 240,     // each bot loots peacefully until a random time in this range
    lateRamp: 120,                 // seconds after that for its engage range to reach full
    engageBase: 90,                // engage range right after looting ends
    engageFull: 620,               // engage range once fully warmed up (x0.6-1.0 by aggression)
    engageCap: [240, 330, 460, 640, 900, 1200], // max engage distance per zone phase
    aimError: 1.0,                 // multiplier on bot aim error
    campChance: 0.75,              // chance to camp in cover after reaching a roam goal
  };
  const SUPPLY_FALL_TIME = 10;

  const TOWN_NAMES = ['Rustbucket', 'Pinecone Hollow', 'Saltmarsh', 'Old Quarry', 'Sunny Docks',
    'Mossy Mill', 'Tinker Yard', 'Breezeway', 'Clover Farm', 'Gullcliff', 'Puddleton', 'Lantern Row'];
  const NAME_A = ['Sneaky', 'Turbo', 'Fuzzy', 'Grumpy', 'Lucky', 'Wobbly', 'Mighty', 'Sleepy', 'Crispy', 'Bouncy',
    'Salty', 'Zippy', 'Cosmic', 'Soggy', 'Dizzy', 'Spicy', 'Rusty', 'Jolly', 'Tiny', 'Brave'];
  const NAME_B = ['Mango', 'Waffle', 'Badger', 'Pickle', 'Noodle', 'Otter', 'Pebble', 'Muffin', 'Goose', 'Taco',
    'Biscuit', 'Walrus', 'Turnip', 'Beetle', 'Pancake', 'Gecko', 'Nugget', 'Puffin', 'Yeti', 'Sprout'];
  const COLORS = ['#ff6b6b', '#4ecdc4', '#a29bfe', '#ffa94d', '#74c0fc', '#f783ac', '#69db7c', '#e599f7',
    '#ced4da', '#63e6be', '#ff8787', '#91a7ff', '#c0eb75', '#b197fc', '#66d9e8', '#da77f2'];  // no yellow: that's you

  // ---------------------------------------------------------------------- rng
  // mulberry32; the state lives in obj.rng (an int32) so it serializes.
  function rnd(o) {
    let t = (o.rng = (o.rng + 0x6D2B79F5) | 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  const rr = (o, a, b) => a + (b - a) * rnd(o);
  const ri = (o, a, b) => a + Math.floor((b - a + 1) * rnd(o));
  function pickWeighted(o, items, weights) {
    let total = 0;
    for (const w of weights) total += w;
    let x = rnd(o) * total;
    for (let i = 0; i < items.length; i++) { x -= weights[i]; if (x < 0) return items[i]; }
    return items[items.length - 1];
  }

  // ----------------------------------------------------------------- geometry
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const dist2 = (ax, ay, bx, by) => (ax - bx) * (ax - bx) + (ay - by) * (ay - by);
  const dist = (ax, ay, bx, by) => Math.sqrt(dist2(ax, ay, bx, by));
  function angDiff(a, b) {
    let d = b - a;
    while (d > Math.PI) d -= 2 * Math.PI;
    while (d < -Math.PI) d += 2 * Math.PI;
    return d;
  }

  // Earliest t in [0,1] where segment p0->p0+d enters circle; 2 if none.
  function segCircle(x0, y0, dx, dy, cx, cy, r) {
    const fx = x0 - cx, fy = y0 - cy;
    const c = fx * fx + fy * fy - r * r;
    if (c <= 0) return 0;
    const a = dx * dx + dy * dy;
    if (a === 0) return 2;
    const b = 2 * (fx * dx + fy * dy);
    const disc = b * b - 4 * a * c;
    if (disc < 0) return 2;
    const t = (-b - Math.sqrt(disc)) / (2 * a);
    return t >= 0 && t <= 1 ? t : 2;
  }
  // Earliest t in [0,1] where segment enters the axis-aligned rect; 2 if none.
  function segRect(x0, y0, dx, dy, rx, ry, rw, rh) {
    let tmin = 0, tmax = 1;
    if (dx === 0) { if (x0 < rx || x0 > rx + rw) return 2; }
    else {
      let t1 = (rx - x0) / dx, t2 = (rx + rw - x0) / dx;
      if (t1 > t2) { const k = t1; t1 = t2; t2 = k; }
      if (t1 > tmin) tmin = t1;
      if (t2 < tmax) tmax = t2;
      if (tmin > tmax) return 2;
    }
    if (dy === 0) { if (y0 < ry || y0 > ry + rh) return 2; }
    else {
      let t1 = (ry - y0) / dy, t2 = (ry + rh - y0) / dy;
      if (t1 > t2) { const k = t1; t1 = t2; t2 = k; }
      if (t1 > tmin) tmin = t1;
      if (t2 < tmax) tmax = t2;
      if (tmin > tmax) return 2;
    }
    return tmin;
  }

  // ---------------------------------------------------------------- map build
  const mapCache = new Map();
  function getMap(seed) {
    seed = seed >>> 0;
    let m = mapCache.get(seed);
    if (!m) {
      m = generateMap(seed);
      if (mapCache.size > 8) mapCache.delete(mapCache.keys().next().value);
      mapCache.set(seed, m);
    }
    return m;
  }

  function generateMap(seed) {
    const R = { rng: (seed ^ 0x9e3779b9) | 0 };
    const S = MAP_SIZE;
    const obstacles = [];   // {t:'c',x,y,r,kind} | {t:'r',x,y,w,h,kind}
    const bushes = [];      // {x,y,r}
    const floors = [];      // building floors {x,y,w,h}
    const towns = [];
    const decor = [];       // ground patches {x,y,r,c}
    const lootSpots = [];   // {x,y,town}

    const bound = (o) => o.t === 'c' ? { x: o.x, y: o.y, r: o.r }
      : { x: o.x + o.w / 2, y: o.y + o.h / 2, r: Math.hypot(o.w, o.h) / 2 };
    function clearOfObstacles(x, y, r, pad) {
      for (const o of obstacles) {
        if (o.t === 'c') { if (dist(x, y, o.x, o.y) < r + o.r + pad) return false; }
        else {
          const nx = clamp(x, o.x, o.x + o.w), ny = clamp(y, o.y, o.y + o.h);
          if (dist(x, y, nx, ny) < r + pad) return false;
        }
      }
      return true;
    }
    function clearOfFloors(x, y, r, pad) {
      for (const f of floors) {
        const nx = clamp(x, f.x, f.x + f.w), ny = clamp(y, f.y, f.y + f.h);
        if (dist(x, y, nx, ny) < r + pad) return false;
      }
      return true;
    }
    function inTown(x, y, extra) {
      for (const t of towns) if (dist(x, y, t.x, t.y) < t.r + extra) return true;
      return false;
    }

    // Towns
    const names = TOWN_NAMES.slice();
    for (let i = names.length - 1; i > 0; i--) { const j = ri(R, 0, i); const k = names[i]; names[i] = names[j]; names[j] = k; }
    for (let tries = 0; tries < 400 && towns.length < 9; tries++) {
      const x = rr(R, 380, S - 380), y = rr(R, 380, S - 380);
      if (towns.some(t => dist(x, y, t.x, t.y) < 640)) continue;
      towns.push({ x, y, r: rr(R, 250, 310), name: names[towns.length] });
    }
    const T = 16, DOOR = 92;
    function addWallH(x, y, w, doorAt) { // horizontal wall with optional door offset
      if (doorAt < 0) { obstacles.push({ t: 'r', x, y, w, h: T, kind: 'wall' }); return; }
      if (doorAt > 0) obstacles.push({ t: 'r', x, y, w: doorAt, h: T, kind: 'wall' });
      const rest = w - doorAt - DOOR;
      if (rest > 0) obstacles.push({ t: 'r', x: x + doorAt + DOOR, y, w: rest, h: T, kind: 'wall' });
    }
    function addWallV(x, y, h, doorAt) {
      if (doorAt < 0) { obstacles.push({ t: 'r', x, y, w: T, h, kind: 'wall' }); return; }
      if (doorAt > 0) obstacles.push({ t: 'r', x, y, w: T, h: doorAt, kind: 'wall' });
      const rest = h - doorAt - DOOR;
      if (rest > 0) obstacles.push({ t: 'r', x, y: y + doorAt + DOOR, w: T, h: rest, kind: 'wall' });
    }
    for (const town of towns) {
      decor.push({ x: town.x, y: town.y, r: town.r + 40, c: 'town' });
      const nb = ri(R, 2, 4);
      let built = 0;
      for (let tries = 0; tries < 60 && built < nb; tries++) {
        const w = Math.round(rr(R, 170, 250)), h = Math.round(rr(R, 150, 220));
        const x = Math.round(town.x + rr(R, -town.r, town.r) - w / 2);
        const y = Math.round(town.y + rr(R, -town.r, town.r) - h / 2);
        if (x < 60 || y < 60 || x + w > S - 60 || y + h > S - 60) continue;
        let ok = true;
        for (const f of floors) {
          if (x < f.x + f.w + 80 && x + w + 80 > f.x && y < f.y + f.h + 80 && y + h + 80 > f.y) { ok = false; break; }
        }
        if (!ok) continue;
        floors.push({ x, y, w, h });
        built++;
        // pick 1-2 sides for doors: 0 top 1 bottom 2 left 3 right
        const doors = [-1, -1, -1, -1];
        const nd = ri(R, 1, 2);
        for (let d = 0; d < nd; d++) {
          const side = ri(R, 0, 3);
          const len = side < 2 ? w : h;
          doors[side] = Math.round(rr(R, 30, len - 30 - DOOR));
        }
        addWallH(x, y, w, doors[0]);
        addWallH(x, y + h - T, w, doors[1]);
        addWallV(x, y + T, h - 2 * T, doors[2] >= 0 ? Math.max(0, doors[2] - T) : -1);
        addWallV(x + w - T, y + T, h - 2 * T, doors[3] >= 0 ? Math.max(0, doors[3] - T) : -1);
        // loot inside
        const nl = ri(R, 2, 3);
        for (let l = 0; l < nl; l++) {
          lootSpots.push({ x: x + rr(R, 45, w - 45), y: y + rr(R, 45, h - 45), town: true });
        }
      }
      // crates around town
      const nc = ri(R, 5, 9);
      for (let tries = 0, made = 0; tries < 80 && made < nc; tries++) {
        const a = rr(R, 0, Math.PI * 2), d = rr(R, 40, town.r + 30);
        const cx = town.x + Math.cos(a) * d, cy = town.y + Math.sin(a) * d;
        const sz = 44;
        if (cx < 80 || cy < 80 || cx > S - 80 || cy > S - 80) continue;
        if (!clearOfFloors(cx, cy, sz * 0.75, 60) || !clearOfObstacles(cx, cy, sz * 0.75, 48)) continue;
        obstacles.push({ t: 'r', x: Math.round(cx - sz / 2), y: Math.round(cy - sz / 2), w: sz, h: sz, kind: 'crate' });
        made++;
      }
      for (let l = 0; l < 5; l++) {
        const a = rr(R, 0, Math.PI * 2), d = rr(R, 60, town.r);
        lootSpots.push({ x: town.x + Math.cos(a) * d, y: town.y + Math.sin(a) * d, town: true });
      }
    }

    // Wilderness
    function scatter(count, rMin, rMax, kind, pad) {
      for (let tries = 0, made = 0; tries < count * 12 && made < count; tries++) {
        const r = rr(R, rMin, rMax);
        const x = rr(R, 70, S - 70), y = rr(R, 70, S - 70);
        if (inTown(x, y, kind === 'tree' ? -120 : 0) && kind !== 'tree') continue;
        if (!clearOfFloors(x, y, r, 60) || !clearOfObstacles(x, y, r, pad)) continue;
        obstacles.push({ t: 'c', x, y, r, kind });
        made++;
      }
    }
    scatter(115, 24, 38, 'tree', 46);
    scatter(55, 22, 48, 'rock', 46);
    for (let tries = 0, made = 0; tries < 400 && made < 22; tries++) {
      const x = rr(R, 100, S - 100), y = rr(R, 100, S - 100), sz = 44;
      if (inTown(x, y, 40) || !clearOfObstacles(x, y, sz * 0.75, 48)) continue;
      obstacles.push({ t: 'r', x: Math.round(x - sz / 2), y: Math.round(y - sz / 2), w: sz, h: sz, kind: 'crate' });
      lootSpots.push({ x: x + (rnd(R) < 0.5 ? -50 : 50), y, town: false });
      made++;
    }
    for (let tries = 0, made = 0; tries < 600 && made < 75; tries++) {
      const r = rr(R, 34, 52), x = rr(R, 60, S - 60), y = rr(R, 60, S - 60);
      if (!clearOfFloors(x, y, r, 10) || !clearOfObstacles(x, y, r, 6)) continue;
      if (bushes.some(b => dist(x, y, b.x, b.y) < b.r + r)) continue;
      bushes.push({ x, y, r });
      made++;
    }
    for (let i = 0; i < 55; i++) {
      decor.push({ x: rr(R, 0, S), y: rr(R, 0, S), r: rr(R, 80, 260), c: rnd(R) < 0.5 ? 'dark' : 'light' });
    }
    for (let i = 0; i < 70; i++) lootSpots.push({ x: rr(R, 80, S - 80), y: rr(R, 80, S - 80), town: false });

    // Spatial hash of obstacles
    const sh = [];
    for (let i = 0; i < SH_N * SH_N; i++) sh.push([]);
    obstacles.forEach((o, i) => {
      const b = o.t === 'c' ? { x0: o.x - o.r, y0: o.y - o.r, x1: o.x + o.r, y1: o.y + o.r }
        : { x0: o.x, y0: o.y, x1: o.x + o.w, y1: o.y + o.h };
      const cx0 = clamp(Math.floor(b.x0 / SH_CELL), 0, SH_N - 1), cx1 = clamp(Math.floor(b.x1 / SH_CELL), 0, SH_N - 1);
      const cy0 = clamp(Math.floor(b.y0 / SH_CELL), 0, SH_N - 1), cy1 = clamp(Math.floor(b.y1 / SH_CELL), 0, SH_N - 1);
      for (let cy = cy0; cy <= cy1; cy++) for (let cx = cx0; cx <= cx1; cx++) sh[cy * SH_N + cx].push(i);
    });

    const map = {
      seed, size: S, obstacles, bushes, floors, towns, decor, lootSpots, sh,
      seen: new Uint32Array(obstacles.length), stamp: 0,
      walk: new Uint8Array(GRID_N * GRID_N),
    };

    // Walkable grid: cell centre at least PLAYER_R+2 from every obstacle.
    for (let gy = 0; gy < GRID_N; gy++) {
      for (let gx = 0; gx < GRID_N; gx++) {
        const x = (gx + 0.5) * CELL, y = (gy + 0.5) * CELL;
        if (x < PLAYER_R + 4 || y < PLAYER_R + 4 || x > S - PLAYER_R - 4 || y > S - PLAYER_R - 4) continue;
        map.walk[gy * GRID_N + gx] = overlapsObstacle(map, x, y, PLAYER_R + 2) ? 0 : 1;
      }
    }
    // Keep only the component reachable from the map centre.
    const start = nearestWalkableCell(map, S / 2, S / 2);
    const reach = new Uint8Array(GRID_N * GRID_N);
    const queue = new Int32Array(GRID_N * GRID_N);
    let qh = 0, qt = 0;
    reach[start] = 1; queue[qt++] = start;
    while (qh < qt) {
      const c = queue[qh++], cx = c % GRID_N, cy = (c / GRID_N) | 0;
      for (let k = 0; k < 4; k++) {
        const nx = cx + (k === 0 ? 1 : k === 1 ? -1 : 0), ny = cy + (k === 2 ? 1 : k === 3 ? -1 : 0);
        if (nx < 0 || ny < 0 || nx >= GRID_N || ny >= GRID_N) continue;
        const n = ny * GRID_N + nx;
        if (!reach[n] && map.walk[n]) { reach[n] = 1; queue[qt++] = n; }
      }
    }
    map.walk = reach;
    // Snap loot spots to walkable cells.
    map.lootSpots = lootSpots.map(l => {
      const c = nearestWalkableCell(map, l.x, l.y);
      const cx = (c % GRID_N + 0.5) * CELL, cy = (((c / GRID_N) | 0) + 0.5) * CELL;
      return dist(cx, cy, l.x, l.y) < 40 ? { x: l.x, y: l.y, town: l.town } : { x: cx, y: cy, town: l.town };
    }).filter(l => !overlapsObstacle(map, l.x, l.y, 14));
    return map;
  }

  function overlapsObstacle(map, x, y, r) {
    const cx0 = clamp(Math.floor((x - r) / SH_CELL), 0, SH_N - 1), cx1 = clamp(Math.floor((x + r) / SH_CELL), 0, SH_N - 1);
    const cy0 = clamp(Math.floor((y - r) / SH_CELL), 0, SH_N - 1), cy1 = clamp(Math.floor((y + r) / SH_CELL), 0, SH_N - 1);
    for (let cy = cy0; cy <= cy1; cy++) for (let cx = cx0; cx <= cx1; cx++) {
      for (const i of map.sh[cy * SH_N + cx]) {
        const o = map.obstacles[i];
        if (o.t === 'c') { if (dist2(x, y, o.x, o.y) < (r + o.r) * (r + o.r)) return true; }
        else {
          const nx = clamp(x, o.x, o.x + o.w), ny = clamp(y, o.y, o.y + o.h);
          if (dist2(x, y, nx, ny) < r * r) return true;
        }
      }
    }
    return false;
  }

  const cellOf = (x, y) => clamp(Math.floor(y / CELL), 0, GRID_N - 1) * GRID_N + clamp(Math.floor(x / CELL), 0, GRID_N - 1);
  const cellX = (c) => (c % GRID_N + 0.5) * CELL;
  const cellY = (c) => (((c / GRID_N) | 0) + 0.5) * CELL;

  function nearestWalkableCell(map, x, y) {
    const gx = clamp(Math.floor(x / CELL), 0, GRID_N - 1), gy = clamp(Math.floor(y / CELL), 0, GRID_N - 1);
    if (map.walk[gy * GRID_N + gx]) return gy * GRID_N + gx;
    for (let rad = 1; rad < GRID_N; rad++) {
      let best = -1, bd = Infinity;
      for (let dy = -rad; dy <= rad; dy++) for (let dx = -rad; dx <= rad; dx++) {
        if (Math.abs(dx) !== rad && Math.abs(dy) !== rad) continue;
        const nx = gx + dx, ny = gy + dy;
        if (nx < 0 || ny < 0 || nx >= GRID_N || ny >= GRID_N) continue;
        const c = ny * GRID_N + nx;
        if (map.walk[c]) { const d = dx * dx + dy * dy; if (d < bd) { bd = d; best = c; } }
      }
      if (best >= 0) return best;
    }
    return 0;
  }
  function nearestWalkable(map, x, y) {
    const c = nearestWalkableCell(map, x, y);
    if (c === cellOf(x, y) && !overlapsObstacle(map, x, y, PLAYER_R)) return { x, y };
    return { x: cellX(c), y: cellY(c) };
  }
  const isWalkable = (map, x, y) => x >= 0 && y >= 0 && x < MAP_SIZE && y < MAP_SIZE && map.walk[cellOf(x, y)] === 1;

  // Earliest hit of segment against obstacles (DDA over the spatial hash). 1 = clear.
  function segObstacles(map, x0, y0, x1, y1) {
    const dx = x1 - x0, dy = y1 - y0;
    let best = 1;
    let cx = Math.floor(x0 / SH_CELL), cy = Math.floor(y0 / SH_CELL);
    const ex = Math.floor(x1 / SH_CELL), ey = Math.floor(y1 / SH_CELL);
    const stepX = dx > 0 ? 1 : -1, stepY = dy > 0 ? 1 : -1;
    const tdx = dx !== 0 ? Math.abs(SH_CELL / dx) : Infinity;
    const tdy = dy !== 0 ? Math.abs(SH_CELL / dy) : Infinity;
    let tmx = dx !== 0 ? (dx > 0 ? (cx + 1) * SH_CELL - x0 : x0 - cx * SH_CELL) / Math.abs(dx) : Infinity;
    let tmy = dy !== 0 ? (dy > 0 ? (cy + 1) * SH_CELL - y0 : y0 - cy * SH_CELL) / Math.abs(dy) : Infinity;
    const st = ++map.stamp;
    for (let n = 0; n < 64; n++) {
      if (cx >= 0 && cy >= 0 && cx < SH_N && cy < SH_N) {
        const list = map.sh[cy * SH_N + cx];
        for (let k = 0; k < list.length; k++) {
          const i = list[k];
          if (map.seen[i] === st) continue;
          map.seen[i] = st;
          const o = map.obstacles[i];
          const t = o.t === 'c' ? segCircle(x0, y0, dx, dy, o.x, o.y, o.r) : segRect(x0, y0, dx, dy, o.x, o.y, o.w, o.h);
          if (t < best) best = t;
        }
      }
      if (best <= Math.min(tmx, tmy)) break;
      if (cx === ex && cy === ey) break;
      if (tmx < tmy) { tmx += tdx; cx += stepX; } else { tmy += tdy; cy += stepY; }
    }
    return best;
  }
  const hasLOS = (map, x0, y0, x1, y1) => segObstacles(map, x0, y0, x1, y1) >= 1;

  // Push a circle out of obstacles.
  function resolveObstacles(map, p) {
    for (let iter = 0; iter < 2; iter++) {
      const r = PLAYER_R;
      const cx0 = clamp(Math.floor((p.x - r) / SH_CELL), 0, SH_N - 1), cx1 = clamp(Math.floor((p.x + r) / SH_CELL), 0, SH_N - 1);
      const cy0 = clamp(Math.floor((p.y - r) / SH_CELL), 0, SH_N - 1), cy1 = clamp(Math.floor((p.y + r) / SH_CELL), 0, SH_N - 1);
      let moved = false;
      for (let cy = cy0; cy <= cy1; cy++) for (let cx = cx0; cx <= cx1; cx++) {
        for (const i of map.sh[cy * SH_N + cx]) {
          const o = map.obstacles[i];
          if (o.t === 'c') {
            const d2 = dist2(p.x, p.y, o.x, o.y), rr2 = (r + o.r) * (r + o.r);
            if (d2 < rr2) {
              const d = Math.sqrt(d2) || 0.001, push = r + o.r - d;
              p.x += (p.x - o.x) / d * push; p.y += (p.y - o.y) / d * push; moved = true;
            }
          } else {
            const nx = clamp(p.x, o.x, o.x + o.w), ny = clamp(p.y, o.y, o.y + o.h);
            const d2 = dist2(p.x, p.y, nx, ny);
            if (d2 < r * r) {
              if (d2 > 0.0001) {
                const d = Math.sqrt(d2), push = r - d;
                p.x += (p.x - nx) / d * push; p.y += (p.y - ny) / d * push;
              } else { // centre inside rect: push out along the shortest axis
                const l = p.x - o.x, rt = o.x + o.w - p.x, t = p.y - o.y, b = o.y + o.h - p.y;
                const m = Math.min(l, rt, t, b);
                if (m === l) p.x = o.x - r; else if (m === rt) p.x = o.x + o.w + r;
                else if (m === t) p.y = o.y - r; else p.y = o.y + o.h + r;
              }
              moved = true;
            }
          }
        }
      }
      if (!moved) break;
    }
    p.x = clamp(p.x, PLAYER_R, MAP_SIZE - PLAYER_R);
    p.y = clamp(p.y, PLAYER_R, MAP_SIZE - PLAYER_R);
  }

  // ------------------------------------------------------------- pathfinding
  const NCELLS = GRID_N * GRID_N;
  const aG = new Float32Array(NCELLS), aCame = new Int32Array(NCELLS);
  const aOpenStamp = new Uint32Array(NCELLS), aClosedStamp = new Uint32Array(NCELLS);
  const heapC = new Int32Array(NCELLS * 4), heapF = new Float32Array(NCELLS * 4);
  let aStamp = 0;
  const NB = [[1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1], [1, 1, 1.4142], [1, -1, 1.4142], [-1, 1, 1.4142], [-1, -1, 1.4142]];

  // A* on the walk grid. Returns flat [x,y,x,y,...] waypoints (smoothed), or
  // a path to the closest explored cell if the target is not reached.
  function findPath(map, sx, sy, tx, ty, maxNodes) {
    const walk = map.walk;
    const start = nearestWalkableCell(map, sx, sy);
    const goal = nearestWalkableCell(map, tx, ty);
    const gx = goal % GRID_N, gy = (goal / GRID_N) | 0;
    const h = (c) => {
      const dx = Math.abs(c % GRID_N - gx), dy = Math.abs(((c / GRID_N) | 0) - gy);
      return (dx > dy ? dx + 0.4142 * dy : dy + 0.4142 * dx);
    };
    const st = ++aStamp;
    let hs = 0;
    const push = (c, f) => {
      let i = hs++;
      while (i > 0) { const pi = (i - 1) >> 1; if (heapF[pi] <= f) break; heapC[i] = heapC[pi]; heapF[i] = heapF[pi]; i = pi; }
      heapC[i] = c; heapF[i] = f;
    };
    const pop = () => {
      const top = heapC[0];
      const lc = heapC[--hs], lf = heapF[hs];
      let i = 0;
      for (;;) {
        let l = 2 * i + 1;
        if (l >= hs) break;
        if (l + 1 < hs && heapF[l + 1] < heapF[l]) l++;
        if (heapF[l] >= lf) break;
        heapC[i] = heapC[l]; heapF[i] = heapF[l]; i = l;
      }
      heapC[i] = lc; heapF[i] = lf;
      return top;
    };
    aG[start] = 0; aCame[start] = -1; aOpenStamp[start] = st;
    push(start, h(start));
    let best = start, bestH = h(start), expanded = 0;
    while (hs > 0 && expanded < maxNodes) {
      const c = pop();
      if (aClosedStamp[c] === st) continue;
      aClosedStamp[c] = st;
      expanded++;
      const hc = h(c);
      if (hc < bestH) { bestH = hc; best = c; }
      if (c === goal) { best = c; break; }
      const cx = c % GRID_N, cy = (c / GRID_N) | 0;
      for (let k = 0; k < 8; k++) {
        const nx = cx + NB[k][0], ny = cy + NB[k][1];
        if (nx < 0 || ny < 0 || nx >= GRID_N || ny >= GRID_N) continue;
        const n = ny * GRID_N + nx;
        if (!walk[n] || aClosedStamp[n] === st) continue;
        if (k >= 4 && (!walk[cy * GRID_N + nx] || !walk[ny * GRID_N + cx])) continue; // no corner cutting
        const g = aG[c] + NB[k][2];
        if (aOpenStamp[n] !== st || g < aG[n]) {
          aOpenStamp[n] = st; aG[n] = g; aCame[n] = c;
          if (hs < heapC.length) push(n, g + h(n) * 1.15);
        }
      }
    }
    const cells = [];
    for (let c = best; c !== -1; c = aCame[c]) cells.push(c);
    cells.reverse();
    // String-pull: keep only waypoints needed for straight walkable lines.
    const out = [];
    let i = 0;
    while (i < cells.length - 1) {
      let j = cells.length - 1;
      while (j > i + 1 && !gridLineClear(map, cellX(cells[i]), cellY(cells[i]), cellX(cells[j]), cellY(cells[j]))) j--;
      out.push(cellX(cells[j]), cellY(cells[j]));
      i = j;
    }
    if (best === goal && out.length >= 2 && isWalkable(map, tx, ty) && !overlapsObstacle(map, tx, ty, PLAYER_R)) {
      out[out.length - 2] = tx; out[out.length - 1] = ty;
    }
    return out;
  }
  function gridLineClear(map, x0, y0, x1, y1) {
    const d = dist(x0, y0, x1, y1), n = Math.ceil(d / (CELL * 0.4));
    for (let k = 1; k < n; k++) {
      const x = x0 + (x1 - x0) * k / n, y = y0 + (y1 - y0) * k / n;
      if (!map.walk[cellOf(x, y)]) return false;
    }
    return true;
  }

  // ------------------------------------------------------------ match setup
  function makeWeapon(type) {
    const w = WEAPONS[type];
    return { type, mag: w.mag, ammo: w.mag * 2 };
  }
  function addPickup(s, kind, x, y, extra) {
    const p = { id: s.nextId++, kind, x, y };
    if (extra) Object.assign(p, extra);
    s.pickups.push(p);
    return p;
  }
  function randomLoot(s, x, y, town) {
    const kind = pickWeighted(s, ['weapon', 'ammo', 'health', 'shield'], town ? [46, 22, 16, 16] : [36, 26, 19, 19]);
    if (kind === 'weapon') {
      const type = pickWeighted(s, GUN_TYPES, GUN_WEIGHTS);
      const w = makeWeapon(type);
      addPickup(s, 'weapon', x, y, { type, mag: w.mag, ammo: w.ammo });
    } else addPickup(s, kind, x, y);
  }

  // Bots spread out when landing: try a few candidates, keep the one furthest
  // from players who already landed (towns are still popular).
  function randomLandingSpot(s, taken) {
    const map = s.map;
    let best = null, bestD = -1;
    for (let tries = 0; tries < 4; tries++) {
      let c;
      if (rnd(s) < 0.5 && map.towns.length) {
        const t = map.towns[ri(s, 0, map.towns.length - 1)];
        const a = rr(s, 0, 2 * Math.PI), d = rr(s, 0, t.r);
        c = nearestWalkable(map, t.x + Math.cos(a) * d, t.y + Math.sin(a) * d);
      } else c = nearestWalkable(map, rr(s, 100, MAP_SIZE - 100), rr(s, 100, MAP_SIZE - 100));
      let md = Infinity;
      for (const q of taken) md = Math.min(md, dist(c.x, c.y, q.x, q.y));
      if (md > bestD) { bestD = md; best = c; }
      if (md > 320) break;
    }
    return best;
  }

  function newPlayer(s, id, name, color, x, y, human) {
    return {
      id, name, color, human, x, y, angle: rr(s, 0, 2 * Math.PI),
      hp: MAX_HP, shield: 0, alive: true, drop: DROP_TIME,
      slots: [null, null], cur: 0, fireCd: 0, reloadT: 0,
      kills: 0, dmg: 0, place: 0, deathT: 0, killer: -1,
      inBush: false, hidden: false, lastShot: -10, moving: false,
      seenInteract: 0, seenReload: 0,
      bot: human ? null : newBot(s, id),
    };
  }
  function newBot(s, id) {
    return {
      lootUntil: rr(s, TUNING.lootMin, TUNING.lootMax),
      aggr: rr(s, 0.2, 1),
      skill: rr(s, 0.3, 0.9),
      think: id % 10,
      mode: 'loot', target: -1, goalX: 0, goalY: 0, goalPickup: -1,
      ignore: [], goalBestD: Infinity, goalProgT: 0, avoid: -1, campUntil: 0, goalLockT: 0,
      path: [], pi: 0, repathT: 0,
      aimErr: 0, strafe: 1, strafeT: 0,
      hitBy: -1, hitT: -100,
      blockedT: 0, unstuckT: 0, unstuckA: 0, maxBlocked: 0, unstuckCount: 0,
      input: { mx: 0, my: 0, aim: 0, fire: false, slot: 0, interact: 0, reload: 0 },
      lastX: 0, lastY: 0,
    };
  }

  /**
   * opts: { seed, mapSeed?, players?: 32, humans?: [{id, name, x, y}] }
   * Human ids must be < players. Everyone else is a bot.
   */
  function createMatch(opts) {
    const seed = (opts.seed >>> 0) || 1;
    const mapSeed = opts.mapSeed != null ? opts.mapSeed >>> 0 : seed;
    const map = getMap(mapSeed);
    const n = Math.min(opts.players || MAX_PLAYERS, MAX_PLAYERS);
    const s = {
      seed, mapSeed, map, rng: (seed * 2654435761) | 0,
      tick: 0, time: 0, nextId: 1,
      players: [], pickups: [], projectiles: [], drops: [], events: [],
      zone: null, aliveCount: n, over: false, winner: -1, nextDrop: 0,
      stats: { shots: {}, kills: {}, killTimes: [] },
    };
    for (const spot of map.lootSpots) randomLoot(s, spot.x, spot.y, spot.town);
    const humans = opts.humans || [];
    const used = new Set();
    for (let id = 0; id < n; id++) {
      const h = humans.find(q => q.id === id);
      let name;
      do { name = NAME_A[ri(s, 0, NAME_A.length - 1)] + NAME_B[ri(s, 0, NAME_B.length - 1)]; } while (used.has(name));
      used.add(name);
      const color = COLORS[id % COLORS.length];
      let pos;
      if (h && h.x != null) pos = nearestWalkable(map, clamp(h.x, 40, MAP_SIZE - 40), clamp(h.y, 40, MAP_SIZE - 40));
      else pos = randomLandingSpot(s, s.players);
      const p = newPlayer(s, id, h ? (h.name || 'You') : name, h ? '#ffe066' : color, pos.x, pos.y, !!h);
      s.players.push(p);
    }
    const z0 = ZONE[0];
    s.zone = {
      phase: 0, stage: 'wait', tEnd: z0.wait, tStart: 0,
      x: MAP_SIZE / 2, y: MAP_SIZE / 2, r: ZONE_START_R,
      fx: MAP_SIZE / 2, fy: MAP_SIZE / 2, fr: ZONE_START_R,
      nx: 0, ny: 0, nr: z0.r, dps: z0.dps,
    };
    pickNextCircle(s);
    return s;
  }

  function pickNextCircle(s) {
    const z = s.zone, map = s.map;
    const nr = ZONE[z.phase].r;
    let best = null;
    for (let tries = 0; tries < 30; tries++) {
      const a = rr(s, 0, 2 * Math.PI), d = rr(s, 0, 1) * (z.r - nr) * 0.85;
      let x = z.x + Math.cos(a) * d, y = z.y + Math.sin(a) * d;
      if (z.phase === 0) { x = clamp(x, MAP_SIZE * 0.3, MAP_SIZE * 0.7); y = clamp(y, MAP_SIZE * 0.3, MAP_SIZE * 0.7); }
      x = clamp(x, nr * 0.5 + 60, MAP_SIZE - nr * 0.5 - 60);
      y = clamp(y, nr * 0.5 + 60, MAP_SIZE - nr * 0.5 - 60);
      best = { x, y };
      if (isWalkable(map, x, y)) break;
    }
    z.nx = best.x; z.ny = best.y; z.nr = nr;
  }

  // --------------------------------------------------------------- the step
  const EMPTY_INPUT = { mx: 0, my: 0, aim: 0, fire: false, slot: -1, interact: 0, reload: 0 };

  /** Advance one tick. inputs: { [playerId]: input } for human players. */
  function step(s, inputs) {
    s.events = [];
    if (s.over) return s;
    s.tick++;
    s.time = s.tick * DT;
    updateZone(s);
    updateSupplyDrops(s);
    const map = s.map;
    for (const p of s.players) {
      if (!p.alive) continue;
      p.inBush = false;
      for (const b of map.bushes) if (dist2(p.x, p.y, b.x, b.y) < (b.r - 6) * (b.r - 6)) { p.inBush = true; break; }
      p.hidden = p.inBush && s.time - p.lastShot > 0.9;
    }
    for (const p of s.players) {
      if (!p.alive) continue;
      const inp = p.human ? (inputs && inputs[p.id]) || EMPTY_INPUT : botInput(s, p);
      applyInput(s, p, inp);
    }
    separatePlayers(s);
    updateProjectiles(s);
    autoPickups(s);
    zoneDamage(s);
    if (s.aliveCount <= 1 && s.time > DROP_TIME) endMatch(s);
    return s;
  }

  function updateZone(s) {
    const z = s.zone;
    if (z.stage === 'done') { z.dps += 4 * DT; return; }
    if (z.stage === 'wait') {
      if (s.time >= z.tEnd) {
        z.stage = 'shrink'; z.tStart = s.time; z.tEnd = s.time + ZONE[z.phase].shrink;
        z.fx = z.x; z.fy = z.y; z.fr = z.r;
        s.events.push({ t: 'zone', stage: 'shrink', phase: z.phase });
      }
    } else {
      const f = clamp((s.time - z.tStart) / (z.tEnd - z.tStart), 0, 1);
      z.x = z.fx + (z.nx - z.fx) * f; z.y = z.fy + (z.ny - z.fy) * f; z.r = z.fr + (z.nr - z.fr) * f;
      if (f >= 1) {
        z.phase++;
        if (z.phase < ZONE.length) {
          z.stage = 'wait'; z.tStart = s.time; z.tEnd = s.time + ZONE[z.phase].wait;
          z.dps = ZONE[z.phase].dps;
          pickNextCircle(s);
          s.events.push({ t: 'zone', stage: 'wait', phase: z.phase });
        } else {
          z.stage = 'done'; z.dps = ZONE[ZONE.length - 1].dps;
          s.events.push({ t: 'zone', stage: 'done', phase: z.phase });
        }
      }
    }
  }

  function zoneDamage(s) {
    const z = s.zone;
    for (const p of s.players) {
      if (!p.alive || p.drop > 0) continue;
      if (dist2(p.x, p.y, z.x, z.y) > z.r * z.r) damage(s, p, z.dps * DT, -1, 'zone', true);
    }
  }

  function updateSupplyDrops(s) {
    if (s.nextDrop < SUPPLY_DROP_TIMES.length && s.time >= SUPPLY_DROP_TIMES[s.nextDrop]) {
      s.nextDrop++;
      const z = s.zone;
      const done = z.stage === 'done';
      const cx = done ? z.x : z.nx, cy = done ? z.y : z.ny, cr = done ? z.r : z.nr;
      let x = cx, y = cy;
      for (let tries = 0; tries < 30; tries++) {
        const a = rr(s, 0, 2 * Math.PI), d = rr(s, 0, 0.75) * cr;
        x = cx + Math.cos(a) * d; y = cy + Math.sin(a) * d;
        if (isWalkable(s.map, x, y)) break;
      }
      const p = nearestWalkable(s.map, x, y);
      s.drops.push({ id: s.nextId++, x: p.x, y: p.y, landT: s.time + SUPPLY_FALL_TIME, landed: false });
      s.events.push({ t: 'drop_incoming', x: p.x, y: p.y });
    }
    for (const d of s.drops) {
      if (!d.landed && s.time >= d.landT) {
        d.landed = true;
        const type = pickWeighted(s, ['sniper', 'rocket', 'rifle'], [40, 35, 25]);
        const w = makeWeapon(type);
        addPickup(s, 'weapon', d.x, d.y, { type, mag: w.mag, ammo: w.ammo * 2, gold: true });
        addPickup(s, 'shield', d.x + 30, d.y + 16, { gold: true });
        addPickup(s, 'health', d.x - 30, d.y + 16, { gold: true });
        addPickup(s, 'ammo', d.x, d.y - 32, { gold: true });
        s.events.push({ t: 'drop_landed', x: d.x, y: d.y });
      }
    }
    s.drops = s.drops.filter(d => !d.landed || s.time - d.landT < 1);
  }

  // ------------------------------------------------------------ player logic
  function curWeapon(p) { return p.slots[p.cur]; }
  const hasAmmo = (w) => w && (w.mag > 0 || w.ammo > 0);

  function applyInput(s, p, inp) {
    if (p.drop > 0) {
      p.drop = Math.max(0, p.drop - DT);
      if (p.drop === 0) s.events.push({ t: 'land', id: p.id });
    }
    moveStep(s.map, p, +inp.mx || 0, +inp.my || 0);
    if (typeof inp.aim === 'number' && isFinite(inp.aim)) p.angle = inp.aim;
    if (p.drop > 0) return;

    // weapon slot switch
    // (never switch onto an empty gun while holding a loaded one: avoids flip-flopping with auto-switch)
    if ((inp.slot === 0 || inp.slot === 1) && inp.slot !== p.cur && p.slots[inp.slot] &&
        (hasAmmo(p.slots[inp.slot]) || !hasAmmo(p.slots[p.cur]))) {
      p.cur = inp.slot; p.reloadT = 0; p.fireCd = Math.max(p.fireCd, 0.2);
    }
    // interact = swap the current weapon with one on the ground
    if ((inp.interact | 0) !== p.seenInteract) {
      p.seenInteract = inp.interact | 0;
      swapWithGround(s, p);
    }
    if ((inp.reload | 0) !== p.seenReload) {
      p.seenReload = inp.reload | 0;
      const cw = curWeapon(p);
      if (cw && cw.mag < WEAPONS[cw.type].mag && cw.ammo > 0 && p.reloadT <= 0) p.reloadT = WEAPONS[cw.type].reload;
    }

    p.fireCd = Math.max(0, p.fireCd - DT);
    const cw = curWeapon(p);
    if (p.reloadT > 0) {
      p.reloadT -= DT;
      if (p.reloadT <= 0 && cw) {
        p.reloadT = 0;
        const need = WEAPONS[cw.type].mag - cw.mag, take = Math.min(need, cw.ammo);
        cw.mag += take; cw.ammo -= take;
      }
    }
    // auto-switch away from an empty gun
    if (cw && !hasAmmo(cw)) {
      const o = p.slots[1 - p.cur];
      if (o && hasAmmo(o)) { p.cur = 1 - p.cur; p.reloadT = 0; p.fireCd = Math.max(p.fireCd, 0.2); }
    }
    if (inp.fire && p.fireCd <= 0) fire(s, p);
    const cw2 = curWeapon(p);
    if (cw2 && cw2.mag === 0 && cw2.ammo > 0 && p.reloadT <= 0) p.reloadT = WEAPONS[cw2.type].reload;
  }

  // Movement for one tick. Shared with client-side prediction, so it must only
  // touch p.x, p.y, p.moving, p.moved, p.wantMove and read p.drop/p.slots/p.cur.
  function moveStep(map, p, mx, my) {
    const len = Math.hypot(mx, my);
    if (len > 1) { mx /= len; my /= len; }
    const w = p.slots[p.cur];
    const mul = (w ? WEAPONS[w.type].moveMul : 1) * (p.drop > 0 ? 0.55 : 1);
    const ox = p.x, oy = p.y;
    p.x += mx * SPEED * mul * DT;
    p.y += my * SPEED * mul * DT;
    resolveObstacles(map, p);
    p.moving = len > 0.1;
    p.moved = Math.hypot(p.x - ox, p.y - oy);
    p.wantMove = Math.min(len, 1) * SPEED * mul * DT;
  }

  function fire(s, p) {
    const w = curWeapon(p);
    if (!w || !hasAmmo(w)) { // melee
      const W = WEAPONS.fists;
      p.fireCd = W.rate;
      p.lastShot = s.time;
      s.events.push({ t: 'punch', id: p.id });
      let best = null, bd = Infinity;
      for (const q of s.players) {
        if (q === p || !q.alive || q.drop > 0) continue;
        const d = dist(p.x, p.y, q.x, q.y);
        if (d > W.range + PLAYER_R) continue;
        if (Math.abs(angDiff(p.angle, Math.atan2(q.y - p.y, q.x - p.x))) > 0.9) continue;
        if (d < bd) { bd = d; best = q; }
      }
      if (best) damage(s, best, W.dmg, p.id, 'fists');
      return;
    }
    if (p.reloadT > 0 || w.mag <= 0) return;
    const W = WEAPONS[w.type];
    w.mag--;
    p.fireCd = W.rate;
    p.lastShot = s.time;
    s.stats.shots[w.type] = (s.stats.shots[w.type] || 0) + 1;
    const spreadMul = p.moving ? 1.25 : 1;
    const mx = p.x + Math.cos(p.angle) * (PLAYER_R + 6), my = p.y + Math.sin(p.angle) * (PLAYER_R + 6);
    // don't spawn bullets inside walls
    const startOk = hasLOS(s.map, p.x, p.y, mx, my);
    for (let k = 0; k < W.pellets; k++) {
      const a = p.angle + (rnd(s) - 0.5) * 2 * W.spread * spreadMul;
      const sp = W.speed * (W.pellets > 1 ? rr(s, 0.85, 1.05) : 1);
      const proj = {
        id: s.nextId++, owner: p.id, type: w.type,
        x: startOk ? mx : p.x, y: startOk ? my : p.y,
        vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, travel: 0, range: W.range,
      };
      s.projectiles.push(proj);
    }
    s.events.push({ t: 'shot', id: p.id, w: w.type });
  }

  function swapWithGround(s, p, which) {
    let best = which || null, bd = Infinity;
    if (!best) for (const k of s.pickups) {
      if (k.kind !== 'weapon') continue;
      const d = dist2(p.x, p.y, k.x, k.y);
      if (d < (PLAYER_R + PICKUP_R + 10) ** 2 && d < bd) { bd = d; best = k; }
    }
    if (!best) return false;
    const old = p.slots[p.cur];
    p.slots[p.cur] = { type: best.type, mag: best.mag, ammo: best.ammo };
    removePickup(s, best);
    if (old && hasAmmo(old)) addPickup(s, 'weapon', p.x + rr(s, -12, 12), p.y + rr(s, -12, 12), { type: old.type, mag: old.mag, ammo: old.ammo });
    p.reloadT = 0; p.fireCd = Math.max(p.fireCd, 0.25);
    s.events.push({ t: 'pickup', id: p.id, kind: 'weapon', type: best.type });
    return true;
  }
  function removePickup(s, k) {
    const i = s.pickups.indexOf(k);
    if (i >= 0) s.pickups.splice(i, 1);
  }

  function autoPickups(s) {
    const R2 = (PLAYER_R + PICKUP_R) ** 2;
    for (const p of s.players) {
      if (!p.alive || p.drop > 0) continue;
      for (let i = s.pickups.length - 1; i >= 0; i--) {
        const k = s.pickups[i];
        if (dist2(p.x, p.y, k.x, k.y) > R2) continue;
        let take = false;
        if (k.kind === 'health') { if (p.hp < MAX_HP) { p.hp = Math.min(MAX_HP, p.hp + (k.gold ? 60 : 35)); take = true; } }
        else if (k.kind === 'shield') { if (p.shield < MAX_SHIELD) { p.shield = Math.min(MAX_SHIELD, p.shield + (k.gold ? 100 : 50)); take = true; } }
        else if (k.kind === 'ammo') {
          for (const w of p.slots) {
            if (!w) continue;
            const cap = WEAPONS[w.type].mag * 5;
            if (w.ammo < cap) { w.ammo = Math.min(cap, w.ammo + WEAPONS[w.type].mag * (k.gold ? 4 : 2)); take = true; }
          }
        } else if (k.kind === 'weapon') {
          const same = p.slots.find(w => w && w.type === k.type);
          if (same) {
            const cap = WEAPONS[same.type].mag * 5;
            if (same.ammo < cap) { same.ammo = Math.min(cap, same.ammo + k.mag + k.ammo); take = true; }
          } else {
            const empty = p.slots[0] === null ? 0 : p.slots[1] === null ? 1 : -1;
            if (empty >= 0) {
              p.slots[empty] = { type: k.type, mag: k.mag, ammo: k.ammo };
              if (!hasAmmo(p.slots[p.cur])) { p.cur = empty; p.fireCd = Math.max(p.fireCd, 0.2); }
              take = true;
            } else if (p.bot) { // bots swap if it's an upgrade
              const worst = WEAPONS[p.slots[0].type].tier + (hasAmmo(p.slots[0]) ? 0 : -5) <=
                WEAPONS[p.slots[1].type].tier + (hasAmmo(p.slots[1]) ? 0 : -5) ? 0 : 1;
              const wt = WEAPONS[p.slots[worst].type].tier + (hasAmmo(p.slots[worst]) ? 0 : -5);
              if (WEAPONS[k.type].tier > wt) {
                const keepCur = p.cur;
                p.cur = worst; swapWithGround(s, p, k); p.cur = keepCur;
                continue;
              }
            }
          }
        }
        if (take) {
          s.pickups.splice(i, 1);
          s.events.push({ t: 'pickup', id: p.id, kind: k.kind, type: k.type });
        }
      }
    }
  }

  function separatePlayers(s) {
    const ps = s.players, min = PLAYER_R * 2;
    for (let i = 0; i < ps.length; i++) {
      const a = ps[i];
      if (!a.alive || a.drop > 0) continue;
      for (let j = i + 1; j < ps.length; j++) {
        const b = ps[j];
        if (!b.alive || b.drop > 0) continue;
        const d2 = dist2(a.x, a.y, b.x, b.y);
        if (d2 < min * min) {
          const d = Math.sqrt(d2) || 0.01, push = (min - d) / 2;
          const nx = d2 > 0 ? (a.x - b.x) / d : 1, ny = d2 > 0 ? (a.y - b.y) / d : 0;
          a.x += nx * push; a.y += ny * push; b.x -= nx * push; b.y -= ny * push;
          resolveObstacles(s.map, a); resolveObstacles(s.map, b);
        }
      }
    }
  }

  function updateProjectiles(s) {
    const map = s.map, out = [];
    for (const b of s.projectiles) {
      let dx = b.vx * DT, dy = b.vy * DT;
      const stepLen = Math.hypot(dx, dy);
      let endFrac = 1, expire = false;
      if (b.travel + stepLen >= b.range) { endFrac = (b.range - b.travel) / stepLen; expire = true; }
      dx *= endFrac; dy *= endFrac;
      const tw = segObstacles(map, b.x, b.y, b.x + dx, b.y + dy);
      let tp = 2, hit = null;
      for (const p of s.players) {
        if (!p.alive || p.id === b.owner || p.drop > 0) continue;
        const t = segCircle(b.x, b.y, dx, dy, p.x, p.y, PLAYER_R);
        if (t < tp) { tp = t; hit = p; }
      }
      const W = WEAPONS[b.type];
      if (hit && tp <= tw) {
        const hx = b.x + dx * tp, hy = b.y + dy * tp;
        if (W.splash) explode(s, hx, hy, b);
        else {
          // shotgun pellets lose damage with distance
          const falloff = b.type === 'shotgun' ? clamp(1.1 - (b.travel / W.range) * 0.8, 0.45, 1) : 1;
          damage(s, hit, W.dmg * falloff, b.owner, b.type);
        }
        continue;
      }
      if (tw < 1) {
        if (W.splash) explode(s, b.x + dx * tw, b.y + dy * tw, b);
        else s.events.push({ t: 'spark', x: b.x + dx * tw, y: b.y + dy * tw });
        continue;
      }
      if (expire) { if (W.splash) explode(s, b.x + dx, b.y + dy, b); continue; }
      b.x += dx; b.y += dy; b.travel += stepLen;
      if (b.x < -50 || b.y < -50 || b.x > MAP_SIZE + 50 || b.y > MAP_SIZE + 50) continue;
      out.push(b);
    }
    s.projectiles = out;
  }

  function explode(s, x, y, b) {
    const W = WEAPONS[b.type];
    s.events.push({ t: 'explode', x, y, r: W.splash });
    for (const p of s.players) {
      if (!p.alive || p.drop > 0) continue;
      const d = dist(x, y, p.x, p.y) - PLAYER_R;
      if (d > W.splash) continue;
      if (p.id === b.owner) continue; // no self-damage: it's a casual game
      if (!hasLOS(s.map, x, y, p.x, p.y) && d > 20) continue;
      damage(s, p, W.dmg * (1 - 0.6 * clamp(d / W.splash, 0, 1)), b.owner, b.type);
    }
  }

  function damage(s, p, amount, attackerId, weapon, silent) {
    if (!p.alive || p.drop > 0) return;
    let dmg = amount;
    const fromShield = Math.min(p.shield, dmg);
    p.shield -= fromShield; dmg -= fromShield;
    p.hp -= dmg;
    const a = attackerId >= 0 ? s.players[attackerId] : null;
    if (a) a.dmg += amount;
    if (p.bot && attackerId >= 0) { p.bot.hitBy = attackerId; p.bot.hitT = s.time; }
    if (!silent) s.events.push({ t: 'hit', id: p.id, by: attackerId, dmg: Math.round(amount), shield: fromShield > 0 });
    if (p.hp <= 0) kill(s, p, attackerId, weapon);
  }

  function kill(s, p, killerId, weapon) {
    p.alive = false; p.hp = 0;
    p.place = s.aliveCount;
    s.aliveCount--;
    p.deathT = s.time;
    p.killer = killerId;
    if (killerId >= 0 && killerId !== p.id) s.players[killerId].kills++;
    s.stats.kills[weapon] = (s.stats.kills[weapon] || 0) + 1;
    s.stats.killTimes.push(s.time);
    // drop loot
    p.slots.forEach((w, i) => {
      if (w && hasAmmo(w)) addPickup(s, 'weapon', p.x + (i ? 18 : -18), p.y + rr(s, -10, 10), { type: w.type, mag: w.mag, ammo: w.ammo });
    });
    if (p.slots[0] || p.slots[1]) addPickup(s, 'ammo', p.x, p.y + 22);
    if (rnd(s) < 0.5) addPickup(s, rnd(s) < 0.5 ? 'health' : 'shield', p.x, p.y - 22);
    s.events.push({ t: 'kill', id: p.id, by: killerId, w: weapon, place: p.place });
  }

  function endMatch(s) {
    s.over = true;
    let w = s.players.find(p => p.alive);
    if (!w) { // everyone died: last one to die wins
      w = s.players.reduce((a, b) => (b.place && (a === null || b.place < a.place) ? b : a), null);
    }
    if (w) { w.place = 1; s.winner = w.id; }
    s.events.push({ t: 'over', winner: s.winner });
  }

  // ------------------------------------------------------------------ bot AI
  function zoneTarget(s) {
    const z = s.zone;
    if (z.stage === 'done') return { x: z.x, y: z.y, r: z.r };
    // once the next circle is close to shrinking, aim for it
    if (z.stage === 'shrink' || z.tEnd - s.time < 14) return { x: z.nx, y: z.ny, r: z.nr };
    return { x: z.x, y: z.y, r: z.r };
  }

  function pickupValue(p, k) {
    if (k.kind === 'health') return p.hp < MAX_HP ? (MAX_HP - p.hp) / 9 + 1 : 0;
    if (k.kind === 'shield') return p.shield < MAX_SHIELD ? (MAX_SHIELD - p.shield) / 12 + 1.5 : 0;
    if (k.kind === 'ammo') {
      let v = 0;
      for (const w of p.slots) if (w && w.ammo < WEAPONS[w.type].mag * 2) v = 4;
      return v;
    }
    // weapon
    if (k.mag + k.ammo <= 0) return 0;
    const T = WEAPONS[k.type].tier + (k.gold ? 2 : 0);
    const same = p.slots.find(w => w && w.type === k.type);
    if (same) return same.ammo < WEAPONS[k.type].mag * 2 ? 3 : 0;
    if (!p.slots[0] || !p.slots[1]) return p.slots[0] || p.slots[1] ? 6 + T : 14 + T;
    const tier = (w) => WEAPONS[w.type].tier + (hasAmmo(w) ? 0 : -5);
    const worst = Math.min(tier(p.slots[0]), tier(p.slots[1]));
    return T > worst ? 4 + (T - worst) * 2 : 0;
  }

  function weaponSuit(type, d) {
    switch (type) {
      case 'pistol': return d < 520 ? 2 : 0.5;
      case 'smg': return d < 300 ? 4 : d < 450 ? 2.5 : 0.5;
      case 'shotgun': return d < 170 ? 5.5 : d < 260 ? 2.2 : 0.2;
      case 'rifle': return d < 720 ? 3.6 : 1;
      case 'sniper': return d > 320 ? 4.5 : 1.6;
      case 'rocket': return d > 140 && d < 820 ? 4.2 : 0.8;
    }
    return 0;
  }
  const PREF_DIST = { fists: 30, pistol: 300, smg: 220, shotgun: 120, rifle: 380, sniper: 620, rocket: 420 };

  function setGoal(s, p, x, y, force) {
    const b = p.bot;
    if (!force && dist2(x, y, b.goalX, b.goalY) < 60 * 60 && b.path.length && s.time < b.repathT) return;
    b.goalX = x; b.goalY = y;
    b.path = findPath(s.map, p.x, p.y, x, y, 3500);
    b.pi = 0;
    b.repathT = s.time + 3;
  }

  function botThink(s, p) {
    const b = p.bot, map = s.map, t = s.time;
    const w = curWeapon(p);
    const armed = (p.slots[0] && hasAmmo(p.slots[0])) || (p.slots[1] && hasAmmo(p.slots[1]));
    // late zone phases end everyone's peaceful looting
    const early = t < b.lootUntil && s.zone.phase < 3;

    // --- perception
    let enemy = null, ed = Infinity;
    const sight = 620 + (p.slots.some(x => x && x.type === 'sniper') ? 300 : 0);
    for (const q of s.players) {
      if (q === p || !q.alive || q.drop > 0) continue;
      const d = dist(p.x, p.y, q.x, q.y);
      if (d > sight || d >= ed) continue;
      if (q.hidden && d > BUSH_REVEAL_DIST) continue;
      if (!hasLOS(map, p.x, p.y, q.x, q.y)) continue;
      enemy = q; ed = d;
    }
    const attacker = b.hitBy >= 0 && t - b.hitT < 4 ? s.players[b.hitBy] : null;
    let target = null;
    let flee = null;
    if (attacker && attacker.alive) {
      const d = dist(p.x, p.y, attacker.x, attacker.y);
      // early in the match a hurt or cautious bot runs instead of trading shots
      const ehpA = attacker.hp + attacker.shield, ehpMe = p.hp + p.shield;
      const brave = armed && (early ? ehpMe > 90 - 40 * b.aggr
        : ehpMe > 30 || ehpMe > ehpA * 0.8 || s.zone.stage === 'done');
      if (!brave && d > 45) flee = attacker;
      else if (d < 900 && hasLOS(map, p.x, p.y, attacker.x, attacker.y)) { target = attacker; b.why = 'retaliate'; }
    }
    if (!target && enemy) {
      const late = Math.max(clamp((t - b.lootUntil) / TUNING.lateRamp, 0, 1), s.zone.phase >= 4 ? 1 : s.zone.phase >= 3 ? 0.35 : 0);
      // the squall sets the pace: the later the phase, the further bots will pick a fight
      const phaseCap = TUNING.engageCap[Math.min(s.zone.phase, TUNING.engageCap.length - 1)];
      // early on, bots mostly ignore each other unless right on top of one another
      // early on only the hot-headed few start fights, and only at point-blank range
      if (early) { if (b.aggr > 0.9 && ed < 75) { target = enemy; b.why = 'close'; } }
      else if (ed < Math.min(phaseCap, TUNING.engageBase + (TUNING.engageFull * (0.6 + 0.4 * b.aggr) - TUNING.engageBase) * late)) { target = enemy; b.why = 'hunt'; }
    }
    if (target && !armed && dist(p.x, p.y, target.x, target.y) > 90) target = null; // unarmed: don't chase
    b.target = target ? target.id : -1;
    // early game personal space: drift away from visible rivals we're not fighting
    b.avoid = !target && early && enemy && ed < 260 ? enemy.id : -1;

    // --- weapon choice for this distance
    if (target) {
      const d = dist(p.x, p.y, target.x, target.y);
      let bestSlot = p.cur, bestV = -1;
      for (let i = 0; i < 2; i++) {
        const sw = p.slots[i];
        if (!sw || !hasAmmo(sw)) continue;
        const v = weaponSuit(sw.type, d) + (i === p.cur ? 0.3 : 0) + (sw.mag > 0 ? 0.5 : 0);
        if (v > bestV) { bestV = v; bestSlot = i; }
      }
      b.input.slot = bestSlot;
      // aim error: worse for unskilled bots and far targets
      const sigma = (0.035 + (1 - b.skill) * 0.14) * (0.6 + Math.min(d, 900) / 600) * TUNING.aimError;
      b.aimErr = (rnd(s) + rnd(s) + rnd(s) - 1.5) * sigma * 1.4;
    } else {
      // reload when calm
      if (w && w.mag < WEAPONS[w.type].mag * 0.5 && w.ammo > 0 && p.reloadT <= 0) b.input.reload++;
      const other = p.slots[1 - p.cur];
      if ((!w || !hasAmmo(w)) && other && hasAmmo(other)) b.input.slot = 1 - p.cur;
    }

    // --- movement mode
    const zt = zoneTarget(s);
    const z = s.zone;
    const outside = dist(p.x, p.y, z.x, z.y) > z.r - 30;
    const dzt = dist(p.x, p.y, zt.x, zt.y);
    // hysteresis: once heading for the zone, keep going until well inside
    const needZone = outside || dzt > zt.r - 50 || (b.mode === 'zone' && dzt > zt.r * 0.7);
    const ehp = p.hp + p.shield;
    if (needZone && (outside || !target || z.stage === 'done' || dist(p.x, p.y, z.x, z.y) > z.r - 120)) {
      const wasZone = b.mode === 'zone';
      b.mode = 'zone';
      const dx = p.x - zt.x, dy = p.y - zt.y, dd = Math.hypot(dx, dy) || 1;
      const keep = zt.r * 0.45;
      // aim for a point inside the safe circle on our side, slightly randomised
      if (dist2(b.goalX, b.goalY, zt.x, zt.y) > (zt.r * 0.7) ** 2 || !wasZone || !b.path.length) {
        const gx = zt.x + dx / dd * keep + rr(s, -0.2, 0.2) * zt.r, gy = zt.y + dy / dd * keep + rr(s, -0.2, 0.2) * zt.r;
        const wp = nearestWalkable(map, gx, gy);
        setGoal(s, p, wp.x, wp.y, true);
      } else setGoal(s, p, b.goalX, b.goalY, false);
      return;
    }
    if (flee) {
      const dx = p.x - flee.x, dy = p.y - flee.y, dd = Math.hypot(dx, dy) || 1;
      if (b.mode !== 'flee' || dist(p.x, p.y, b.goalX, b.goalY) < 80) {
        b.mode = 'flee';
        const gx = p.x + dx / dd * 450 + rr(s, -150, 150), gy = p.y + dy / dd * 450 + rr(s, -150, 150);
        // don't flee into the squall
        const fx = zt.x + clamp(gx - zt.x, -zt.r * 0.8, zt.r * 0.8), fy = zt.y + clamp(gy - zt.y, -zt.r * 0.8, zt.r * 0.8);
        const wp = nearestWalkable(map, clamp(fx, 60, MAP_SIZE - 60), clamp(fy, 60, MAP_SIZE - 60));
        setGoal(s, p, wp.x, wp.y, true);
      }
      return;
    }
    if (target) {
      b.mode = 'fight';
      // low health and something to heal with nearby? retreat to it
      if (ehp < 45) {
        const heal = nearestPickup(s, p, k => k.kind === 'health' || k.kind === 'shield', 350);
        if (heal && !b.ignore.includes(heal.id)) {
          if (b.goalPickup !== heal.id) { b.goalBestD = Infinity; b.goalProgT = t; }
          b.mode = 'heal'; b.goalPickup = heal.id; setGoal(s, p, heal.x, heal.y, false); return;
        }
      }
      b.path = []; // fight movement is computed per tick
      return;
    }
    // chase a recent attacker we can't see (only when late and aggressive)
    if (attacker && attacker.alive && !early && b.aggr > 0.5) {
      b.mode = 'hunt';
      setGoal(s, p, attacker.x, attacker.y, false);
      return;
    }
    // loot (early on, steer clear of loot right next to a visible rival)
    const range = early ? 750 : 520;
    const rival = early && enemy && ed < 260 ? enemy : null;
    let best = null, bestScore = 0, curScore = 0, cur = null;
    for (const k of s.pickups) {
      const d = dist(p.x, p.y, k.x, k.y);
      if (d > range) continue;
      let v = pickupValue(p, k);
      if (v <= 0) continue;
      if (k.gold) v += 3 + 4 * b.aggr;
      // stay out of places the squall will cover
      if (dist(k.x, k.y, zt.x, zt.y) > zt.r - 70) continue;
      if (b.ignore.includes(k.id)) continue;
      if (rival && dist(k.x, k.y, rival.x, rival.y) < dist(k.x, k.y, p.x, p.y) + 40) v *= 0.15;
      const score = v / (d + 120);
      if (k.id === b.goalPickup && b.mode === 'loot') { cur = k; curScore = score; }
      if (score > bestScore) { bestScore = score; best = k; }
    }
    // commit to the current pickup unless something clearly better shows up (no dithering)
    if (cur && best !== cur && (bestScore < curScore * 1.5 || t < b.goalLockT)) best = cur;
    if (best) {
      const changed = b.mode !== 'loot' || b.goalPickup !== best.id;
      if (changed) { b.goalBestD = Infinity; b.goalProgT = t; b.goalLockT = t + 3; }
      b.mode = 'loot'; b.goalPickup = best.id;
      setGoal(s, p, best.x, best.y, changed);
      return;
    }
    // landed supply drop or incoming one? go for it late in the match
    if (!early && s.drops.length && b.aggr > 0.4) {
      const d0 = s.drops[0];
      if (dist(p.x, p.y, d0.x, d0.y) < 1200) { b.mode = 'roam'; setGoal(s, p, d0.x, d0.y, false); return; }
    }
    // camp: sit tight in a bush or building for a while (keeps the mid-game calmer)
    if (b.mode === 'camp') {
      if (t < b.campUntil) { setGoal(s, p, b.goalX, b.goalY, false); return; }
      b.mode = 'roam'; b.path = [];
    }
    const arrived = b.mode === 'roam' && (dist(p.x, p.y, b.goalX, b.goalY) < 60 || !b.path.length || b.pi >= b.path.length);
    if (arrived && rnd(s) < TUNING.campChance - 0.35 * b.aggr * clamp((t - b.lootUntil) / 60, 0, 1)) {
      let spot = null, sd = 350 * 350;
      for (const bu of map.bushes) {
        const d = dist2(p.x, p.y, bu.x, bu.y);
        if (d < sd && dist(bu.x, bu.y, zt.x, zt.y) < zt.r - 80 && isWalkable(map, bu.x, bu.y)) { sd = d; spot = bu; }
      }
      if (!spot) for (const f of map.floors) {
        const fx = f.x + f.w / 2, fy = f.y + f.h / 2, d = dist2(p.x, p.y, fx, fy);
        if (d < sd && dist(fx, fy, zt.x, zt.y) < zt.r - 80 && isWalkable(map, fx, fy)) { sd = d; spot = { x: fx, y: fy }; }
      }
      if (spot) {
        b.mode = 'camp'; b.campUntil = t + rr(s, 6, 18);
        setGoal(s, p, spot.x, spot.y, true);
        return;
      }
    }
    // roam: towns inside the safe zone, otherwise random safe point
    if (b.mode !== 'roam' || arrived || b.pi >= b.path.length / 2) {
      b.mode = 'roam';
      let gx, gy;
      const towns = map.towns.filter(tw => dist(tw.x, tw.y, zt.x, zt.y) < zt.r - 60);
      if (towns.length && rnd(s) < 0.35) {
        const tw = towns[ri(s, 0, towns.length - 1)];
        gx = tw.x + rr(s, -tw.r, tw.r) * 0.7; gy = tw.y + rr(s, -tw.r, tw.r) * 0.7;
      } else {
        const a = rr(s, 0, 2 * Math.PI), d = Math.sqrt(rnd(s)) * zt.r * 0.8;
        gx = zt.x + Math.cos(a) * d; gy = zt.y + Math.sin(a) * d;
      }
      const wp = nearestWalkable(map, clamp(gx, 60, MAP_SIZE - 60), clamp(gy, 60, MAP_SIZE - 60));
      setGoal(s, p, wp.x, wp.y, true);
    } else setGoal(s, p, b.goalX, b.goalY, false);
  }

  function nearestPickup(s, p, pred, maxD) {
    let best = null, bd = maxD * maxD;
    for (const k of s.pickups) {
      if (!pred(k)) continue;
      const d = dist2(p.x, p.y, k.x, k.y);
      if (d < bd) { bd = d; best = k; }
    }
    return best;
  }

  function followPath(p) {
    const b = p.bot;
    while (b.pi < b.path.length) {
      const wx = b.path[b.pi], wy = b.path[b.pi + 1];
      const d = dist(p.x, p.y, wx, wy);
      if (d < 14) { b.pi += 2; continue; }
      return { x: (wx - p.x) / d, y: (wy - p.y) / d };
    }
    return null;
  }

  function botInput(s, p) {
    const b = p.bot, inp = b.input;
    if (p.drop > 0) {
      inp.mx = 0; inp.my = 0; inp.fire = false;
      return inp;
    }
    if ((s.tick + b.think) % 10 === 0) botThink(s, p);
    // goal pickup gone? re-think soon
    if ((b.mode === 'loot' || b.mode === 'heal') && !s.pickups.some(k => k.id === b.goalPickup)) {
      b.goalPickup = -1; b.mode = 'roam'; b.path = []; b.think = (10 - (s.tick % 10)) % 10;
    }

    // no progress towards a pickup for a while (e.g. behind a wall): give up on it
    if (b.mode === 'loot' || b.mode === 'heal') {
      const gd = dist(p.x, p.y, b.goalX, b.goalY);
      if (gd < b.goalBestD - 8) { b.goalBestD = gd; b.goalProgT = s.time; }
      else if (s.time - b.goalProgT > 2.5) {
        b.ignore.push(b.goalPickup);
        if (b.ignore.length > 10) b.ignore.shift();
        b.goalPickup = -1; b.mode = 'roam'; b.path = []; b.goalBestD = Infinity; b.goalProgT = s.time;
        b.think = (10 - (s.tick % 10)) % 10;
      }
    }

    let mx = 0, my = 0;
    const target = b.target >= 0 ? s.players[b.target] : null;
    if (target && !target.alive) b.target = -1;

    if (b.mode === 'fight' && target && target.alive) {
      const w = curWeapon(p);
      const pref = PREF_DIST[w && hasAmmo(w) ? w.type : 'fists'];
      const dx = target.x - p.x, dy = target.y - p.y, d = Math.hypot(dx, dy) || 1;
      const ux = dx / d, uy = dy / d;
      b.strafeT -= DT;
      if (b.strafeT <= 0) { b.strafe = rnd(s) < 0.5 ? -1 : 1; b.strafeT = rr(s, 0.5, 1.4); }
      let fwd = d > pref + 70 ? 1 : d < pref - 70 ? -0.8 : 0;
      mx = ux * fwd + -uy * b.strafe * 0.8;
      my = uy * fwd + ux * b.strafe * 0.8;
    } else {
      const dir = followPath(p);
      if (dir) { mx = dir.x; my = dir.y; }
      else {
        if (b.path.length && b.pi >= b.path.length) b.path = [];
        // path done (or empty) but goal still a few steps away: walk straight at it
        const gd = dist(p.x, p.y, b.goalX, b.goalY);
        if (gd > 6 && gd < 90 && b.mode !== 'fight') { mx = (b.goalX - p.x) / gd; my = (b.goalY - p.y) / gd; }
      }
    }

    if (b.avoid >= 0 && b.mode !== 'fight' && b.mode !== 'zone') {
      const r = s.players[b.avoid];
      if (r.alive) {
        const dx = p.x - r.x, dy = p.y - r.y, d = Math.hypot(dx, dy) || 1;
        const wgt = clamp((260 - d) / 160, 0, 1.2);
        const ax = dx / d * wgt, ay = dy / d * wgt;
        if (mx || my) {
          // walking somewhere: only bend sideways around the rival, never stall
          const along = ax * mx + ay * my;
          let nx = mx + ax - (along < 0 ? along * mx : 0), ny = my + ay - (along < 0 ? along * my : 0);
          let nl = Math.hypot(nx, ny);
          if (nl < 0.3) { nx = -my; ny = mx; nl = 1; }
          mx = nx / nl; my = ny / nl;
        } else { mx = ax; my = ay; }
      }
    }

    // anti-stuck: if we're pushing but not moving, sidestep and repath
    if (b.unstuckT > 0) {
      b.unstuckT -= DT;
      mx = Math.cos(b.unstuckA); my = Math.sin(b.unstuckA);
    } else if (p.wantMove > 0 && p.moved < p.wantMove * 0.3) {
      b.blockedT += DT;
      if (b.blockedT > 0.5) {
        b.blockedT = 0; b.unstuckCount++;
        b.unstuckT = rr(s, 0.25, 0.6);
        b.unstuckA = Math.atan2(my, mx) + (rnd(s) < 0.5 ? 1 : -1) * rr(s, 1.2, 2.2);
        if (b.mode === 'fight') b.strafe = -b.strafe;
        if (b.goalX || b.goalY) setGoal(s, p, b.goalX, b.goalY, true);
      }
    } else b.blockedT = Math.max(0, b.blockedT - DT);

    inp.mx = mx; inp.my = my;

    // aim + fire
    inp.fire = false;
    if (target && target.alive) {
      const d = dist(p.x, p.y, target.x, target.y);
      const w = curWeapon(p);
      // lead the target a little (skilled bots lead more)
      const lead = w && hasAmmo(w) ? d / WEAPONS[w.type].speed * b.skill : 0;
      const tx = target.x + (target.moving ? (target.x - (target.px || target.x)) * 60 * lead : 0);
      const ty = target.y + (target.moving ? (target.y - (target.py || target.y)) * 60 * lead : 0);
      const want = Math.atan2(ty - p.y, tx - p.x) + b.aimErr;
      const diff = angDiff(p.angle, want);
      const turn = 9 * DT;
      inp.aim = p.angle + clamp(diff, -turn, turn);
      const range = w && hasAmmo(w) ? WEAPONS[w.type].range * 0.95 : 60;
      const visible = !(target.hidden && d > BUSH_REVEAL_DIST);
      if (Math.abs(diff) < 0.25 && d < range && visible) inp.fire = true;
    } else if (mx || my) {
      const want = Math.atan2(my, mx);
      inp.aim = p.angle + clamp(angDiff(p.angle, want), -6 * DT, 6 * DT);
    } else inp.aim = p.angle;
    return inp;
  }

  // A disconnected human is handed to a bot (deterministic: uses the match RNG).
  function takeOverWithBot(s, id) {
    const p = s.players[id];
    if (!p || !p.human) return;
    p.human = false;
    p.bot = newBot(s, id);
  }

  // Compact fingerprint of the full match state (determinism / replay checks).
  function hashState(s) {
    let h = 2166136261;
    const add = (v) => { h ^= Math.round(v * 1000) | 0; h = Math.imul(h, 16777619); };
    add(s.tick); add(s.aliveCount); add(s.rng);
    for (const p of s.players) {
      add(p.x); add(p.y); add(p.hp); add(p.shield); add(p.kills); add(p.angle); add(p.alive ? 1 : 0);
      for (const w of p.slots) if (w) { add(w.mag); add(w.ammo); }
    }
    for (const k of s.pickups) { add(k.id); add(k.x); add(k.y); }
    for (const b of s.projectiles) { add(b.id); add(b.x); add(b.y); }
    add(s.zone.x); add(s.zone.y); add(s.zone.r);
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  // remember previous positions (used by bots to lead their aim)
  const _step = step;
  function stepWithHistory(s, inputs) {
    for (const p of s.players) { p.px = p.x; p.py = p.y; }
    return _step(s, inputs);
  }

  // ------------------------------------------------------------------ export
  return {
    TUNING, TICK_RATE, DT, MAP_SIZE, PLAYER_R, PICKUP_R, MAX_HP, MAX_SHIELD, WEAPONS, GUN_TYPES, ZONE,
    BUSH_REVEAL_DIST, DROP_TIME, CELL, GRID_N,
    getMap, createMatch, step: stepWithHistory, nearestWalkable, isWalkable, hasLOS, findPath,
    moveStep, takeOverWithBot, hashState, SPEED,
    curWeapon, hasAmmo, rngNext: rnd, dist,
  };
});
