'use strict';
/* global MapView, escapeHtml, Planner, Loot, ArmoryViews, AV, QuestDetails, BossesView, KeysView, StoryView */

const $ = (sel) => document.querySelector(sel);
const STATUS_LABEL = { started: 'Active', available: 'Available', completed: 'Completed', failed: 'Failed', locked: 'Locked' };
const SOURCE_LABEL = { log: 'from game logs', manual: 'set by you', inferred: 'inferred from later quests', computed: 'from prerequisites', event: 'past event quest, no longer given out', eventEnded: 'you started it, but the event ended before you finished it' };
const RAID_LABEL = { inRaid: 'In raid', loading: 'Loading into', menu: 'In menu · last map', unknown: 'Waiting for logs' };

const S = {
  state: null,
  data: null,
  dataMode: null,
  mapId: null,
  lastRaidMap: undefined,
  taskById: new Map(),
  mapById: new Map(),
  looted: new Map(), // mapId -> Set of hotspot ids looted this raid (Scav runs)
  lastRaidStatus: null,
  myFloor: undefined, // the floor you were on at your last position (null = ground)
  compact: false, // showing the small always-on-top window
};

const mapView = new MapView($('#map'), {
  popup: buildPopup,
  error: (msg) => toast(msg, 'error'),
  lockPopup: buildLockPopup,
  extractPopup: buildExtractPopup,
  spawnClick: (sp) => {
    if (isScav()) saveScav({ start: { ...sp.position, label: 'Chosen Scav spawn' } });
    else savePlan({ start: { ...sp.position, label: 'Chosen PMC spawn' } });
    toast('Route now starts at that spawn');
  },
  hotspotClick: (id) => toggleHotspot(id),
  walkReady: () => {
    const el = document.getElementById('route-len');
    if (el) el.innerHTML = routeLenText(currentRoute());
  },
  floorChange: showFloor,
});

function showFloor(floor) {
  for (const sel of ['#floor-select', '#compact-floor']) $(sel).value = floor || '';
  return mapView.setFloor(floor);
}

/**
 * Show the floor you're on. A screenshot always does; the rough positions from the game log come at
 * any moment, so those only do when you've changed floor (you may be looking at another one).
 */
function followFloor(p) {
  if (!p || p.map !== S.mapId || !S.state.settings.followFloor || !mapView.floors.length) return;
  const floor = mapView.floorAt(p);
  const moved = floor !== S.myFloor;
  S.myFloor = floor;
  if (floor !== mapView.floor && (moved || p.source !== 'log')) showFloor(floor);
}

const inRaid = () => ['inRaid', 'loading'].includes(S.state.raid?.status);

// ------------------------------------------------------------------ redrawing without losing your place
/**
 * Redraws a view (its HTML is rebuilt) but keeps the lists' scroll position and the focused field.
 * key(): what the main pane shows. When that changes, it starts at the top again. (Asked again after
 * drawing, which can pick a default.)
 */
function keepPlace(el, key, draw) {
  const same = el.dataset.place === key();
  const side = el.querySelector('.side-list')?.scrollTop || 0;
  const main = (same && el.querySelector('.main-pane')?.scrollTop) || 0;
  const a = el.contains(document.activeElement) ? document.activeElement : null;
  const field = a?.id ? `#${a.id}` : a?.dataset.path ? `.part-pick[data-path="${CSS.escape(a.dataset.path)}"]` : null;
  const caret = a?.matches('input') ? a.selectionStart : null;
  draw();
  el.dataset.place = key();
  if (side) el.querySelector('.side-list').scrollTop = side;
  if (main) el.querySelector('.main-pane').scrollTop = main;
  const next = field && el.querySelector(field);
  if (!next) return;
  next.focus({ preventScroll: true });
  if (caret !== null) next.setSelectionRange(caret, caret);
}

// A half-typed number or date would be lost in a redraw, so those wait until you leave the field.
const isTyping = (el) => el.contains(document.activeElement) && document.activeElement.matches('input[type="number"], input[type="date"]');
function deferWhileTyping(el) {
  if (!isTyping(el)) return false;
  el.dataset.redraw = '1';
  return true;
}
function redrawAfterTyping(el, draw) {
  // (after a moment, so a button you clicked to leave the field still gets its click)
  setTimeout(() => {
    if (!el.dataset.redraw || isTyping(el)) return;
    delete el.dataset.redraw;
    draw();
  }, 300);
}

// ------------------------------------------------------------------ data + state
async function loadData(force) {
  try {
    S.data = await window.tqm.getData({ mode: S.state.mode, force });
    S.dataMode = S.data.dataMode;
    S.taskById = new Map(S.data.tasks.map((t) => [t.id, t]));
    S.mapById = new Map(S.data.maps.map((m) => [m.id, m]));
    hotspotCache.clear();
    mapView.lootSig = null; // the loot layer is drawn again
    S.loadFailed = false;
    return true;
  } catch (err) {
    if (!S.loadFailed || force) toast(`Could not load quest data from tarkov.dev: ${err.message || err}`, 'error');
    S.loadFailed = true;
    // nothing to show yet (first start with no connection): keep trying
    clearTimeout(S.loadRetry);
    if (!S.data) S.loadRetry = setTimeout(async () => onState(await window.tqm.getState()), 30000);
    return false;
  }
}

function displayFor(mapId) {
  const m = S.mapById.get(mapId);
  return m ? S.data.display[m.normalizedName] : null;
}

function selectableMaps() {
  if (!S.data) return [];
  return S.data.maps.filter((m) => S.data.display[m.normalizedName]).sort((a, b) => a.name.localeCompare(b.name));
}

async function selectMap(mapId) {
  if (!S.data) return;
  if (!displayFor(mapId)) {
    // tarkov.dev has no map art for a few places (the tutorial, End of the Line): stay where we are
    if (displayFor(S.mapId)) return toast(`There's no map of ${S.mapById.get(mapId)?.name || 'this location'} yet`);
    mapId = selectableMaps()[0]?.id;
    if (!mapId) return;
  }
  S.mapId = mapId;
  S.myFloor = undefined;
  $('#map-select').value = mapId;
  const apiMap = S.mapById.get(mapId);
  await mapView.show(apiMap, displayFor(mapId));
  renderFloors();
  if (inRaid()) followFloor(S.state.position);
  renderMarkers();
  renderPosition();
  renderHere();
  renderPlan();
  renderCompact();
}

/** New quest data came in while the app was open: use it without moving the map or your place in a list. */
async function onNewData({ modes }) {
  if (!S.data || !modes.includes(S.dataMode)) return; // the other mode's data is loaded when you switch
  const art = () => JSON.stringify(displayFor(S.mapId));
  const before = art();
  if (!(await loadData())) return;
  if (art() !== before) await selectMap(S.mapId);
  renderAll();
  if (!AV.armory) return;
  try {
    await ArmoryViews.ensureArmory({ renew: true });
    renderArmoryView();
  } catch {
    /* the prices from before stay */
  }
}

function taskState(id) {
  return S.state.taskStates[id] || { status: 'locked', source: 'computed' };
}

// ------------------------------------------------------------------ raid plan
/** Versions of one map (Factory and Night Factory, Ground Zero and 21+…) share a plan, kept under the first. */
function planKey(mapId) {
  const base = baseMap(mapId);
  return S.data?.maps.find((m) => m.normalizedName === base)?.id || mapId;
}

/** The other versions of this map. */
const otherVersions = (mapId = S.mapId) => selectableMaps().filter((m) => m.id !== mapId && planKey(m.id) === planKey(mapId));

function getPlan(mapId = S.mapId) {
  const p = S.state?.plans?.[planKey(mapId)];
  return { type: p?.type === 'scav' ? 'scav' : 'pmc', tasks: p?.tasks || [], start: p?.start || null, extract: p?.extract || null, scav: p?.scav || null };
}

const isScav = (plan = getPlan()) => plan.type === 'scav';

/** Scav-run settings for this map, with defaults filled in. */
function scavPlan(plan = getPlan()) {
  const s = plan.scav;
  return {
    start: s?.start || null,
    extract: s?.extract || null,
    cats: s ? s.cats || [] : Loot.LOOT_CATS.filter((c) => c.on).map((c) => c.id),
    picks: Array.isArray(s?.picks) ? s.picks : null, // null = the app picks the stops
    size: s?.size || 'medium',
  };
}

function saveScav(patch) {
  return savePlan({ scav: { ...scavPlan(), ...patch } });
}

// Loot hotspots per map + categories (clustering is cheap, but the map redraws often).
const hotspotCache = new Map();
function mapAreas(map) {
  const labels = displayFor(map.id)?.labels || [];
  if (labels.length) return labels.filter((l) => l.text && l.position).map((l) => ({ name: String(l.text).replace(/\s+/g, ' '), x: l.position[0], z: l.position[1] }));
  return map.areas || [];
}
function hotspotsFor(mapId, cats) {
  const key = `${S.dataMode}|${mapId}|${[...cats].sort().join(',')}`;
  if (!hotspotCache.has(key)) {
    const map = S.mapById.get(mapId);
    const hs = Loot.lootHotspots(map?.loot || [], cats, { areas: map ? mapAreas(map) : [] });
    // an area can hold several hotspots: number the extra ones
    const seen = {};
    for (const h of hs) {
      const base = h.label || 'Loot spot';
      seen[base] = (seen[base] || 0) + 1;
      h.name = seen[base] > 1 ? `${base} ${seen[base]}` : base;
    }
    if (hotspotCache.size > 40) hotspotCache.clear();
    hotspotCache.set(key, hs);
  }
  return hotspotCache.get(key);
}

function toggleHotspot(id) {
  const r = currentRoute();
  if (!r?.scav) return;
  const picks = r.picked.includes(id) ? r.picked.filter((x) => x !== id) : [...r.picked, id];
  if (S.state.settings.markerFilter !== 'plan') window.tqm.setSettings({ markerFilter: 'plan' });
  return saveScav({ picks });
}

function lootedSet(mapId = S.mapId) {
  if (!S.looted.has(mapId)) S.looted.set(mapId, new Set());
  return S.looted.get(mapId);
}

function savePlan(patch) {
  const plan = { ...getPlan(), ...patch };
  const key = planKey(S.mapId);
  S.state.plans = { ...(S.state.plans || {}), [key]: plan }; // optimistic
  return window.tqm.setPlan(key, plan);
}

function togglePlanned(taskId) {
  const plan = getPlan();
  const tasks = plan.tasks.includes(taskId) ? plan.tasks.filter((t) => t !== taskId) : [...plan.tasks, taskId];
  if (tasks.length && !plan.tasks.length && S.state.settings.markerFilter !== 'plan') window.tqm.setSettings({ markerFilter: 'plan' });
  return savePlan({ tasks });
}

const isFinished = (id) => ['completed', 'failed'].includes(S.state.taskStates?.[id]?.status);

/** The version of this map a planned quest is for, when it isn't this one (Night Sweep is only on Night Factory). */
const onlyOnVersion = (t) => (taskOnMap(t, S.mapId) ? null : otherVersions().find((m) => taskOnMap(t, m.id)) || null);

const allPlanned = () =>
  getPlan()
    .tasks.filter((id) => !isFinished(id))
    .map((id) => S.taskById.get(id))
    .filter(Boolean);

/** Quests in the plan that you can do on the map you're looking at. */
const plannedTasks = () => allPlanned().filter((t) => !onlyOnVersion(t));

function tidyPlans() {
  if (!S.data || !S.state?.plans) return;
  // plans made for a map's other version before the versions shared one
  for (const mapId of Object.keys(S.state.plans)) {
    const key = planKey(mapId);
    if (key === mapId) continue;
    const { [mapId]: other, ...rest } = S.state.plans;
    const merged = Planner.mergePlans(rest[key], other);
    S.state.plans = { ...rest, [key]: merged };
    window.tqm.setPlan(key, merged);
    window.tqm.setPlan(mapId, null);
  }
  // quests you hand in (or fail) drop out of every map's raid plan on their own
  for (const mapId of Object.keys(S.state.plans)) {
    const plan = getPlan(mapId);
    const tasks = plan.tasks.filter((id) => !isFinished(id));
    if (tasks.length === plan.tasks.length) continue;
    const next = { ...plan, tasks };
    S.state.plans = { ...S.state.plans, [mapId]: next };
    window.tqm.setPlan(mapId, next);
  }
}

