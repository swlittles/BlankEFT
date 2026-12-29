'use strict';
// Raid planning: order the planned quest objectives into a route and work out what to bring.
// Pure functions. Loaded in the renderer and by the Node tests.

const dist = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);

function objectiveRelevant(o, mapId) {
  // Objectives with no map list apply to any map (e.g. "kill PMCs with a suppressed weapon").
  return o.maps.length === 0 || o.maps.includes(mapId) || o.zones.some((z) => z.map === mapId) || o.possibleLocations.some((l) => l.map === mapId);
}

/**
 * Where an extract objective happens on this map. tarkov.dev gives these no zones, but most name
 * the exit ("Gate_o", "STR_TRANSIT_4") or the map a transit leads to ("Use the transit from
 * Customs to Shoreline"). Returns the extract/transit, or null for "extract through any exit".
 */
function exitTarget(o, map) {
  if (o.type !== 'extract' || !map) return null;
  if (o.maps.length && map.id && !o.maps.includes(map.id)) return null; // another map's exit
  const extracts = map.extracts || [];
  const transits = map.transits || [];
  const key = (o.exitName || '').trim();
  if (key) {
    const e = extracts.find((x) => x.key === key) || transits.find((x) => x.key === key);
    if (e?.position) return e;
  }
  // "... extract from Lighthouse through Road to Military Base V-Ex"
  // (stops before "while…", "with…" and "(In one raid)", but keeps names like "Klimov Street (Flare)")
  const via = /\bthrough (?:the )?(.+?)(?: while\b| with\b| \(in one raid\)|$)/i.exec(o.description || '');
  if (via) {
    const name = via[1].trim().toLowerCase();
    const e = extracts.find((x) => x.position && (x.name || '').toLowerCase() === name);
    if (e) return e;
  }
  const m = /\btransit\b.*?\bto (.+?)(?: \(in one raid\)|$)/i.exec(o.description || '');
  if (m) {
    const dest = m[1].trim().toLowerCase();
    const t = transits.find((x) => x.position && (x.name || '').toLowerCase().endsWith(dest));
    if (t) return t;
  }
  return null;
}

/** Is this an "extract through any exit" objective (no particular exit or transit)? */
const anyExit = (o) => o.type === 'extract' && !(o.exitName || '').trim() && !/\b(through|transit)\b/i.test(o.description || '');

/**
 * Candidate points for one objective on this map.
 * @param opts { map: map model (extracts, transits), end: {x,z}|null your chosen extract }
 */
function objectivePoints(o, mapId, opts = {}) {
  const pts = [];
  for (const z of o.zones) if (z.map === mapId && z.position) pts.push({ position: z.position, kind: 'zone', item: z });
  for (const l of o.possibleLocations) {
    if (l.map !== mapId) continue;
    for (const p of l.positions) pts.push({ position: p, kind: 'item', item: { position: p } });
  }
  if (!pts.length && o.type === 'extract') {
    const exit = exitTarget(o, opts.map);
    if (exit) pts.push({ position: exit.position, kind: 'exit', item: exit });
    // "Survive and extract": done at whichever extract you picked, so it's the last stop
    else if (anyExit(o) && opts.end) pts.push({ position: opts.end, kind: 'exit', item: { position: opts.end } });
  }
  return pts;
}

/**
 * @param tasks   planned task objects
 * @param mapId   API map id
 * @param opts    { start: {x,z}|null, end: {x,z}|null, objectivesDone: {}, map: map model (for extract objectives) }
 * @returns { stops: [{task, objective, point}], anywhere: [{task, objective}], length }
 */
function planRoute(tasks, mapId, opts = {}) {
  const done = opts.objectivesDone || {};
  const groups = []; // each needs one visit: pick the best candidate point
  const anywhere = [];
  for (const task of tasks) {
    for (const objective of task.objectives) {
      if (done[objective.id] || !objectiveRelevant(objective, mapId)) continue;
      const pts = objectivePoints(objective, mapId, opts);
      if (pts.length) groups.push({ task, objective, pts });
      else if (objective.maps.includes(mapId) || objective.maps.length === 0) {
        if (!['giveItem', 'giveQuestItem', 'traderLevel', 'traderStanding', 'taskStatus', 'skill', 'buildWeapon', 'sellItem', 'experience'].includes(objective.type)) {
          anywhere.push({ task, objective });
        }
      }
    }
  }

  // Greedy nearest-neighbour from the start, choosing the closest candidate of each objective.
  const order = [];
  const remaining = new Set(groups.map((_, i) => i));
  let cur = opts.start || null;
  if (!cur && groups.length) {
    // no start: begin at the objective farthest from the end (or the first), so the path sweeps
    let best = 0;
    if (opts.end) best = [...remaining].sort((a, b) => dist(groups[b].pts[0].position, opts.end) - dist(groups[a].pts[0].position, opts.end))[0];
    cur = groups[best].pts[0].position;
  }
  while (remaining.size) {
    let bestI = -1;
    let bestP = null;
    let bestD = Infinity;
    for (const i of remaining) {
      for (const p of groups[i].pts) {
        const d = dist(cur, p.position);
        if (d < bestD) {
          bestD = d;
          bestI = i;
          bestP = p;
        }
      }
    }
    remaining.delete(bestI);
    order.push({ ...groups[bestI], point: bestP });
    cur = bestP.position;
  }

  // 2-opt cleanup with fixed start/end.
  const pathLen = (seq) => {
    let len = 0;
    let prev = opts.start;
    for (const s of seq) {
      if (prev) len += dist(prev, s.point.position);
      prev = s.point.position;
    }
    if (opts.end && prev) len += dist(prev, opts.end);
    return len;
  };
  let improved = true;
  let guard = 0;
  while (improved && guard++ < 50) {
    improved = false;
    for (let i = 0; i < order.length - 1; i++) {
      for (let k = i + 1; k < order.length; k++) {
        const cand = [...order.slice(0, i), ...order.slice(i, k + 1).reverse(), ...order.slice(k + 1)];
        if (pathLen(cand) + 0.01 < pathLen(order)) {
          order.splice(0, order.length, ...cand);
          improved = true;
        }
      }
    }
  }

  return {
    stops: order.map(({ task, objective, point }) => ({ task, objective, point })),
    anywhere,
    length: Math.round(pathLen(order)),
  };
}