// During a raid, your newest screenshot / logged position is the start, so the route re-plans from
// where you are now. Before that (or between raids) the spawn you picked is used.
function routeStart() {
  const plan = getPlan();
  const p = S.state.position && S.state.position.map === S.mapId ? S.state.position : null;
  const when = p ? new Date(p.time).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
  if (p && inRaid()) return { position: p, label: `You, from ${p.source === 'log' ? 'the game log' : 'your screenshot'} at ${when}`, live: true };
  const chosen = isScav(plan) ? scavPlan(plan).start : plan.start;
  if (chosen) return { position: chosen, label: chosen.label || 'Start' };
  if (p) return { position: p, label: `Your last position (${when})` };
  return null;
}

function currentRoute() {
  if (!S.data || !S.mapId) return null;
  const plan = getPlan();
  const map = S.mapById.get(S.mapId);
  if (isScav(plan)) return scavRoute(plan, map);
  const ex = plan.extract ? map.extracts.find((e) => e.name === plan.extract) : null;
  const start = routeStart();
  const r = Planner.planRoute(plannedTasks(), S.mapId, { start: start?.position || null, end: ex?.position || null, objectivesDone: S.state.objectivesDone || {}, map });
  return { ...r, start: start?.position || null, startLabel: start?.label || null, startLive: !!start?.live, end: ex?.position || null, extract: ex };
}

function scavRoute(plan, map) {
  const sp = scavPlan(plan);
  const ex = sp.extract ? map.extracts.find((e) => e.name === sp.extract) : null;
  const start = routeStart();
  const hotspots = hotspotsFor(map.id, sp.cats);
  const r = Loot.planLootRoute(hotspots, {
    start: start?.position || null,
    pickFrom: sp.start || null,
    end: ex?.position || null,
    picks: sp.picks,
    size: sp.size,
    looted: [...lootedSet(map.id)],
  });
  const inRoute = new Set(r.picked);
  const tip = (h, action) => `<b>${escapeHtml(h.name)}</b><br><span class="tt-sub">${escapeHtml(Loot.hotspotSummary(h))}</span><br><span class="tt-sub">${action}</span>`;
  return {
    ...r,
    scav: true,
    hotspots,
    stops: r.stops.map((s) => ({ ...s, id: s.hotspot.id, tip: tip(s.hotspot, 'Click to drop it from the route') })),
    candidates: hotspots.filter((h) => !inRoute.has(h.id)).map((h) => ({ id: h.id, position: h.position, tip: tip(h, 'Click to add it to the route') })),
    anywhere: [],
    start: start?.position || null,
    startLabel: start?.label || null,
    startLive: !!start?.live,
    end: ex?.position || null,
    extract: ex,
  };
}

/** Which markers the map shows: your choice, but a compact window with a plan always shows the plan. */
function shownFilter() {
  if (S.compact && (isScav() || plannedTasks().length)) return 'plan';
  return S.state.settings.markerFilter;
}

/** Take the map to a numbered stop, on its floor. */
function showStop(n) {
  const point = currentRoute()?.stops[n - 1]?.point;
  if (!point) return;
  mapView.flyTo(point.position);
  mapView.ping(point.position);
  const floor = mapView.floorFor(point.item?.position ? point.item : point);
  if (floor !== mapView.floor) showFloor(floor);
}

function filterAllows(status) {
  const f = S.state.settings.markerFilter;
  if (status === 'started') return true;
  if (f === 'available') return status === 'available';
  if (f === 'all') return status !== 'completed';
  return false;
}

function objectiveOnMap(o, mapId) {
  return o.maps.includes(mapId) || o.zones.some((z) => z.map === mapId) || o.possibleLocations.some((l) => l.map === mapId);
}

/** Does this step have a marker on the map? Extract steps are pinned on the exit they name. */
function objectiveHasMarker(o, mapId) {
  return o.zones.some((z) => z.map === mapId) || o.possibleLocations.some((l) => l.map === mapId) || (!o.zones.length && !!Planner.exitTarget(o, S.mapById.get(mapId)));
}

function taskOnMap(t, mapId) {
  return t.mapId === mapId || t.objectives.some((o) => objectiveOnMap(o, mapId));
}

// Map variants count as one location (Night Factory = Factory, Ground Zero 21+ = Ground Zero…)
const baseMap = (id) =>
  (S.mapById.get(id)?.normalizedName || id).replace(/^infected-lab$/, 'the-lab').replace(/^(night|infected)-/, '').replace(/-(21|tutorial|dark)$/, '');

/**
 * "Location: any" quests: on this map only because their steps list nearly every map. A quest with
 * a map marker here, or a step meant for just a few maps, is map-specific.
 */
function anyLocation(t, mapId) {
  if (t.mapId === mapId) return false;
  const here = t.objectives.filter((o) => objectiveOnMap(o, mapId));
  if (!here.length) return false;
  return here.every((o) => !o.zones.some((z) => z.map === mapId) && !o.possibleLocations.some((l) => l.map === mapId) && new Set(o.maps.map(baseMap)).size >= 8);
}

function markerEntries(mapId) {
  const out = [];
  const done = S.state.objectivesDone || {};
  const planOnly = shownFilter() === 'plan';
  const planned = new Set(isScav(getPlan(mapId)) ? [] : getPlan(mapId).tasks);
  for (const task of S.data.tasks) {
    const state = taskState(task.id);
    if (planOnly ? !planned.has(task.id) : !filterAllows(state.status)) continue;
    for (const objective of task.objectives) {
      if (done[objective.id]) continue;
      for (const z of objective.zones) {
        if (z.map === mapId && z.position) out.push({ task, state, objective, kind: 'zone', item: z });
      }
      for (const loc of objective.possibleLocations) {
        if (loc.map !== mapId) continue;
        for (const p of loc.positions) out.push({ task, state, objective, kind: 'item', item: { position: p }, questItem: objective.questItem });
      }
      // extract objectives have no zones: pin the exit or transit they name
      const exit = !objective.zones.length && Planner.exitTarget(objective, S.mapById.get(mapId));
      if (exit) out.push({ task, state, objective, kind: 'item', item: { position: exit.position } });
    }
  }
  return out;
}

// ------------------------------------------------------------------ rendering
function renderTopbar() {
  const st = S.state;
  const raidEl = $('#raid-status');
  const map = S.mapById.get(st.raid.map);
  raidEl.className = `status-pill map-only raid-${st.raid.status}`;
  if (st.logError) {
    raidEl.className = 'status-pill map-only error';
    raidEl.textContent = 'Logs not found';
    raidEl.title = st.logError;
  } else {
    raidEl.textContent = map ? `${RAID_LABEL[st.raid.status] || ''} ${map.name}` : RAID_LABEL[st.raid.status] || 'Waiting for logs';
    raidEl.title = `Reading ${st.logsDir}`;
  }
  const gameLabel = st.modes.find((m) => m.id === st.gameMode)?.label;
  $('#mode-select').innerHTML =
    st.modes.map((m) => `<option value="${m.id}">${escapeHtml(m.label)}${m.prestigeLevel ? ` · P${m.prestigeLevel}` : ''}</option>`).join('') +
    `<option value="">Follow the game${gameLabel ? ` (${escapeHtml(gameLabel)})` : ''}</option>`;
  $('#mode-select').value = st.settings.viewMode || '';
  $('#prestige-pill').textContent = `Prestige ${st.profile.prestigeLevel}`;
  const warn = $('#mode-warn');
  warn.hidden = !st.gameMode || st.gameMode === st.mode || !st.settings.viewMode;
  warn.textContent = `Game is in ${gameLabel || st.gameMode}: switch?`;
  warn.dataset.mode = st.gameMode || '';

  for (const b of document.querySelectorAll('#filter-seg button')) b.classList.toggle('active', b.dataset.filter === st.settings.markerFilter);
  $('#extracts-toggle').classList.toggle('active', !!st.settings.showExtracts);
  $('#spawns-toggle').classList.toggle('active', !!st.settings.showSpawns);
  $('#locks-toggle').classList.toggle('active', !!st.settings.showLocks);
  $('#loot-toggle').classList.toggle('active', !!st.settings.showLoot);
  $('#bosses-toggle').classList.toggle('active', !!st.settings.showBosses);
  $('#walk-toggle').classList.toggle('active', !!st.settings.walkPaths);
  $('#pin-toggle').classList.toggle('active', !!st.settings.alwaysOnTop);
  applySidebar();

  const sel = $('#map-select');
  const maps = selectableMaps();
  const sig = maps.map((m) => m.id).join();
  if (sel.dataset.sig !== sig) {
    sel.innerHTML = maps.map((m) => `<option value="${m.id}">${escapeHtml(m.name)}</option>`).join('');
    sel.dataset.sig = sig;
  }
  if (S.mapId) sel.value = S.mapId;
}

function applySidebar() {
  const collapsed = !!S.state.settings.sidebarCollapsed;
  document.body.classList.toggle('sidebar-collapsed', collapsed);
  const b = $('#sidebar-toggle');
  b.textContent = collapsed ? '‹' : '›';
  b.title = collapsed ? 'Show the sidebar' : 'Hide the sidebar';
  const fc = !!S.state.settings.filtersCollapsed;
  document.body.classList.toggle('filters-collapsed', fc);
  const f = $('#filters-toggle');
  f.textContent = fc ? '›' : '‹';
  f.title = fc ? 'Show map filters' : 'Hide map filters';
}

const groundName = () => mapView.display?.layerLabel || 'Ground';

function renderFloors() {
  const floors = mapView.floors;
  $('#floor-ctl').hidden = floors.length === 0;
  $('#floor-select').innerHTML = [`<option value="">${escapeHtml(groundName())}</option>`, ...floors.map((f) => `<option value="${escapeHtml(f)}">${escapeHtml(f)}</option>`)].join('');
  $('#compact-floor').hidden = floors.length === 0;
  $('#compact-floor').innerHTML = $('#floor-select').innerHTML;
}

function renderMarkers() {
  if (S.mapId) mapView.keepPopup(drawMarkers);
}

function drawMarkers() {
  mapView.setQuestMarkers(markerEntries(S.mapId));
  const factions = S.state.settings.extractFactions || ['pmc', 'scav', 'shared'];
  mapView.setExtracts(S.mapById.get(S.mapId)?.extracts || [], S.state.settings.showExtracts, factions);
  $('#extract-legend').hidden = !S.state.settings.showExtracts;
  for (const cb of document.querySelectorAll('#extract-legend [data-faction]')) cb.checked = factions.includes(cb.dataset.faction);
  const map = S.mapById.get(S.mapId);
  const scav = isScav();
  mapView.setSpawns((scav ? map?.scavSpawns : map?.pmcSpawns) || [], !!S.state.settings.showSpawns, scav ? 'scav' : 'pmc');
  $('#spawns-toggle').title = scav ? 'Show Scav spawn points (this map has a Scav-run plan)' : 'Show PMC spawn points';
  renderLoot(map);
  mapView.setBosses(bossSpots(map), !!S.state.settings.showBosses);
  mapView.setLocks(lockEntries(S.mapId), !!S.state.settings.showLocks);
  mapView.setRoute(shownFilter() === 'plan' ? currentRoute() : null, { walk: !!S.state.settings.walkPaths });
}

// Boss spots. A few of tarkov.dev's boss zones come without coordinates (Dorms and New Gas on
// Customs, Pier on Shoreline...): place those on the map's own area label of the same name.
function bossSpots(map) {
  if (!map?.bosses?.length) return [];
  const areas = mapAreas(map);
  const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const out = [];
  for (const s of map.bosses) {
    if (s.position) {
      out.push(s);
      continue;
    }
    const want = norm(s.label);
    const a = areas.find((a) => norm(a.name) === want) || areas.find((a) => { const n = norm(a.name); return n.length >= 4 && want.length >= 4 && (n.includes(want) || want.includes(n)); });
    if (a) out.push({ ...s, position: { x: a.x, y: 0, z: a.z } });
  }
  return out;
}

// Loot layer: a Scav-run plan on the Plan filter shows its own categories; otherwise the Loot toggle.
// compact names for the Map filters panel (the full name and hint show on hover)
const LOOT_PANEL_LABEL = { weapons: 'Weapon boxes', ammo: 'Ammo boxes', bodies: 'Bodies', valuables: 'Valuables', meds: 'Medical', tech: 'Tech & tools', stashes: 'Stashes', keys: 'Key spawns', misc: 'Small containers' };