/** Which numbered stops belong to each quest: Map taskId -> [1-based stop numbers], in route order. */
function stopNumbers(stops) {
  const out = new Map();
  (stops || []).forEach((s, i) => {
    if (!s.task) return; // Scav-run stops are loot spots, not quests
    if (!out.has(s.task.id)) out.set(s.task.id, []);
    out.get(s.task.id).push(i + 1);
  });
  return out;
}

/** The stop number of each step on the route: Map objectiveId -> 1-based stop number. */
function stepNumbers(stops) {
  return new Map((stops || []).flatMap((s, i) => (s.objective ? [[s.objective.id, i + 1]] : [])));
}

/**
 * Two versions of a map (Factory and Night Factory…) share one plan. Joins plans made for each before
 * they did: every quest from both, and `main`'s other choices where it has any.
 */
function mergePlans(main, other) {
  if (!main) return other;
  return {
    type: main.type || other.type,
    tasks: [...new Set([...(main.tasks || []), ...(other.tasks || [])])],
    start: main.start || other.start || null,
    extract: main.extract || other.extract || null,
    scav: main.scav || other.scav || null,
  };
}

/**
 * What to bring into the raid for the planned quests.
 * Every requirement is a list of alternatives (any one of them works).
 */
function buildLoadout(tasks, mapId, objectivesDone = {}) {
  const keys = new Map(); // altsKey -> { alts, reasons:Set }
  const bring = new Map(); // altsKey -> { alts, count, reasons }
  const gear = []; // { label, alts:[[ids]], task }
  const questItems = []; // { item, task, objective }
  const findInRaid = []; // { alts, count, task }

  const addKey = (alts, why) => {
    const k = alts.join('|');
    if (!keys.has(k)) keys.set(k, { alts, reasons: new Set() });
    keys.get(k).reasons.add(why);
  };
  const addBring = (alts, count, why) => {
    const k = alts.join('|');
    if (!bring.has(k)) bring.set(k, { alts, count: 0, reasons: new Set() });
    const e = bring.get(k);
    e.count += count || 1;
    e.reasons.add(why);
  };

  for (const task of tasks) {
    for (const nk of task.neededKeys || []) if (nk.map === mapId && nk.keys.length) addKey(nk.keys, task.name);
    for (const o of task.objectives) {
      if (objectivesDone[o.id] || !objectiveRelevant(o, mapId)) continue;
      for (const alts of o.requiredKeys || []) addKey(alts, task.name);
      if (o.type === 'plantItem' && o.items.length) addBring(o.items, o.count, task.name);
      if (o.type === 'mark' && o.markerItem) addBring([o.markerItem], 1, task.name);
      if (o.type === 'useItem' && o.useAny.length) addBring(o.useAny, o.count, task.name);
      if (o.type === 'plantQuestItem' && o.questItem) questItems.push({ item: o.questItem, task, objective: o });
      if (o.type === 'shoot') {
        if (o.usingWeapon?.length) gear.push({ label: 'Weapon (any one)', alts: [o.usingWeapon], task, objective: o });
        if (o.usingWeaponMods?.length) gear.push({ label: 'Weapon mods', alts: o.usingWeaponMods, task, objective: o });
        if (o.wearing?.length) gear.push({ label: 'Wear', alts: o.wearing, task, objective: o });
      }
      if (o.type === 'findItem' && o.foundInRaid && o.items.length) findInRaid.push({ alts: o.items, count: o.count || 1, task });
    }
  }
  const fin = (m) => [...m.values()].map((e) => ({ ...e, reasons: [...e.reasons] }));
  return { keys: fin(keys), bring: fin(bring), gear, questItems, findInRaid };
}

/** Nearest PMC spawn to a position (used to guess where you spawned from your first screenshot). */
function nearestSpawn(spawns, p) {
  let best = null;
  let bestD = Infinity;
  for (const s of spawns || []) {
    const d = dist(s.position, p);
    if (d < bestD) {
      bestD = d;
      best = s;
    }
  }
  return best ? { spawn: best, distance: bestD } : null;
}

const Planner = { planRoute, stopNumbers, stepNumbers, mergePlans, buildLoadout, nearestSpawn, objectiveRelevant, objectivePoints, exitTarget };
if (typeof module !== 'undefined' && module.exports) module.exports = Planner;
if (typeof window !== 'undefined') window.Planner = Planner;