function renderLoot(map) {
  if (!map) return;
  const scavRun = isScav() && shownFilter() === 'plan';
  const cats = scavRun ? scavPlan().cats : S.state.settings.showLoot ? S.state.settings.lootCats || [] : [];
  const sig = `${S.dataMode}|${map.id}|${[...cats].sort().join(',')}`;
  if (mapView.lootSig !== sig) {
    const want = new Set(cats);
    mapView.setLoot((map.loot || []).filter((l) => want.has(l.c)));
    mapView.lootSig = sig;
  }
  const legend = $('#loot-legend');
  legend.hidden = !S.state.settings.showLoot || scavRun;
  if (!legend.hidden) {
    const counts = {};
    for (const l of map.loot || []) counts[l.c] = (counts[l.c] || 0) + 1;
    const on = new Set(S.state.settings.lootCats || []);
    const lsig = `${map.id}|${[...on].sort().join(',')}`;
    if (legend.dataset.sig !== lsig) {
      legend.dataset.sig = lsig;
      legend.innerHTML =
        '<span class="legend-title">Loot</span>' +
        Loot.LOOT_CATS.filter((c) => counts[c.id])
          .map((c) => `<label title="${escapeHtml(`${c.icon} ${c.label}: ${c.hint}`)}"><input type="checkbox" data-loot="${c.id}" ${on.has(c.id) ? 'checked' : ''}> <span class="lg-dot" style="background:${c.color}"></span>${escapeHtml(LOOT_PANEL_LABEL[c.id] || c.label)} <span class="muted">${counts[c.id]}</span></label>`)
          .join('') +
        '<div class="legend-kinds">Containers are fixed; what\'s inside is random.<br>Small dots are loose-loot spots.</div>';
    }
  }
}

function renderPosition() {
  const p = S.state.position;
  const chip = $('#position-chip');
  if (p && p.map === S.mapId) {
    mapView.setPosition(p);
    chip.hidden = false;
    chip.textContent = `You · ${p.source === 'log' ? 'from game log' : 'screenshot'} ${new Date(p.time).toLocaleTimeString()}${mapView.floors.length ? ` · ${mapView.floorAt(p) || groundName()}` : ''}`;
  } else {
    mapView.setPosition(null);
    chip.hidden = true;
  }
}

function statusChip(state) {
  return `<span class="chip status-${state.status}" title="${escapeHtml(SOURCE_LABEL[state.source] || '')}">${STATUS_LABEL[state.status]}${manualChoice(state) ? ' ✎' : ''}</span>`;
}

/** What you set a quest to by hand ('completed' | 'started' | 'failed' | 'none'), or null if it's automatic. */
const manualChoice = (state) => (state.source === 'manual' ? state.status : state.manual || null);

/**
 * A quest card: name (click to zoom the map to it), key icon, the steps on this map with tick boxes,
 * and Plan / Details / Wiki / Mark Complete buttons. Used by This map and the Raid plan.
 * stops: the quest's stop numbers on the planned route, shown before its name.
 * steps: Map objective id -> stop number, shown before each step. Clicking a number shows that stop.
 */
function questCardHtml(t, status, { inPlan = false, stops = [], steps = new Map() } = {}) {
  const done = S.state.objectivesDone || {};
  let html = '';
  const objs = t.objectives.filter((o) => objectiveOnMap(o, S.mapId));
  const hasMarkers = objs.some((o) => objectiveHasMarker(o, S.mapId));
  const nums = stops.length ? `<span class="qc-nums">${stops.map(stopButton).join('')}</span>` : '';
  html += `<div class="quest-card status-${status}${inPlan ? ' in-plan' : ''}" data-task="${t.id}">
    <div class="qc-head">
      ${nums}<button class="link qc-name" data-act="focus" ${hasMarkers ? '' : 'disabled title="No map markers for this quest"'}>${escapeHtml(t.name)}</button>${extraTag(t)}${keyIcon(t)}
      ${inPlan ? '<span class="plan-chip" title="This quest is in your raid plan for this map">✓ Raid plan</span>' : ''}<span class="trader">${escapeHtml(t.trader.name)}</span>
    </div>
    <div class="qc-unlocks">${unlockBadges(t)}
    </div>
    <ul class="objectives">${objs
      .map((o) => {
        const located = objectiveHasMarker(o, S.mapId);
        return `<li class="${done[o.id] ? 'done' : ''}" data-step="${o.id}"><label><input type="checkbox" data-obj="${o.id}" ${done[o.id] ? 'checked' : ''}/> ${steps.has(o.id) ? stopButton(steps.get(o.id)) : ''}<span>${escapeHtml(o.description)}${o.optional ? ' <em>(optional)</em>' : ''}</span>${located ? '<span class="has-marker" title="Has map marker">◆</span>' : ''}</label></li>`;
      })
      .join('')}</ul>
    <div class="qc-actions">
      <button data-act="plan" class="${inPlan ? 'planned' : ''}" title="${inPlan ? 'Remove from the raid plan' : 'Add to the raid plan for this map'}">${inPlan ? '✓ In raid plan' : '+ Plan'}</button>
      <button data-act="details" title="Pictures of the quest, its items, keys and rewards">🖼 Details</button>
      ${status === 'available' ? '<button data-act="start">Mark started</button>' : ''}
      ${t.wikiLink ? '<button data-act="wiki">Wiki</button>' : ''}
      <span class="spacer"></span>
      ${status === 'completed' ? '<span class="muted small">✓ Completed</span>' : '<button data-act="complete" class="mark-complete" title="Mark this whole quest as completed. You can undo it.">☐ Mark Complete</button>'}
    </div>
  </div>`;
  return html;
}

const stopButton = (n) => `<button class="stop-num" data-act="stop" data-n="${n}" title="Stop ${n} on your raid route: show it on the map">${n}</button>`;

/** For questCardHtml: the numbers of each quest's stops and steps, the same as the badges on the map. */
function planNumbers(route) {
  const stops = route && !route.scav ? route.stops : [];
  const byTask = Planner.stopNumbers(stops);
  const steps = Planner.stepNumbers(stops);
  return (t) => ({ stops: byTask.get(t.id), steps });
}

function renderHere() {
  const el = $('#here-list');
  if (!S.data || !S.mapId) {
    const failed = S.loadFailed && 'Could not load quest data from tarkov.dev. Check your connection: BlankEFT keeps trying.';
    el.innerHTML = `<p class="muted">${failed || 'Loading…'}</p>`;
    return;
  }
  const map = S.mapById.get(S.mapId);
  // With a search, every quest on this map is searched, whatever its status; without one,
  // just the ones you can work on now.
  const q = $('#here-search').value.trim().toLowerCase();
  const groups = q ? { started: [], available: [], locked: [], failed: [], completed: [] } : { started: [], available: [] };
  const matches = (t) =>
    !q ||
    t.name.toLowerCase().includes(q) ||
    t.trader.name.toLowerCase().includes(q) ||
    t.objectives.some((o) => objectiveOnMap(o, S.mapId) && String(o.description || '').toLowerCase().includes(q));
  for (const t of S.data.tasks) {
    const st = taskState(t.id);
    if (groups[st.status] && taskOnMap(t, S.mapId) && matches(t)) groups[st.status].push(t);
  }
  const found = Object.values(groups).reduce((n, g) => n + g.length, 0);
  const markerCount = markerEntries(S.mapId).length;
  let html = `<div class="here-head"><h2>${escapeHtml(map.name)}</h2><span class="muted small">${q ? `${found} quest${found === 1 ? '' : 's'} found` : `${markerCount} marker${markerCount === 1 ? '' : 's'} shown`}</span></div>`;
  const plan = getPlan();
  const planIds = new Set(plan.tasks);
  const numbers = planNumbers(plan.tasks.length ? currentRoute() : null);
  const cardOpts = (t) => ({ inPlan: planIds.has(t.id), ...numbers(t) });
  if (q && !found) html += `<p class="muted">No quests on ${escapeHtml(map.name)} match “${escapeHtml(q)}”.</p>`;
  for (const [status, tasks] of Object.entries(groups)) {
    if (q && !tasks.length) continue;
    tasks.sort((a, b) => a.trader.name.localeCompare(b.trader.name) || a.name.localeCompare(b.name));
    html += `<h3 class="group-title status-${status}">${STATUS_LABEL[status]} <span class="count">${tasks.length}</span></h3>`;
    if (!tasks.length) html += `<p class="muted small">No ${STATUS_LABEL[status].toLowerCase()} quests on this map.</p>`;
    // Active quests that can be done on most maps go in their own group at the bottom
    const anywhere = status === 'started' ? tasks.filter((t) => anyLocation(t, S.mapId)) : [];
    for (const t of tasks) if (!anywhere.includes(t)) html += questCardHtml(t, status, cardOpts(t));
    if (anywhere.length) {
      html += `<h4 class="group-sub status-${status}" title="Quests you can progress on almost any map">Any location <span class="count">${anywhere.length}</span></h4>`;
      for (const t of anywhere) html += questCardHtml(t, status, cardOpts(t));
    }
  }
  el.innerHTML = html;
}

const STATUS_ORDER = { started: 0, available: 1, failed: 2, locked: 3 };

// ------------------------------------------------------------------ item unlocks
// "Direct": finishing this quest lets you buy/barter items from a trader.
// "Later": quests further down this chain (not yet completed) unlock items.
const UNL = { data: null, states: null, children: null, memo: new Map() };

function unlockInfo(taskId) {
  if (UNL.data !== S.data) {
    UNL.data = S.data;
    UNL.children = new Map();
    const link = (parent, child) => {
      if (!UNL.children.has(parent)) UNL.children.set(parent, []);
      if (!UNL.children.get(parent).includes(child)) UNL.children.get(parent).push(child);
    };
    for (const t of S.data.tasks) {
      for (const r of t.taskRequirements) link(r.task, t.id);
      for (const o of t.objectives) if (o.task) link(o.task, t.id);
    }
    UNL.memo.clear();
  }
  if (UNL.states !== S.state.taskStates) {
    UNL.states = S.state.taskStates;
    UNL.memo.clear();
  }
  if (UNL.memo.has(taskId)) return UNL.memo.get(taskId);
  const t = S.taskById.get(taskId);
  const later = [];
  const seen = new Set([taskId]);
  let frontier = [taskId];
  for (let steps = 1; frontier.length && steps < 40; steps++) {
    const next = [];
    for (const id of frontier) {
      for (const child of UNL.children.get(id) || []) {
        if (seen.has(child)) continue;
        seen.add(child);
        next.push(child);
        const ct = S.taskById.get(child);
        if (ct?.unlocks?.length && taskState(child).status !== 'completed') later.push({ task: ct, steps });
      }
    }
    frontier = next;
  }
  const info = { direct: t?.unlocks || [], later, laterItems: new Set(later.flatMap((l) => l.task.unlocks.map((u) => u.id))).size };
  UNL.memo.set(taskId, info);
  return info;
}

function unlockLine(u) {
  return `${S.data.items?.[u.id]?.name || u.id} (${u.trader} LL${u.level}${u.kind === 'barter' ? ' barter' : ''})`;
}

// 🔑 after a quest's name when it needs a key. Hover (or focus) it to see the keys: see wireKeyPopover.
function keyGroups(t) {
  return (t.neededKeys || []).filter((nk) => nk.keys?.length);
}
/** Tag for quests BlankEFT adds itself because tarkov.dev doesn't have them (new and event quests). */
function extraTag(t) {
  if (!t.extra) return '';
  const what = t.extra.historical ? 'Past event' : t.extra.event ? 'Event' : 'New';
  const from = t.extra.source === 'wiki' ? 'its page on the Escape from Tarkov Wiki' : 'TarkovTracker’s data overlay';
  const tip = `${t.extra.historical ? 'An event quest from an event that has ended. ' : ''}tarkov.dev doesn't have this quest, so BlankEFT adds it from ${from}. Map locations may be missing: see the pictures in Details.`;
  return ` <span class="tag extra" title="${escapeHtml(tip)}">${what}</span>`;
}

function keyIcon(t) {
  if (!keyGroups(t).length) return '';
  return `<span class="key-icon" data-key-task="${t.id}" tabindex="0" aria-label="Needs a key">🔑</span>`;
}

function keyPopoverHtml(t) {
  // current map first, then the others, keys for "any map" last
  const rank = (nk) => (nk.map === S.mapId ? 0 : nk.map ? 1 : 2);
  const groups = [...keyGroups(t)].sort((a, b) => rank(a) - rank(b));
  return groups
    .map((nk) => {
      const where = nk.map ? S.mapById.get(nk.map)?.name || 'Other map' : 'Any map';
      const keys = nk.keys
        .map((id) => {
          const it = S.data.items?.[id] || { name: id };
          const img = it.image || it.iconLink;
          return `<div class="kp-key">${img ? `<img src="${escapeHtml(img)}" alt="">` : '<span class="kp-noimg">🔑</span>'}<span>${escapeHtml(it.name)}</span></div>`;
        })
        .join('');
      return `<div class="kp-group"><div class="kp-map">${escapeHtml(where)}${nk.keys.length > 1 ? ' <span class="muted">(any one)</span>' : ''}</div>${keys}</div>`;
    })
    .join('');
}

function wireKeyPopover() {
  const pop = document.createElement('div');
  pop.id = 'key-pop';
  pop.hidden = true;
  document.body.appendChild(pop);
  let current = null;
  // a redraw can take the icon away from under the pointer, and then no "mouse left" event comes
  const gone = new MutationObserver(() => {
    if (current && !current.isConnected) hide();
  });
  const show = (icon) => {
    const t = S.taskById.get(icon.dataset.keyTask);
    if (!t) return;
    current = icon;
    gone.observe(document.body, { childList: true, subtree: true });
    pop.innerHTML = `<div class="kp-title">🔑 Keys for ${escapeHtml(t.name)}</div>${keyPopoverHtml(t)}`;
    pop.hidden = false;
    const r = icon.getBoundingClientRect();
    const w = pop.offsetWidth;
    const h = pop.offsetHeight;
    let left = Math.min(window.innerWidth - w - 8, Math.max(8, r.left + r.width / 2 - w / 2));
    let top = r.bottom + 6;
    if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 6);
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;
  };
  const hide = (icon) => {
    if (icon && icon !== current) return;
    gone.disconnect();
    current = null;
    pop.hidden = true;
  };
  document.addEventListener('mouseover', (e) => {
    const icon = e.target.closest?.('.key-icon');
    if (icon && icon !== current) show(icon);
  });
  document.addEventListener('mouseout', (e) => {
    const icon = e.target.closest?.('.key-icon');
    if (icon && !icon.contains(e.relatedTarget)) hide(icon);
  });
  document.addEventListener('focusin', (e) => {
    if (e.target.classList?.contains('key-icon')) show(e.target);
  });
  document.addEventListener('focusout', (e) => {
    if (e.target.classList?.contains('key-icon')) hide(e.target);
  });
  // the icon sits inside clickable rows: don't let a click on it open or toggle anything
  document.addEventListener('click', (e) => {
    if (e.target.closest?.('.key-icon')) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);
  // re-rendered lists drop the icon from under the pointer
  document.addEventListener('scroll', () => hide(current), true);
}

function unlockBadges(t) {
  const u = unlockInfo(t.id);
  let html = '';
  if (u.direct.length) {
    const done = taskState(t.id).status === 'completed';
    const tip = `${done ? 'Already unlocked' : 'Completing this unlocks'}:\n${u.direct.map(unlockLine).join('\n')}`;
    html += `<span class="ub direct${done ? ' done' : ''}" title="${escapeHtml(tip)}">🔓 ${done ? 'Unlocked' : 'Unlocks'} ${u.direct.length}</span>`;
  }
  if (u.later.length) {
    const lines = u.later
      .slice(0, 12)
      .map((l) => `${l.task.name} (${l.steps} step${l.steps > 1 ? 's' : ''} later): ${l.task.unlocks.length} item${l.task.unlocks.length > 1 ? 's' : ''}`)
      .join('\n');
    const tip = `Leads to ${u.later.length} quest${u.later.length > 1 ? 's' : ''} that unlock ${u.laterItems} item${u.laterItems > 1 ? 's' : ''}:\n${lines}${u.later.length > 12 ? '\n…' : ''}`;
    html += `<span class="ub later" title="${escapeHtml(tip)}">⤳ ${u.later.length} later</span>`;
  }
  return html ? `<span class="ubs">${html}</span>` : '';
}

function completedWhen(st) {
  if (st.status !== 'completed') return '';
  if (!st.time) return ' · <span class="when">completed (inferred, no date)</span>';
  const d = new Date(st.time);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  const date = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) });
  return ` · <span class="when">completed ${date} ${d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}</span>`;
}

function renderQuestList() {
  if (!S.data) return;
  const q = $('#quest-search').value.trim().toLowerCase();
  const sf = $('#quest-status-filter').value;
  const uf = $('#quest-unlock-filter').value;
  const counts = {};
  const rows = [];
  for (const t of S.data.tasks) {
    const st = taskState(t.id);
    counts[st.status] = (counts[st.status] || 0) + 1;
    if (sf && st.status !== sf) continue;
    if (uf) {
      const u = unlockInfo(t.id);
      if (uf === 'direct' && !u.direct.length) continue;
      if (uf === 'later' && !u.later.length) continue;
      if (uf === 'either' && !u.direct.length && !u.later.length) continue;
    }
    if (q && !t.name.toLowerCase().includes(q) && !t.trader.name.toLowerCase().includes(q)) continue;
    rows.push([t, st]);
  }
  const sort = S.state.settings.questSort || 'recent';
  $('#quest-sort').value = sort;
  const byTrader = (a, b) => a[0].trader.name.localeCompare(b[0].trader.name) || a[0].minPlayerLevel - b[0].minPlayerLevel || a[0].name.localeCompare(b[0].name);
  // Completed quests with a date first (newest or oldest), then completed ones with no date
  // (inferred), then everything else: active, available, failed, locked.
  const group = (st) => (st.status === 'completed' ? (st.time ? 0 : 1) : 2 + (STATUS_ORDER[st.status] ?? 9));
  if (sort === 'name') rows.sort((a, b) => a[0].name.localeCompare(b[0].name));
  else if (sort === 'trader') rows.sort(byTrader);
  else {
    const dir = sort === 'oldest' ? 1 : -1;
    rows.sort((a, b) => group(a[1]) - group(b[1]) || (group(a[1]) === 0 ? dir * (a[1].time - b[1].time) : 0) || byTrader(a, b));
  }
  // one badge per status that has quests; click one to show just those (again to show all)
  $('#quest-counts').innerHTML = Object.entries(STATUS_LABEL)
    .filter(([k]) => counts[k] > 0)
    .map(([k, label]) => `<button class="chip count-badge status-${k}${sf === k ? ' on' : ''}" data-status="${k}" title="${sf === k ? 'Show every status' : `Show only ${label.toLowerCase()} quests`}">${label} <b>${counts[k]}</b></button>`)
    .join('');
  const manual = (st) => manualChoice(st) || 'auto';
  $('#quest-list').innerHTML = rows
    .map(([t, st]) => {
      const mapName = t.mapId ? S.mapById.get(t.mapId)?.name : '';
      return `<div class="quest-row" data-task="${t.id}">
        <div class="qr-main">
          <div class="qr-name"><a href="#" data-details title="Show pictures, items and rewards">${escapeHtml(t.name)}</a>${extraTag(t)}${keyIcon(t)}${t.kappaRequired ? ' <span class="tag" title="Required for Kappa">K</span>' : ''}</div>
          <div class="qr-sub muted small">${escapeHtml(t.trader.name)} · lvl ${t.minPlayerLevel}${mapName ? ` · ${escapeHtml(mapName)}` : ''}${completedWhen(st)}</div>
          ${unlockBadges(t)}
        </div>
        <div class="qr-status">${statusChip(st)}
        <select data-act="set" title="Override the detected status">
          <option value="auto" ${manual(st) === 'auto' ? 'selected' : ''}>Auto</option>
          <option value="completed" ${manual(st) === 'completed' ? 'selected' : ''}>Completed</option>
          <option value="started" ${manual(st) === 'started' ? 'selected' : ''}>Active</option>
          <option value="failed" ${manual(st) === 'failed' ? 'selected' : ''}>Failed</option>
          <option value="none" ${manual(st) === 'none' ? 'selected' : ''}>Not started</option>
        </select></div>
      </div>`;
    })
    .join('');
}

function renderSettings() {
  const el = $('#tab-settings');
  if (deferWhileTyping(el)) return;
  // what you've picked in the Wipe box but not used yet
  const wipeKey = (i) => i.dataset.wipeMode || i.id;
  const wipe = el.dataset.mode === S.state.mode ? new Map([...el.querySelectorAll('.wipe-box input')].map((i) => [wipeKey(i), i.type === 'checkbox' ? i.checked : i.value])) : new Map();
  drawSettings();
  el.dataset.mode = S.state.mode;
  for (const i of el.querySelectorAll('.wipe-box input')) {
    if (!wipe.has(wipeKey(i))) continue;
    if (i.type === 'checkbox') i.checked = wipe.get(wipeKey(i));
    else i.value = wipe.get(wipeKey(i));
  }
}

function drawSettings() {
  const st = S.state;
  const p = st.profile;
  const latestPrestige = p.prestiges.length && !p.ignorePrestige ? p.prestiges[p.prestiges.length - 1] : 0;
  const sinceWhy = !p.effectiveSince ? 'No wipe or prestige set' : latestPrestige >= (p.since || 0) ? 'Your latest prestige' : p.sinceReason === 'wipe' ? 'The wipe you set' : 'The date you set';
  const byMode = Object.entries(st.sessions.byMode)
    .map(([m, n]) => `${escapeHtml(st.modes.find((x) => x.id === m)?.label || m)}: ${n}`)
    .join(' · ');
  $('#tab-settings').innerHTML = `
    <h3>${escapeHtml(st.modeLabel)} profile</h3>
    <p class="muted small">PvE, PvP and PvP Season each keep their own quest progress and prestige. Switch modes from <b>Mode</b> in the top bar.</p>
    <div class="callout">
      <div><b>Counting quest progress from:</b> ${p.effectiveSince ? escapeHtml(new Date(p.effectiveSince).toLocaleString()) : 'the beginning of your logs'}</div>
      <div class="muted small">${sinceWhy}. ${p.countedEventCount} of ${p.logEventCount} quest events from the logs count.</div>
    </div>

    <h4>Prestige</h4>
    <label class="row">Prestige level (0–6)
      <select id="set-prestige">
        ${[0, 1, 2, 3, 4, 5, 6].map((n) => `<option value="${n}" ${p.prestigeLevel === n ? 'selected' : ''}>${n}</option>`).join('')}
      </select>
    </label>
    <p class="muted small">${
      p.prestiges.length
        ? `Prestige${p.prestiges.length > 1 ? 's' : ''} found in your logs: ${p.prestiges.map((t) => escapeHtml(new Date(t).toLocaleString())).join(', ')}.`
        : 'No prestige found in your logs for this mode.'
    } ${p.prestigeManual ? `You set level ${p.prestigeManual.level} on ${escapeHtml(new Date(p.prestigeManual.time).toLocaleDateString())}. Prestiges detected after that add to it.` : 'The level counts prestiges seen in your logs. Set it here if you prestiged before your logs start.'} Each prestige resets quest progress, so only quests after your latest prestige count.</p>
    ${p.prestiges.length ? `<label class="row check"><input type="checkbox" id="set-ignore-prestige" ${p.ignorePrestige ? 'checked' : ''}/> Don't reset progress at the detected prestige</label>` : ''}

    <h4>Wipe</h4>
    <p class="muted small">When Battlestate wipes the game, start fresh here. Quest progress before the wipe date stops counting, and your manual marks and raid plans are cleared. Game files and logs are never touched.</p>
    <div class="wipe-box">
      <div class="wipe-modes">${st.modes
        .map((m) => `<label class="row check"><input type="checkbox" data-wipe-mode="${m.id}" ${m.id === st.mode ? 'checked' : ''}/> ${escapeHtml(m.label)}</label>`)
        .join('')}</div>
      <label class="row">Wipe date
        <input type="date" id="wipe-date" value="${new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10)}" />
      </label>
      <label class="row check"><input type="checkbox" id="wipe-prestige" checked /> Also reset prestige to 0</label>
      <button id="wipe-btn" class="danger">Wipe progress…</button>
    </div>
    ${p.since ? `<button id="unwipe-btn" class="small-btn">Undo wipe/date for ${escapeHtml(st.modeLabel)} (count all logs again)</button>` : ''}

    <h4>Quest filters</h4>
    <label class="row">Your level (hides quests you can't take yet)
      <input type="number" id="set-level" min="1" max="79" value="${p.level || ''}" placeholder="any" />
    </label>
    <label class="row">Faction
      <select id="set-faction">
        <option value="">Any</option>
        <option value="USEC" ${p.faction === 'USEC' ? 'selected' : ''}>USEC</option>
        <option value="BEAR" ${p.faction === 'BEAR' ? 'selected' : ''}>BEAR</option>
      </select>
    </label>
    <label class="row check"><input type="checkbox" id="set-follow" ${st.settings.followRaidMap ? 'checked' : ''}/> Switch the map automatically when you load into a raid</label>
    <label class="row check"><input type="checkbox" id="set-follow-floor" ${st.settings.followFloor ? 'checked' : ''}/> Switch to the floor you're on when you take a screenshot</label>

    <h3>Game files</h3>
    <div class="kv"><span>Logs folder</span><code>${escapeHtml(st.logsDir || 'not found')}</code></div>
    <button id="pick-logs">Change…</button>
    <div class="kv"><span>Screenshots folder</span><code>${escapeHtml(st.screenshotsDir || 'not found')}</code></div>
    <button id="pick-shots">Change…</button>
    <p class="muted small">Sessions read: ${st.sessions.total}${byMode ? ` (${byMode})` : ''}${st.sessions.first ? ` since ${new Date(st.sessions.first).toLocaleDateString()}` : ''}. Quest events remembered for this profile: ${p.logEventCount}. Manual overrides: ${p.manualCount}.</p>
    <p class="muted small">Tip: press your in-game screenshot key during a raid and your position and facing show up on the map.</p>

    <h3>Data</h3>
    <p class="muted small">Quests, maps and positions come from <a href="#" data-link="https://tarkov.dev">tarkov.dev</a> (${escapeHtml(S.dataMode || '')} data)${st.dataError ? ` — <span class="err">${escapeHtml(st.dataError)}</span>` : ''}.${S.data?.fetchedAt ? ` Last updated ${escapeHtml(new Date(S.data.fetchedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }))}. It updates by itself every 6 hours, but not during a raid.` : ''}</p>
    <p class="muted small">Story chapters and quests tarkov.dev doesn't have yet come from TarkovTracker's <a href="#" data-link="https://github.com/miwidot/stammtisch-tracker-overlay">tarkov-data-overlay</a> (MIT) and the <a href="#" data-link="https://escapefromtarkov.fandom.com">Escape from Tarkov Wiki</a>, which also supplies the pictures (CC BY-SA).</p>
    <button id="refresh-data">Refresh quest data</button>
    <button id="reset-manual" class="danger">Clear my manual changes</button>
  `;
}

// ------------------------------------------------------------------ views (Map / Ammo / Gunsmith / Bosses)
let currentView = 'map';
async function showView(name) {
  currentView = name;
  for (const b of document.querySelectorAll('#view-seg button')) b.classList.toggle('active', b.dataset.view === name);
  document.body.dataset.view = name;
  $('#body').hidden = name !== 'map';
  $('#view-ammo').hidden = name !== 'ammo';
  $('#view-guns').hidden = name !== 'guns';
  $('#view-bosses').hidden = name !== 'bosses';
  $('#view-keys').hidden = name !== 'keys';
  $('#view-story').hidden = name !== 'story';
  if (name === 'map') {
    mapView.resized();
    return;
  }
  if (name === 'bosses' || name === 'keys' || name === 'story') {
    ({ bosses: BossesView, keys: KeysView, story: StoryView })[name].render();
    return;
  }
  renderArmoryView();
  if (!AV.armory || AV.dataMode !== S.state.dataMode) {
    try {
      await ArmoryViews.ensureArmory();
    } catch (err) {
      toast(`Could not load weapon data: ${err.message || err}`, 'error');
    }
    renderArmoryView();
  }
}
window.showView = showView;

function renderArmoryView() {
  if (currentView === 'bosses') BossesView.render();
  if (currentView === 'keys') KeysView.render();
  if (currentView === 'story') StoryView.render();
  if (['map', 'bosses', 'keys', 'story'].includes(currentView)) return;
  if (deferWhileTyping($(`#view-${currentView}`))) return;
  if (AV.armory && AV.dataMode !== S.state.dataMode && !AV.loading) {
    // switched between PvE and PvP data: reload, then draw again
    ArmoryViews.ensureArmory().then(renderArmoryView, (err) => toast(`Could not load weapon data: ${err.message || err}`, 'error'));
  }
  if (currentView === 'ammo') ArmoryViews.renderAmmo();
  if (currentView === 'guns') ArmoryViews.renderGuns();
}

function renderAll() {
  renderArmoryView();
  renderTopbar();
  renderMarkers();
  renderPosition();
  renderHere();
  renderPlan();
  renderCompact();
  renderQuestList();
  renderSettings();
}

// ------------------------------------------------------------------ raid plan tab
/** "About N m …" for a route: the walking path's length when Walking paths is on and it's drawn. */
function routeLenText(route) {
  const walk = S.state.settings.walkPaths && shownFilter() === 'plan' ? mapView.walkMeters : null;
  if (walk != null) return `🥾 About ${walk} m walking (${route.length} m in straight lines). Paths follow the map's roads and avoid water, fences, rocks and danger zones; inside buildings they're rough.`;
  if (S.state.settings.walkPaths && shownFilter() === 'plan' && mapView.walk?.status === 'none') return `About ${route.length} m in straight lines (no walking paths on this map: it has no vector map art).`;
  return `About ${route.length} m in straight lines. Real paths around walls and buildings will be longer.`;
}

function itemHtml(id) {
  const it = S.data.items?.[id] || { name: id };
  const img = it.iconLink ? `<img src="${escapeHtml(it.iconLink)}" alt="" loading="lazy">` : '';
  return `<span class="item" title="${escapeHtml(it.name)}">${img}<span>${escapeHtml(it.shortName && it.name.length > 38 ? it.shortName : it.name)}</span></span>`;
}

function altsHtml(alts, max = 4) {
  const shown = alts.slice(0, max).map(itemHtml).join('<span class="or">or</span>');
  const more = alts.length > max ? `<span class="more" title="${escapeHtml(alts.slice(max).map((id) => S.data.items?.[id]?.name || id).join('\n'))}">+${alts.length - max} more</span>` : '';
  return shown + more;
}

/** Redraw the plan tab. The quest / loot picker stays open while you tick things in it. */
function setPlanHtml(el, plan, html) {
  const key = `${S.mapId}|${plan.type}`;
  const open = el.dataset.picker === key && el.querySelector('.plan-pick')?.open;
  el.innerHTML = html;
  el.dataset.picker = key;
  if (open) el.querySelector('.plan-pick').open = true;
}

/** Under the title: which other versions of the map use this plan too. */
const sharedNote = () => {
  const others = otherVersions().map((m) => escapeHtml(m.name));
  return others.length ? `<p class="muted small shared-note">Also used for ${others.join(' and ')}.</p>` : '';
};

/** The extract you picked isn't on this version of the map. */
const extractNote = (name, map) =>
  name && !map.extracts.some((e) => e.name === name) ? `<div class="small muted">Your extract, ${escapeHtml(name)}, isn't on ${escapeHtml(map.name)}. Pick one here to change it.</div>` : '';

function planTypeSeg(plan) {
  return sharedNote() + `<div class="seg plan-type" title="Plan a PMC raid around your quests, or a Scav run around loot">
    <button data-plan-type="pmc" class="${isScav(plan) ? '' : 'active'}">PMC raid</button>
    <button data-plan-type="scav" class="${isScav(plan) ? 'active' : ''}">Scav run</button>
  </div>`;
}

function renderScavPlan(el, map, plan) {
  const sp = scavPlan(plan);
  const route = currentRoute();
  const counts = {};
  for (const l of map.loot || []) counts[l.c] = (counts[l.c] || 0) + 1;
  const cats = Loot.LOOT_CATS.filter((c) => counts[c.id])
    .map((c) => `<label class="pick loot-cat" title="${escapeHtml(c.hint)}"><input type="checkbox" data-loot-cat="${c.id}" ${sp.cats.includes(c.id) ? 'checked' : ''}/> <span class="lg-dot" style="background:${c.color}"></span><span>${c.icon} ${escapeHtml(c.label)}</span><span class="count">${counts[c.id]}</span></label>`)
    .join('');
  const extracts = map.extracts.filter((e) => e.faction !== 'pmc');
  const pos = S.state.position && S.state.position.map === S.mapId ? S.state.position : null;
  const near = pos ? Planner.nearestSpawn(map.scavSpawns, pos) : null;
  const sizes = Object.entries(Loot.ROUTE_SIZES)
    .map(([k, v]) => `<button data-scav-size="${k}" class="${!sp.picks && sp.size === k ? 'active' : ''}" title="About ${v.budget} m, up to ${v.maxStops} stops">${v.label}</button>`)
    .join('');
  const picked = new Set(route.picked);

  let html = `<div class="here-head"><h2>Scav run · ${escapeHtml(map.name)}</h2>${plan.scav ? '<button id="plan-clear" class="small-btn">Reset</button>' : ''}</div>
  ${planTypeSeg(plan)}
  <details class="plan-pick" ${sp.cats.length ? '' : 'open'}>
    <summary>Look for <span class="count">${sp.cats.length} of ${Loot.LOOT_CATS.filter((c) => counts[c.id]).length} kinds</span></summary>
    ${cats || '<p class="muted small">No loot data for this map.</p>'}
  </details>`;
  if (!sp.cats.length) {
    setPlanHtml(el, plan, html + '<p class="muted">Tick what you want to loot. The app finds the rooms and buildings with the most of it and plans a route through them.</p>');
    return;
  }
  html += `<h3>Route</h3>
  <div class="route-ends">
    <div><span class="badge start">S</span> ${route.startLabel ? escapeHtml(route.startLabel) : '<span class="muted">No start set: starts at stop 1</span>'}
      <div class="btns">
        <button id="plan-pick-spawn" class="small-btn">Pick Scav spawn on map</button>
        ${pos && near ? '<button id="plan-snap-spawn" class="small-btn">Use spawn nearest me</button>' : ''}
        ${sp.start ? '<button id="plan-clear-start" class="small-btn">Clear</button>' : ''}
      </div>
    </div>
    <div><span class="badge end">E</span>
      <select id="plan-extract"><option value="">No extract chosen</option>${extracts
        .map((e) => `<option value="${escapeHtml(e.name)}" ${sp.extract === e.name ? 'selected' : ''}>${escapeHtml(e.name)}${e.faction === 'shared' ? ' (shared)' : ''}</option>`)
        .join('')}</select>${extractNote(sp.extract, map)}
    </div>
  </div>
  <div class="scav-size"><span class="muted small">Route</span><div class="seg">${sizes}</div>${sp.picks ? '<button id="scav-auto" class="small-btn" title="Throw away your picks and let the app choose the stops">↺ Pick for me</button>' : ''}</div>
  <ol class="route">${route.stops
    .map(
      (s, i) => `<li data-stop="${i}"><span class="num">${i + 1}</span><div><b>${escapeHtml(s.hotspot.name)}</b><div class="small">${escapeHtml(Loot.hotspotSummary(s.hotspot))}</div></div><button class="icon-btn" data-looted="${s.id}" title="Mark as looted: drops it from the route for this raid">✓</button></li>`
    )
    .join('')}</ol>
  ${route.stops.length ? `<p class="muted small"><span id="route-len">${routeLenText(route)}</span> ${sp.picks ? 'Stops picked by you.' : 'Stops picked for the most loot per metre walked.'}</p>` : '<p class="muted small">No stops yet. Tick spots below, or click + badges on the map.</p>'}
  ${route.looted.length ? `<p class="small">✓ Looted: ${route.looted.map((h) => escapeHtml(h.name)).join(', ')} <button id="scav-unloot" class="small-btn">Undo</button></p>` : ''}
  <p class="muted small">${route.startLive ? '📍 Following you: the route re-plans each time you take a screenshot.' : 'In raid, take a screenshot and the route re-plans from where you are.'}</p>
  <button id="plan-fit" class="small-btn">Show whole route</button>
  <h3>Loot spots</h3>
  <p class="muted small">Best first. Tick to add to the route, or click + on the map.</p>
  ${route.hotspots
    .map(
      (h) => `<label class="pick hotspot"><input type="checkbox" data-hotspot="${h.id}" ${picked.has(h.id) ? 'checked' : ''}/> <span><b>${escapeHtml(h.name)}</b><span class="small muted"> · ${escapeHtml(Loot.hotspotSummary(h, 3))}</span></span><button class="icon-btn" data-fly="${h.id}" title="Show on map">⌖</button></label>`
    )
    .join('') || '<p class="muted small">Nothing of those kinds on this map.</p>'}
  <p class="muted small">Containers are fixed spots, but what's inside is random. tarkov.dev's loose-loot data doesn't include guns, armor or ammo, so weapon boxes, ammo boxes and bodies are the reliable places for them. Scav extracts change from raid to raid: check yours in game (double-tap O).</p>`;
  setPlanHtml(el, plan, html);
}

// Number on the Raid plan tab: quests planned for the map you're looking at (hidden when none).
function renderPlanCount() {
  const badge = $('#plan-count');
  const n = S.data && S.mapId && !isScav() ? plannedTasks().length : 0;
  badge.textContent = n;
  badge.hidden = !n;
  badge.title = `${n} quest${n === 1 ? '' : 's'} in this map's raid plan`;
}

function renderPlan() {
  const el = $('#tab-plan');
  renderPlanCount();
  if (!S.data || !S.mapId) return;
  const map = S.mapById.get(S.mapId);
  const plan = getPlan();
  if (isScav(plan)) return renderScavPlan(el, map, plan);
  const route = currentRoute();
  const tasks = plannedTasks();
  const loadout = Planner.buildLoadout(tasks, S.mapId, S.state.objectivesDone || {});
  const options = { started: [], available: [] };
  for (const t of S.data.tasks) {
    const st = taskState(t.id).status;
    if (options[st] && taskOnMap(t, S.mapId)) options[st].push(t);
  }
  const pick = (list) =>
    list
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((t) => `<label class="pick"><input type="checkbox" data-plan-task="${t.id}" ${plan.tasks.includes(t.id) ? 'checked' : ''}/> <span>${escapeHtml(t.name)}${keyIcon(t)}</span><button class="icon-btn" data-details-task="${t.id}" title="Details and pictures">🖼</button>${unlockBadges(t)}<span class="trader">${escapeHtml(t.trader.name)}</span></label>`)
      .join('') || '<p class="muted small">None on this map.</p>';
  const extracts = map.extracts.filter((e) => e.faction !== 'scav');
  const pos = S.state.position && S.state.position.map === S.mapId ? S.state.position : null;
  const near = pos ? Planner.nearestSpawn(map.pmcSpawns, pos) : null;
  const numbers = planNumbers(route);
  const elsewhere = allPlanned()
    .map((t) => ({ t, on: onlyOnVersion(t) }))
    .filter((x) => x.on)
    .map(({ t, on }) => `<li><b>${escapeHtml(t.name)}</b> <span class="muted">only on ${escapeHtml(on.name)}</span> <button class="icon-btn" data-unplan="${t.id}" title="Remove from the raid plan">✕</button></li>`)
    .join('');
  const elsewhereHtml = elsewhere ? `<h4>Planned, but not on this version of the map</h4><ul class="anywhere">${elsewhere}</ul>` : '';

  let html = `<div class="here-head"><h2>Raid plan · ${escapeHtml(map.name)}</h2>${plan.tasks.length ? '<button id="plan-clear" class="small-btn">Clear</button>' : ''}</div>
  ${planTypeSeg(plan)}
  <details class="plan-pick" ${tasks.length ? '' : 'open'}>
    <summary>Quests for this raid <span class="count">${tasks.length} selected</span></summary>
    <h4 class="status-started">Active</h4>${pick(options.started)}
    <h4 class="status-available">Available</h4>${pick(options.available)}
  </details>`;

  if (!tasks.length) {
    setPlanHtml(el, plan, html + elsewhereHtml + '<p class="muted">Tick the quests you want to do this raid. The map then shows only those quests, the route between them, and what to bring.</p>');
    return;
  }

  html += `<h3>Route</h3>
  <div class="route-ends">
    <div><span class="badge start">S</span> ${route.startLabel ? escapeHtml(route.startLabel) : '<span class="muted">No start set: starts at stop 1</span>'}
      <div class="btns">
        <button id="plan-pick-spawn" class="small-btn">Pick spawn on map</button>
        ${pos && near ? '<button id="plan-snap-spawn" class="small-btn">Use spawn nearest me</button>' : ''}
        ${plan.start ? '<button id="plan-clear-start" class="small-btn">Clear</button>' : ''}
      </div>
    </div>
    <div><span class="badge end">E</span>
      <select id="plan-extract"><option value="">No extract chosen</option>${extracts
        .map((e) => `<option value="${escapeHtml(e.name)}" ${plan.extract === e.name ? 'selected' : ''}>${escapeHtml(e.name)}${e.faction === 'shared' ? ' (shared)' : ''}</option>`)
        .join('')}</select>${extractNote(plan.extract, map)}
    </div>
  </div>
  <ol class="route">${route.stops
    .map((s, i) => `<li data-stop="${i}" data-task="${s.task.id}" data-step="${s.objective.id}" title="Show on the map"><span class="num">${i + 1}</span><div class="stop-body"><b>${escapeHtml(s.task.name)}</b>${keyIcon(s.task)}<div class="small">${escapeHtml(s.objective.description)}</div></div><button class="icon-btn stop-details" data-details-task="${s.task.id}" title="Details and pictures">🖼</button></li>`)
    .join('')}</ol>
  ${route.stops.length ? `<p class="muted small" id="route-len">${routeLenText(route)}</p>` : ''}
  <p class="muted small">${route.startLive ? '📍 Following you: the route re-plans each time you take a screenshot.' : 'In raid, take a screenshot and the route re-plans from where you are.'}</p>
  ${route.anywhere.length ? `<h4>Anywhere on this map</h4><ul class="anywhere">${route.anywhere.map((a) => `<li><b>${escapeHtml(a.task.name)}</b>${keyIcon(a.task)}: ${escapeHtml(a.objective.description)}</li>`).join('')}</ul>` : ''}
  ${elsewhereHtml}
  <button id="plan-fit" class="small-btn">Show whole route</button>
  <h3>Quests in this plan <span class="count">${tasks.length}</span></h3>
  <div class="plan-cards">${tasks.map((t) => questCardHtml(t, taskState(t.id).status, { inPlan: true, ...numbers(t) })).join('')}</div>`;

  html += '<h3>Bring into the raid</h3>';
  const none = !loadout.keys.length && !loadout.bring.length && !loadout.gear.length && !loadout.questItems.length;
  if (none) html += '<p class="muted small">Nothing special: no keys, plant items or gear requirements for these quests.</p>';
  if (loadout.keys.length) {
    html += `<h4>Keys</h4>${loadout.keys.map((k) => `<div class="need">${altsHtml(k.alts)}<div class="why">${escapeHtml(k.reasons.join(', '))}</div></div>`).join('')}`;
  }
  if (loadout.bring.length) {
    html += `<h4>Items to use or plant</h4>${loadout.bring.map((b) => `<div class="need"><span class="qty">×${b.count}</span>${altsHtml(b.alts)}<div class="why">${escapeHtml(b.reasons.join(', '))}</div></div>`).join('')}`;
  }
  if (loadout.gear.length) {
    html += `<h4>Weapon / gear requirements</h4>${loadout.gear
      .map((g) => `<div class="need"><span class="lbl">${escapeHtml(g.label)}</span>${g.alts.map((a) => altsHtml(a, 3)).join('<span class="or">or</span>')}<div class="why">${escapeHtml(g.task.name)}: ${escapeHtml(g.objective.description)}</div></div>`)
      .join('')}`;
  }
  if (loadout.questItems.length) {
    html += `<h4>Quest items you should be carrying</h4>${loadout.questItems.map((q) => `<div class="need"><span class="item">${q.item.iconLink ? `<img src="${escapeHtml(q.item.iconLink)}" alt="">` : ''}<span>${escapeHtml(q.item.name)}</span></span><div class="why">${escapeHtml(q.task.name)}</div></div>`).join('')}`;
  }
  if (loadout.findInRaid.length) {
    html += `<h4>Look out for (found in raid)</h4>${loadout.findInRaid.map((f) => `<div class="need"><span class="qty">×${f.count}</span>${altsHtml(f.alts, 3)}<div class="why">${escapeHtml(f.task.name)}</div></div>`).join('')}`;
  }
  html += '<p class="muted small">Requirements come from tarkov.dev, which is built from the same game data as the wiki. Use each quest\'s Wiki link to double-check.</p>';
  setPlanHtml(el, plan, html);
}

function wirePlan() {
  const el = $('#tab-plan');
  el.addEventListener('change', async (e) => {
    const t = e.target;
    if (t.dataset.planTask) await togglePlanned(t.dataset.planTask);
    if (t.id === 'plan-extract') await (isScav() ? saveScav({ extract: t.value || null }) : savePlan({ extract: t.value || null }));
    if (t.dataset.lootCat) {
      const cats = [...el.querySelectorAll('[data-loot-cat]:checked')].map((c) => c.dataset.lootCat);
      await saveScav({ cats, picks: null }); // hotspots change with the categories, so re-pick
    }
    if (t.dataset.hotspot) await toggleHotspot(t.dataset.hotspot);
  });
  el.addEventListener('click', async (e) => {
    const t = e.target.closest('button, li[data-stop]');
    if (!t || t.dataset.act) return; // quest card buttons are handled by wireQuestCards
    if (t.dataset.detailsTask) {
      e.preventDefault();
      return QuestDetails.open(t.dataset.detailsTask);
    }
    if (t.dataset.unplan) return togglePlanned(t.dataset.unplan);
    const scav = isScav();
    if (t.dataset.planType) {
      if (t.dataset.planType === getPlan().type) return;
      await savePlan({ type: t.dataset.planType });
      if (t.dataset.planType === 'scav' && S.state.settings.markerFilter !== 'plan') await window.tqm.setSettings({ markerFilter: 'plan' });
      return;
    }
    if (t.dataset.scavSize) return saveScav({ size: t.dataset.scavSize, picks: null });
    if (t.id === 'scav-auto') return saveScav({ picks: null });
    if (t.dataset.looted) {
      e.stopPropagation();
      lootedSet().add(t.dataset.looted);
      renderMarkers();
      return renderPlan();
    }
    if (t.id === 'scav-unloot') {
      lootedSet().clear();
      renderMarkers();
      return renderPlan();
    }
    if (t.dataset.fly) {
      e.preventDefault();
      const h = currentRoute().hotspots.find((x) => x.id === t.dataset.fly);
      if (h) mapView.flyTo(h.position);
      return;
    }
    if (t.id === 'plan-clear') await window.tqm.setPlan(planKey(S.mapId), { ...getPlan(), ...(scav ? { scav: null } : { tasks: [], start: null, extract: null }) }); // the other kind of plan is kept
    if (t.id === 'plan-clear-start') await (scav ? saveScav({ start: null }) : savePlan({ start: null }));
    if (t.id === 'plan-fit') mapView.fitRoute(currentRoute());
    if (t.id === 'plan-pick-spawn') {
      if (!S.state.settings.showSpawns) await window.tqm.setSettings({ showSpawns: true });
      toast(`Click a ${scav ? 'Scav' : 'PMC'} spawn (small ${scav ? 'green' : 'white'} dot) on the map`);
    }
    if (t.id === 'plan-snap-spawn') {
      const near = Planner.nearestSpawn(S.mapById.get(S.mapId)[scav ? 'scavSpawns' : 'pmcSpawns'], S.state.position);
      const start = near ? { ...near.spawn.position, label: `${scav ? 'Scav' : 'PMC'} spawn nearest you (${Math.round(near.distance)} m away)` } : null;
      if (start) await (scav ? saveScav({ start }) : savePlan({ start }));
    }
    if (t.dataset.stop !== undefined) showStop(Number(t.dataset.stop) + 1);
  });
}

// ------------------------------------------------------------------ compact window
/** The list under the map in the Compact window: the route's stops, next one first. */
function renderCompact() {
  if (!S.compact || !S.data || !S.mapId) return;
  $('#compact-map').textContent = S.mapById.get(S.mapId)?.name || '';
  const el = $('#compact-next');
  const top = el.scrollTop;
  const route = currentRoute();
  const row = (num, attrs, title, text, end = '') => `<li ${attrs}>${num}<div class="stop-body"><b>${escapeHtml(title)}</b><div class="small">${escapeHtml(text)}</div></div>${end}</li>`;
  const tick = (o) => `<input type="checkbox" data-obj="${o.id}" title="Done: takes it off the route">`;
  let rows;
  if (route.scav) rows = route.stops.map((s, i) => row(stopButton(i + 1), '', s.hotspot.name, Loot.hotspotSummary(s.hotspot), `<button class="icon-btn" data-looted="${s.id}" title="Mark as looted: drops it from the route for this raid">✓</button>`));
  else {
    rows = [
      ...route.stops.map((s, i) => row(stopButton(i + 1), `data-task="${s.task.id}" data-step="${s.objective.id}"`, s.task.name, s.objective.description, tick(s.objective))),
      ...route.anywhere.map((a) => row('<span class="stop-any" title="Anywhere on this map">•</span>', '', a.task.name, a.objective.description, tick(a.objective))),
    ];
  }
  const empty = route.scav || plannedTasks().length ? 'No stops left on this route.' : 'No raid plan for this map yet. Go to Full view and pick quests in the Raid plan tab.';
  el.innerHTML = rows.length ? `<ol class="route">${rows.join('')}</ol>` : `<p class="muted small">${empty}</p>`;
  el.scrollTop = top;
}

/** Shrink to (or leave) a small always-on-top window: the map and your next stops. */
async function setCompact(on) {
  if (S.compact === on) return;
  if (on) await showView('map');
  const back = S.fullMapView;
  S.fullMapView = on ? mapView.viewpoint() : null;
  S.compact = on;
  document.body.classList.toggle('compact', on);
  await window.tqm.setCompact(on);
  renderAll();
  // once the window has its new size: go to you (in a raid) or your route, or back to where the map was
  setTimeout(() => {
    mapView.resized();
    if (!on) {
      mapView.goTo(back);
      mapView.setSmall(false);
      return;
    }
    mapView.setSmall(true);
    const p = S.state.position;
    if (inRaid() && p?.map === S.mapId) mapView.focusPosition(p);
    else mapView.fitRoute(currentRoute()) || mapView.fitAll();
  }, 300);
}

function wireCompact() {
  $('#compact-on').addEventListener('click', () => setCompact(true));
  $('#compact-off').addEventListener('click', () => setCompact(false));
  $('#compact-floor').addEventListener('change', (e) => showFloor(e.target.value));
  const el = $('#compact-next');
  el.addEventListener('click', (e) => {
    const looted = e.target.closest('[data-looted]');
    const n = e.target.closest('li')?.querySelector('.stop-num')?.dataset.n;
    if (looted) {
      lootedSet().add(looted.dataset.looted);
      renderAll();
    } else if (n && !e.target.matches('input')) showStop(Number(n));
  });
  el.addEventListener('change', async (e) => {
    const id = e.target.dataset.obj;
    if (!id) return;
    await window.tqm.setObjective(id, true);
    toast('Step done', 'ok', { label: 'Undo', onClick: () => window.tqm.setObjective(id, false) });
  });
}

// ------------------------------------------------------------------ popup
function buildPopup(e) {
  const el = document.createElement('div');
  const st = taskState(e.task.id);
  el.innerHTML = `
    <div class="pp-head"><strong>${escapeHtml(e.task.name)}</strong> ${statusChip(st)}</div>
    <div class="muted small">${escapeHtml(e.task.trader.name)} · lvl ${e.task.minPlayerLevel}${e.floor ? ` · <b>${escapeHtml(e.floor)}</b>` : ''}</div>
    <div class="pp-unlocks">${unlockBadges(e.task)}</div>
    <p class="pp-obj">${escapeHtml(e.objective.description)}</p>
    ${e.questItem ? `<div class="pp-item">${e.questItem.iconLink ? `<img src="${escapeHtml(e.questItem.iconLink)}" alt="">` : ''}<span>${escapeHtml(e.questItem.name)}</span></div>` : ''}
    <div class="pp-actions">
      <button data-act="obj">Objective done</button>
      <button data-act="details">🖼 Details</button>
      ${e.task.wikiLink ? '<button data-act="wiki">Wiki</button>' : ''}
      <span class="spacer"></span>
      <button data-act="complete" class="mark-complete" title="Mark this whole quest as completed. You can undo it.">☐ Mark Complete</button>
    </div>`;
  el.addEventListener('click', async (ev) => {
    const act = ev.target.closest('button')?.dataset.act;
    if (act === 'obj') await window.tqm.setObjective(e.objective.id, true);
    else if (act === 'details') QuestDetails.open(e.task.id);
    else if (act === 'complete') await markComplete(e.task.id);
    else if (act === 'wiki') window.tqm.openLink(e.task.wikiLink);
  });
  return el;
}

/** Mark a quest complete by hand, with an Undo that puts back whatever was there before. */
async function markComplete(taskId) {
  const before = taskState(taskId);
  const previous = manualChoice(before);
  const name = S.taskById.get(taskId)?.name || 'Quest';
  await window.tqm.setTask(taskId, 'completed');
  toast(`Marked "${name}" complete`, 'ok', {
    label: 'Undo',
    onClick: async () => {
      await window.tqm.setTask(taskId, previous);
      toast(`"${name}" is back to ${STATUS_LABEL[before.status] || 'its detected status'}`);
    },
    ms: 10000,
  });
}

// ------------------------------------------------------------------ key rooms
/** Which of your not-yet-completed quests need each key (from the quest's needed/required keys). */
function questsByKey() {
  if (S.keyQuestsFor === S.state.taskStates && S.keyQuests) return S.keyQuests;
  const map = new Map();
  const add = (keyId, t) => {
    if (!map.has(keyId)) map.set(keyId, new Set());
    map.get(keyId).add(t);
  };
  for (const t of S.data.tasks) {
    if (taskState(t.id).status === 'completed') continue;
    for (const nk of t.neededKeys || []) for (const k of nk.keys) add(k, t);
    for (const o of t.objectives) for (const alts of o.requiredKeys || []) for (const k of alts) add(k, t);
  }
  S.keyQuests = map;
  S.keyQuestsFor = S.state.taskStates;
  return map;
}

function lockEntries(mapId) {
  const byKey = questsByKey();
  return (S.mapById.get(mapId)?.locks || []).map((lock) => ({
    lock,
    key: S.data.items?.[lock.key] || null,
    quests: [...(byKey.get(lock.key) || [])],
    questNames: [...(byKey.get(lock.key) || [])].map((t) => t.name),
  }));
}

function keySourceText(s) {
  const cur = { RUB: '₽', USD: '$', EUR: '€' }[s.currency] || (s.kind === 'flea' ? '₽' : '');
  const price = s.price ? ` ${cur}${Math.round(s.price).toLocaleString()}` : '';
  if (s.kind === 'flea') return `Flea market${price}`;
  const quest = s.taskUnlock ? ` (after ${S.taskById.get(s.taskUnlock)?.name || 'a quest'})` : '';
  return `${s.trader} LL${s.level}${s.kind === 'barter' ? ' barter' : price}${quest}`;
}

function buildLockPopup(e) {
  const el = document.createElement('div');
  const k = e.key || { name: 'Unknown key' };
  const sources = k.sources || [];
  el.innerHTML = `
    <div class="lock-pop">
      ${k.image || k.iconLink ? `<img src="${escapeHtml(k.image || k.iconLink)}" alt="">` : ''}
      <div>
        <strong>${escapeHtml(k.name)}</strong>
        <div class="muted small">${e.lock.type === 'trunk' ? 'Opens a car trunk' : 'Opens a locked door'}${e.lock.needsPower ? ' · needs power on' : ''}${e.floor ? ` · ${escapeHtml(e.floor)}` : ''}</div>
      </div>
    </div>
    <div class="obj-label">Where to get it</div>
    <div class="small">${sources.length ? sources.map((s) => escapeHtml(keySourceText(s))).join('<br>') : 'Not sold. Find it in raid.'}</div>
    ${e.quests.length ? `<div class="obj-label">Needed for your quests</div><div class="small">${e.quests.map((t) => `<a href="#" data-details="${t.id}">${escapeHtml(t.name)}</a>`).join('<br>')}</div>` : ''}
    ${k.wikiLink ? '<div class="pp-actions"><button data-act="wiki">Wiki</button></div>' : ''}`;
  el.addEventListener('click', (ev) => {
    const d = ev.target.closest('[data-details]');
    if (d) {
      ev.preventDefault();
      QuestDetails.open(d.dataset.details);
    }
    if (ev.target.closest('[data-act="wiki"]')) window.tqm.openLink(k.wikiLink);
  });
  return el;
}

// ------------------------------------------------------------------ extracts
// Small icons for special extracts (shown before the name on the map, in the legend and popups).
const EXTRACT_KINDS = {
  secret: { icon: '🗝️', label: 'Secret extract', help: 'Hidden extract. You have to find it, and it usually needs an item to use (shown under requirements).' },
  flare: { icon: '🎆', label: 'Flare extract', help: 'Fire a red signal flare inside the extract zone to open it.' },
  coop: { icon: '🤝', label: 'Co-op extract', help: 'A PMC and a Scav have to extract together.' },
  vehicle: { icon: '🚗', label: 'Vehicle (V-Ex)', help: 'Pay the driver to leave by car. One car per raid.' },
  train: { icon: '🚂', label: 'Train', help: 'Only available when the armored train arrives, partway through the raid.' },
  cliff: { icon: '🧗', label: 'Cliff descent', help: 'Climbing down needs a Paracord and Red Rebel ice pick, and no armored rig.' },
  elevator: { icon: '🛗', label: 'Elevator', help: 'Needs power or a switch turned on first.' },
};
window.EXTRACT_KINDS = EXTRACT_KINDS;
const FACTION_TEXT = {
  pmc: 'PMC extract: only usable as a PMC',
  scav: 'Scav extract: only usable as a Scav',
  shared: 'Usable as both PMC and Scav',
};

function buildExtractPopup(ex) {
  const el = document.createElement('div');
  const map = S.mapById.get(S.mapId);
  const pay = ex.payment ? S.data.items?.[ex.payment.id] : null;
  const reqs = [];
  for (const s of ex.switches || []) reqs.push(`Turn on: ${escapeHtml(s.name)}`);
  if (pay) reqs.push(`Pay ${ex.payment.count.toLocaleString()} ${escapeHtml(pay.name)}`);
  el.innerHTML = `
    <div class="pp-head"><strong>${escapeHtml(ex.name)}</strong> <span class="ex-badge faction-${ex.faction}">${{ pmc: 'PMC', scav: 'SCAV', shared: 'PMC + SCAV' }[ex.faction] || ex.faction}</span></div>
    <div class="muted small">${FACTION_TEXT[ex.faction] || ''}</div>
    ${(ex.kinds || []).map((k) => `<div class="ex-kind-row"><span>${EXTRACT_KINDS[k].icon}</span><div><b>${EXTRACT_KINDS[k].label}</b><div class="muted small">${EXTRACT_KINDS[k].help}</div></div></div>`).join('')}
    ${reqs.length ? `<div class="obj-label">Requirements</div><div class="small">${reqs.join('<br>')}</div>` : '<div class="small" style="margin-top:6px">No special requirements listed.</div>'}
    <div class="muted small" style="margin-top:8px">tarkov.dev has no extract photos. The wiki's map page has a picture of each extract entrance.</div>
    ${map?.wiki ? '<div class="pp-actions"><button data-act="wiki">📷 Extract photos on the wiki</button></div>' : ''}`;
  el.addEventListener('click', (ev) => {
    if (ev.target.closest('[data-act="wiki"]')) window.tqm.openLink(map.wiki);
  });
  return el;
}

// ------------------------------------------------------------------ toasts
function toast(text, kind = 'info', action = null) {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  const span = document.createElement('span');
  span.textContent = text;
  el.appendChild(span);
  if (action) {
    const b = document.createElement('button');
    b.className = 'toast-action';
    b.textContent = action.label;
    b.addEventListener('click', () => {
      el.remove();
      action.onClick();
    });
    el.appendChild(b);
  }
  $('#toasts').appendChild(el);
  const ms = action?.ms || 5000;
  setTimeout(() => el.classList.add('out'), ms);
  setTimeout(() => el.remove(), ms + 600);
}

// ------------------------------------------------------------------ events
function wireQuestCards(el) {
  el.addEventListener('click', async (e) => {
    const btn = e.target.closest('button');
    const card = e.target.closest('.quest-card');
    if (!btn || !card) return;
    const id = card.dataset.task;
    const act = btn.dataset.act;
    if (act === 'focus') {
      if (!mapView.focusTask(id)) toast('This quest\'s markers are hidden: they\'re filtered out by "Quest markers" (left of the map), or its steps here are ticked off');
    }
    else if (act === 'stop') showStop(Number(btn.dataset.n));
    else if (act === 'details') QuestDetails.open(id);
    else if (act === 'plan') await togglePlanned(id);
    else if (act === 'complete') await markComplete(id);
    else if (act === 'start') await window.tqm.setTask(id, 'started');
    else if (act === 'wiki') window.tqm.openLink(S.taskById.get(id).wikiLink);
  });
  el.addEventListener('change', (e) => {
    if (e.target.dataset.obj) window.tqm.setObjective(e.target.dataset.obj, e.target.checked);
  });
}

/** Pointing at a quest card or route stop lights up its markers on the map; pointing at a step, just that one's. */
function wireHighlight(el) {
  el.addEventListener('mouseover', (e) => {
    const quest = e.target.closest('[data-task]');
    mapView.highlight(quest?.dataset.task || null, e.target.closest('[data-step]')?.dataset.step || null);
  });
  el.addEventListener('mouseleave', () => mapView.highlight(null));
}

function wire() {
  wireKeyPopover();
  $('#map-select').addEventListener('change', (e) => selectMap(e.target.value));
  $('#view-seg').addEventListener('click', (e) => {
    const v = e.target.closest('button')?.dataset.view;
    if (v) showView(v);
  });
  ArmoryViews.wireAmmo();
  BossesView.wire();
  KeysView.wire();
  StoryView.wire();
  ArmoryViews.wireGuns();
  $('#floor-select').addEventListener('change', (e) => showFloor(e.target.value));
  wireCompact();
  $('#filter-seg').addEventListener('click', (e) => {
    const f = e.target.closest('button')?.dataset.filter;
    if (f) window.tqm.setSettings({ markerFilter: f });
  });
  $('#extracts-toggle').addEventListener('click', () => window.tqm.setSettings({ showExtracts: !S.state.settings.showExtracts }));
  $('#spawns-toggle').addEventListener('click', () => window.tqm.setSettings({ showSpawns: !S.state.settings.showSpawns }));
  $('#extract-legend').addEventListener('change', () => {
    const factions = [...document.querySelectorAll('#extract-legend [data-faction]:checked')].map((c) => c.dataset.faction);
    S.state.settings.extractFactions = factions;
    renderMarkers();
    window.tqm.setSettings({ extractFactions: factions });
  });
  $('#locks-toggle').addEventListener('click', () => window.tqm.setSettings({ showLocks: !S.state.settings.showLocks }));
  $('#loot-toggle').addEventListener('click', () => window.tqm.setSettings({ showLoot: !S.state.settings.showLoot }));
  $('#bosses-toggle').addEventListener('click', () => window.tqm.setSettings({ showBosses: !S.state.settings.showBosses }));
  $('#walk-toggle').addEventListener('click', () => window.tqm.setSettings({ walkPaths: !S.state.settings.walkPaths }));
  $('#loot-legend').addEventListener('change', () => {
    const cats = [...document.querySelectorAll('#loot-legend [data-loot]:checked')].map((c) => c.dataset.loot);
    S.state.settings.lootCats = cats;
    renderMarkers();
    window.tqm.setSettings({ lootCats: cats });
  });
  wirePlan();
  $('#filters-toggle').addEventListener('click', () => {
    S.state.settings.filtersCollapsed = !S.state.settings.filtersCollapsed;
    applySidebar();
    window.tqm.setSettings({ filtersCollapsed: S.state.settings.filtersCollapsed });
  });
  $('#sidebar-toggle').addEventListener('click', () => {
    S.state.settings.sidebarCollapsed = !S.state.settings.sidebarCollapsed;
    applySidebar(); // instant; the setting is saved in the background
    window.tqm.setSettings({ sidebarCollapsed: S.state.settings.sidebarCollapsed });
  });
  // keep the map sized right when the top bar wraps or the sidebar opens/closes
  new ResizeObserver(() => mapView.resized()).observe($('#map'));
  $('#pin-toggle').addEventListener('click', () => window.tqm.setSettings({ alwaysOnTop: !S.state.settings.alwaysOnTop }));
  $('#mode-select').addEventListener('change', (e) => window.tqm.setSettings({ viewMode: e.target.value || null }));
  $('#mode-warn').addEventListener('click', (e) => window.tqm.setSettings({ viewMode: e.currentTarget.dataset.mode }));
  $('#prestige-pill').addEventListener('click', () => showTab('settings'));
  $('#position-chip').addEventListener('click', () => {
    const p = S.state.position;
    mapView.focusPosition(p);
    showFloor(mapView.floorAt(p));
  });

  for (const b of document.querySelectorAll('.tabs button')) b.addEventListener('click', () => showTab(b.dataset.tab));

  // quest cards: This map, and the Raid plan's "Quests in this plan"
  for (const tab of ['#tab-here', '#tab-plan']) wireQuestCards($(tab));
  for (const list of ['#tab-here', '#tab-plan', '#compact-next']) wireHighlight($(list));

  $('#here-search').addEventListener('input', renderHere);
  $('#here-search').addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && e.target.value) {
      e.target.value = '';
      renderHere();
    }
  });
  $('#quest-search').addEventListener('input', renderQuestList);
  $('#quest-status-filter').addEventListener('change', renderQuestList);
  $('#quest-unlock-filter').addEventListener('change', renderQuestList);
  $('#quest-counts').addEventListener('click', (e) => {
    const b = e.target.closest('[data-status]');
    if (!b) return;
    const sel = $('#quest-status-filter');
    sel.value = sel.value === b.dataset.status ? '' : b.dataset.status;
    renderQuestList();
  });
  $('#quest-sort').addEventListener('change', (e) => {
    S.state.settings.questSort = e.target.value;
    renderQuestList();
    window.tqm.setSettings({ questSort: e.target.value });
  });
  $('#quest-list').addEventListener('click', (e) => {
    if (!e.target.closest('[data-details]')) return;
    e.preventDefault();
    QuestDetails.open(e.target.closest('.quest-row').dataset.task);
  });
  QuestDetails.wire();
  $('#quest-list').addEventListener('change', (e) => {
    if (e.target.dataset.act !== 'set') return;
    const id = e.target.closest('.quest-row').dataset.task;
    window.tqm.setTask(id, e.target.value === 'auto' ? null : e.target.value);
  });

  const settings = $('#tab-settings');
  settings.addEventListener('focusout', () => redrawAfterTyping(settings, renderSettings));
  settings.addEventListener('change', (e) => {
    const t = e.target;
    if (t.id === 'set-prestige') window.tqm.setProfile({ prestigeLevel: Number(t.value) });
    if (t.id === 'set-ignore-prestige') window.tqm.setProfile({ ignorePrestige: t.checked });
    if (t.id === 'set-level') window.tqm.setProfile({ level: t.value ? Number(t.value) : null });
    if (t.id === 'set-faction') window.tqm.setProfile({ faction: t.value || null });
    if (t.id === 'set-follow') window.tqm.setSettings({ followRaidMap: t.checked });
    if (t.id === 'set-follow-floor') window.tqm.setSettings({ followFloor: t.checked });
  });
  settings.addEventListener('click', async (e) => {
    const t = e.target;
    if (t.dataset.link) {
      e.preventDefault();
      window.tqm.openLink(t.dataset.link);
    }
    if (t.id === 'pick-logs') window.tqm.pickFolder('logs');
    if (t.id === 'pick-shots') window.tqm.pickFolder('screenshots');
    if (t.id === 'refresh-data') {
      t.disabled = true;
      t.textContent = 'Refreshing…';
      const ok = await loadData(true);
      if (ok) ArmoryViews.resetArmory();
      await selectMap(S.mapId);
      if (ok && S.data.stale) toast('Couldn\'t reach tarkov.dev, so you still have the saved quest data', 'error');
      else if (ok) toast('Quest data refreshed from tarkov.dev');
      renderSettings(); // puts the button back
    }
    if (t.id === 'wipe-btn') {
      const modes = [...settings.querySelectorAll('[data-wipe-mode]:checked')].map((c) => c.dataset.wipeMode);
      const date = settings.querySelector('#wipe-date').value;
      const resetPrestige = settings.querySelector('#wipe-prestige').checked;
      if (!modes.length) return toast('Pick at least one mode to wipe', 'error');
      const time = date ? new Date(`${date}T00:00:00`).getTime() : Date.now();
      const labels = modes.map((m) => S.state.modes.find((x) => x.id === m)?.label).join(', ');
      const msg = `Wipe ${labels} as of ${new Date(time).toLocaleDateString()}?\n\nQuest progress before that date will stop counting, and your manual quest marks and raid plans for ${modes.length > 1 ? 'these modes' : 'this mode'} are cleared.${resetPrestige ? ' Prestige goes back to 0.' : ''}\n\nGame files and logs are not touched. You can undo it later with "Undo wipe".`;
      if (confirm(msg)) {
        await window.tqm.wipe(modes, time, resetPrestige);
        toast(`Wiped ${labels}`, 'ok');
      }
    }
    if (t.id === 'unwipe-btn') await window.tqm.setProfile({ since: null });
    if (t.id === 'reset-manual' && confirm('Clear every quest status and objective you set by hand for this profile? Log-detected progress stays.')) {
      window.tqm.resetManual();
    }
  });
}

function showTab(name) {
  for (const b of document.querySelectorAll('.tabs button')) b.classList.toggle('active', b.dataset.tab === name);
  for (const s of document.querySelectorAll('.tab')) s.hidden = s.id !== `tab-${name}`;
}

async function onState(st) {
  const prevDataMode = S.dataMode;
  S.state = st;
  if (st.dataMode !== prevDataMode) {
    await loadData();
    if (S.mapId) await selectMap(S.mapId);
  }
  const rs = st.raid?.status;
  const newRaid = rs === 'loading' && S.lastRaidStatus !== 'loading';
  if (newRaid) S.looted.clear();
  S.lastRaidStatus = rs;
  renderTopbar();
  // (a new raid on the same map as last time counts too: you may be looking at another map)
  if (S.data && (S.state.raid.map !== S.lastRaidMap || newRaid)) {
    const first = S.lastRaidMap == null;
    S.lastRaidMap = S.state.raid.map;
    if (S.state.raid.map && (first || S.state.settings.followRaidMap) && S.state.raid.map !== S.mapId) {
      await selectMap(S.state.raid.map);
      if (!first && S.mapId === S.state.raid.map) toast(`Map switched to ${S.mapById.get(S.state.raid.map)?.name}`);
    }
  }
  if (!S.mapId && S.data) await selectMap(selectableMaps()[0]?.id);
  tidyPlans();
  renderAll();
}

(async function init() {
  wire();
  window.tqm.on('state', onState);
  window.tqm.on('position', async (p) => {
    S.state.position = p;
    if (p.map !== S.mapId && S.state.settings.followRaidMap && displayFor(p.map)) {
      await selectMap(p.map);
      followFloor(p);
    } else {
      followFloor(p);
      renderPosition();
      // re-plan the route from where you are now
      if (shownFilter() === 'plan') mapView.setRoute(currentRoute(), { walk: !!S.state.settings.walkPaths });
      renderHere(); // its stop numbers follow the route
      renderPlan();
      renderCompact();
    }
    if (S.compact && p.map === S.mapId) mapView.panTo(p); // no room to look for yourself
  });
  window.tqm.on('data', onNewData);
  window.tqm.on('toast', (t) => {
    if (t.kind === 'save-error') return toast(`Couldn't save your progress: ${t.error}. Close any other copy of the app and try again.`, 'error');
    if (t.kind === 'prestige') return toast(`Prestige detected in ${t.modeLabel}. Quest progress for that mode starts fresh.`, 'ok');
    if (t.kind === 'update') return window.Updates?.show(t.version);
    if (t.kind !== 'task') return;
    const verb = { started: 'Quest started', finished: 'Quest completed', failed: 'Quest failed' }[t.status];
    const task = S.taskById.get(t.taskId);
    // Usually a brand-new or event quest that neither tarkov.dev nor BlankEFT's own extra list has yet
    if (!task) return toast(`${verb}, but BlankEFT has no data on this quest yet (tarkov.dev doesn't list it; it's usually a new event quest).`, 'ok');
    toast(`${verb}: ${task.name}`, t.status === 'failed' ? 'error' : 'ok');
  });
  await onState(await window.tqm.getState());
  if (S.state.recovered) {
    toast(
      S.state.recovered === 'backup'
        ? 'Your progress file was damaged, so BlankEFT went back to its copy from the last start. Check your latest manual marks and raid plans.'
        : 'Your progress file was damaged. Quest progress was read from the game logs again, but manual marks, plans and saved builds are gone. The old file is kept as progress.damaged.json.',
      'error',
      { label: 'OK', ms: 30000, onClick: () => {} },
    );
  }
})();
