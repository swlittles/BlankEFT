'use strict';
const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, ipcMain, dialog, shell, screen } = require('electron');
const { Store } = require('./store');
const { TarkovData } = require('./tarkovData');
const { LogWatcher, folderTime } = require('./logWatcher');
const { findLogsDir, findScreenshotsDir } = require('./eftPaths');
const { computeTaskStates } = require('./questState');
const { dataModeFor } = require('./logParser');
const { watchScreenshots } = require('./screenshotWatcher');
const { compactBounds, COMPACT_MIN } = require('./compactWindow');
const { initUpdater } = require('./updater');
const { WikiImages } = require('./wikiImages');
const { StoryScanner, storyProgress } = require('./storyLog');
const STORY = require('../data/storyChapters.json');

const MODES = ['pve', 'regular', 'pvpseason'];
const MODE_LABELS = { pve: 'PvE', regular: 'PvP', pvpseason: 'PvP Season' };

let win = null;
let store;
let data;
let wiki;
let watcher = null;
let screenshotWatcher = null;
let storyScanner = null;

// Live state shared with the UI
const live = {
  logsDir: null,
  installDir: null,
  screenshotsDir: null,
  gameMode: null, // session mode the game is currently/last in
  sessions: [],
  raid: { status: 'unknown', map: null, since: null }, // map = API map id
  lastMapEvent: null,
  position: null, // { x, y, z, yaw, time, map }
  logError: null,
  dataError: null,
  storyScans: [], // story chapter warnings per log session (see storyLog.js)
};

function viewMode() {
  return store.settings.viewMode || live.gameMode || 'pve';
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

// ---------------------------------------------------------------- map detection
async function resolveMap(ev) {
  try {
    const model = await data.load(dataModeFor(ev.mode || viewMode()));
    const m = model.maps.find((x) => (ev.scenePath && x.scenePath === ev.scenePath) || (ev.nameId && x.nameId.toLowerCase() === ev.nameId.toLowerCase()));
    return m ? m.id : null;
  } catch {
    return null;
  }
}

async function applyMapEvent(ev, { quiet = false } = {}) {
  const raid = live.raid;
  switch (ev.type) {
    case 'mapLoading':
    case 'raidLocation': {
      const id = await resolveMap(ev);
      live.position = null; // new raid: old position no longer applies
      if (id) raid.map = id;
      raid.status = 'loading';
      raid.since = ev.time;
      break;
    }
    case 'raidStarted':
      raid.status = 'inRaid';
      raid.since = ev.time;
      break;
    case 'menu':
      // back at the main menu; ignore it while a raid is still loading
      if (raid.status === 'menu' || raid.status === 'loading') return;
      raid.status = 'menu';
      raid.since = ev.time;
      break;
    case 'matchCancelled':
    case 'raidEnded':
      raid.status = 'menu';
      raid.since = ev.time;
      break;
    default:
      return;
  }
  if (!quiet) pushState();
}

// ---------------------------------------------------------------- story chapters
// Re-read the output logs for story hints (only sessions whose logs changed are read again).
let storyTimer = null;
let storyScanning = false;
function scanStorySoon(delay = 3000) {
  clearTimeout(storyTimer);
  storyTimer = setTimeout(async () => {
    if (!live.logsDir || !storyScanner) return;
    if (storyScanning) return scanStorySoon(5000);
    storyScanning = true;
    try {
      live.storyScans = await storyScanner.scan(live.logsDir, live.sessions);
      pushState();
    } catch {
      /* hints only */
    } finally {
      storyScanning = false;
    }
  }, delay);
}

function storyState(mode) {
  return { ...storyProgress(STORY.chapters, live.storyScans, mode), manual: store.profile(mode).story || {}, scanned: live.storyScans.length > 0 };
}

// ---------------------------------------------------------------- log watching
async function startWatching({ deep = true } = {}) {
  clearTimeout(startWatching.retry);
  if (watcher) watcher.stop();
  watcher = null;
  const found = await findLogsDir(store.settings.logsDirOverride, { deep });
  live.logsDir = found.logsDir;
  live.installDir = found.installDir;
  live.logError = found.logsDir ? null : 'Could not find Escape from Tarkov yet. Start the game once, or pick its folder in Settings.';
  if (!found.logsDir) {
    // Keep looking (quick checks only): the game may be installed or started after the app.
    clearTimeout(startWatching.retry);
    startWatching.retry = setTimeout(() => startWatching({ deep: false }), 60000);
    return pushState();
  }

  watcher = new LogWatcher(found.logsDir);
  watcher.on('history', async ({ events, sessions }) => {
    live.sessions = sessions;
    const newest = [...sessions].reverse().find((s) => s.mode);
    if (newest) live.gameMode = newest.mode;
    for (const ev of events) {
      if (ev.type === 'task' && ev.mode) store.addLogEvent(ev.mode, ev);
      if (ev.type === 'prestige' && prestigeMode(ev)) store.addPrestige(prestigeMode(ev), ev.time);
    }
    // Last map seen in the logs; only the newest session can still be "in raid".
    const newestFolder = sessions.length ? sessions[sessions.length - 1].name : null;
    for (const ev of events) await applyMapEvent(ev, { quiet: true });
    if (live.raid.status !== 'menu' && events.length && events[events.length - 1].folder !== newestFolder) live.raid.status = 'menu';
    if (live.raid.status === 'unknown') live.raid.status = 'menu';
    pushState();
    scanStorySoon(0);
  });
  watcher.on('session', ({ name, mode, fresh }) => {
    if (mode) live.gameMode = mode;
    if (!live.sessions.some((s) => s.name === name)) live.sessions.push({ name, time: folderTime(name), mode });
    // the game was restarted: whatever raid the old session was in is over
    if (fresh && live.raid.status !== 'menu') {
      live.raid.status = 'menu';
      live.raid.since = Date.now();
      live.position = null;
    }
    pushState();
  });
  watcher.on('event', async (ev) => {
    if (ev.type === 'mode') {
      live.gameMode = ev.mode;
      const session = live.sessions.find((s) => s.name === ev.folder);
      if (session && !session.mode) session.mode = ev.mode;
      pushState();
    } else if (ev.type === 'logPosition') {
      // The game logs your position now and then (sprint/overweight checks). No facing direction.
      if (live.raid.map && live.raid.status === 'inRaid') {
        live.position = { x: ev.x, y: ev.y, z: ev.z, yaw: null, time: Date.now(), map: live.raid.map, source: 'log' };
        send('position', live.position);
      }
    } else if (ev.type === 'prestige') {
      const mode = prestigeMode(ev);
      if (mode && store.addPrestige(mode, ev.time)) {
        // a fresh prestige wipes quest progress, so hand-made marks from before it no longer apply
        store.updateProfile(mode, (p) => {
          p.manual = {};
          p.manualAt = {};
          p.objectivesDone = {};
          p.plans = {};
        });
        pushState();
        send('toast', { kind: 'prestige', mode, modeLabel: MODE_LABELS[mode] });
      }
    } else if (ev.type === 'task') {
      if (ev.mode && store.addLogEvent(ev.mode, ev)) {
        pushState();
        send('toast', { kind: 'task', status: ev.status, taskId: ev.taskId, mode: ev.mode });
      }
    } else {
      // the game writes the story warnings when your profile loads (at login and after each raid)
      if (ev.type === 'menu' || ev.type === 'raidEnded') scanStorySoon(5000);
      await applyMapEvent(ev);
    }
  });
  watcher.on('error', (err) => {
    live.logError = String(err.message || err);
    pushState();
  });
  watcher.start();
}

function startScreenshotWatcher() {
  if (screenshotWatcher) screenshotWatcher.close();
  screenshotWatcher = null;
  live.screenshotsDir = findScreenshotsDir(app.getPath('documents'), store.settings.screenshotsDirOverride);
  if (!live.screenshotsDir) {
    // the game only makes the folder on your first screenshot
    clearTimeout(startScreenshotWatcher.retry);
    startScreenshotWatcher.retry = setTimeout(() => {
      startScreenshotWatcher();
      if (live.screenshotsDir) pushState();
    }, 60000);
    return;
  }
  try {
    screenshotWatcher = watchScreenshots(live.screenshotsDir, {
      onShot: (p) => {
        if (!live.raid.map) return;
        live.position = { ...p, time: Date.now(), map: live.raid.map, source: 'screenshot' };
        send('position', live.position);
      },
      onGone: () => {
        startScreenshotWatcher(); // looks for the folder again every minute
        pushState();
      },
    });
  } catch {
    screenshotWatcher = null;
  }
}

// ---------------------------------------------------------------- keeping the data fresh
// Quests, maps and prices are downloaded at startup. When the app stays open for days, get them again
// once they're 6 hours old, but not during a raid. (A raid that "lasts" longer than any raid can is
// one whose end never got logged.)
const REFRESH_CHECK_MS = 30 * 60 * 1000;
const LONGEST_RAID_MS = 90 * 60 * 1000;
async function refreshOldData() {
  const { status, since } = live.raid;
  if (['loading', 'inRaid'].includes(status) && Date.now() - (since || 0) < LONGEST_RAID_MS) return;
  const modes = await data.refreshOld();
  if (!modes.length) return;
  send('data', { modes });
  pushState();
}

// ---------------------------------------------------------------- state for the UI
// Which progress bucket a prestige belongs to: the session's mode, else guess from the server host.
function prestigeMode(ev) {
  if (ev.mode) return ev.mode;
  return /pve/i.test(ev.host || '') ? 'pve' : null;
}

// Progress before your latest prestige (or the wipe date you set) doesn't count.
function effectiveSince(p) {
  const prestige = !p.ignorePrestige && p.prestiges?.length ? p.prestiges[p.prestiges.length - 1] : 0;
  return Math.max(p.since || 0, prestige) || null;
}

const MAX_PRESTIGE = 6;

// Prestige level = what you told us (as of a time) + prestiges detected after that; else count of detected ones.
function prestigeLevel(p) {
  const detected = p.prestiges || [];
  const base = p.prestigeManual;
  const level = base ? base.level + detected.filter((t) => t > base.time).length : detected.length;
  return Math.min(MAX_PRESTIGE, Math.max(0, level));
}

function profileSummary(mode) {
  const p = store.profile(mode);
  return {
    prestigeLevel: prestigeLevel(p),
    prestigeManual: p.prestigeManual,
    sinceReason: p.sinceReason,
    since: p.since,
    effectiveSince: effectiveSince(p),
    prestiges: p.prestiges || [],
    ignorePrestige: !!p.ignorePrestige,
    level: p.level,
    faction: p.faction,
    traderLevels: p.traderLevels || {},
    useFlea: p.useFlea !== false,
    useBarters: p.useBarters !== false,
    manualCount: Object.keys(p.manual).length,
    logEventCount: Object.keys(p.logEvents).length,
    countedEventCount: Object.values(p.logEvents).filter((e) => !effectiveSince(p) || e.time >= effectiveSince(p)).length,
  };
}

async function taskStatesFor(mode) {
  const model = await data.load(dataModeFor(mode));
  const p = store.profile(mode);
  return computeTaskStates(model.tasks, Object.values(p.logEvents), p.manual, {
    since: effectiveSince(p),
    level: p.level,
    faction: p.faction,
    manualAt: p.manualAt,
  });
}

async function buildState() {
  const mode = viewMode();
  let taskStates = {};
  try {
    taskStates = await taskStatesFor(mode);
    live.dataError = null;
  } catch (err) {
    live.dataError = `Could not load tarkov.dev data: ${err.message || err}`;
  }
  const sessionCounts = {};
  for (const s of live.sessions) sessionCounts[s.mode || 'unknown'] = (sessionCounts[s.mode || 'unknown'] || 0) + 1;
  return {
    mode,
    modeLabel: MODE_LABELS[mode],
    dataMode: dataModeFor(mode),
    gameMode: live.gameMode,
    modes: MODES.map((m) => ({ id: m, label: MODE_LABELS[m], prestigeLevel: prestigeLevel(store.profile(m)) })),
    raid: live.raid,
    position: live.position,
    logsDir: live.logsDir,
    screenshotsDir: live.screenshotsDir,
    logError: live.logError,
    saveError: live.saveError || null,
    recovered: store.recovered,
    dataError: live.dataError,
    sessions: { total: live.sessions.length, byMode: sessionCounts, first: live.sessions[0]?.time || null },
    settings: store.settings,
    profile: profileSummary(mode),
    objectivesDone: store.profile(mode).objectivesDone,
    plans: store.profile(mode).plans,
    story: storyState(mode),
    builds: store.data.builds || {},
    taskStates,
  };
}

let pushPending = null;
function pushState() {
  if (pushPending) return;
  pushPending = setTimeout(async () => {
    pushPending = null;
    send('state', await buildState());
  }, 50);
}

// ---------------------------------------------------------------- IPC
function registerIpc() {
  ipcMain.handle('state:get', () => buildState());

  ipcMain.handle('data:get', async (_e, { mode, force } = {}) => {
    const model = await data.load(dataModeFor(mode || viewMode()), { force: !!force });
    const { mapById, ...rest } = model;
    if (force) {
      data.armories?.clear(); // ammo, parts and prices come from the same download
      pushState();
    }
    return rest;
  });

  ipcMain.handle('svg:get', (_e, url) => data.svg(String(url)));

  ipcMain.handle('armory:get', (_e, { mode, force } = {}) => data.armory(dataModeFor(mode || viewMode()), { force: !!force }));

  ipcMain.handle('task:set', (_e, { taskId, status }) => {
    const mode = viewMode();
    store.updateProfile(mode, (p) => {
      p.manualAt = p.manualAt || {};
      if (status === null || status === 'auto') {
        delete p.manual[taskId];
        delete p.manualAt[taskId];
      } else {
        p.manual[taskId] = status;
        p.manualAt[taskId] = Date.now();
      }
    });
    pushState();
  });

  ipcMain.handle('story:chapters', () => STORY.chapters);
  // a story chapter's status, set by hand: 'completed' | 'started' | 'none' (not started); null = automatic
  ipcMain.handle('story:set', (_e, { chapterId, status }) => {
    if (!STORY.chapters.some((c) => c.id === chapterId)) return;
    store.updateProfile(viewMode(), (p) => {
      p.story = p.story || {};
      if (['completed', 'started', 'none'].includes(status)) p.story[chapterId] = status;
      else delete p.story[chapterId];
    });
    pushState();
  });

  ipcMain.handle('objective:set', (_e, { objectiveId, done }) => {
    store.updateProfile(viewMode(), (p) => {
      if (done) p.objectivesDone[objectiveId] = true;
      else delete p.objectivesDone[objectiveId];
    });
    pushState();
  });

  // Saved weapon builds. A build is a tree of { slot, mod, children } nodes.
  const ID = /^[0-9a-f]{24}$/i;
  const cleanTree = (nodes, depth = 0, count = { n: 0 }) => {
    if (!Array.isArray(nodes) || depth > 12) return [];
    const out = [];
    for (const n of nodes) {
      if (++count.n > 300) break;
      if (!n || typeof n.slot !== 'string' || n.slot.length > 64 || !ID.test(n.mod)) continue;
      out.push({ slot: n.slot, mod: n.mod, children: cleanTree(n.children, depth + 1, count) });
    }
    return out;
  };
  ipcMain.handle('builds:save', (_e, { weaponId, build }) => {
    if (!ID.test(weaponId) || !build) return null;
    const builds = (store.data.builds ||= {});
    const list = (builds[weaponId] ||= []);
    const now = Date.now();
    const name = String(build.name || 'My build').trim().slice(0, 60) || 'My build';
    const existing = build.id && list.find((b) => b.id === build.id);
    if (existing) {
      existing.name = name;
      if (build.tree) existing.tree = cleanTree(build.tree);
      if (build.goal) existing.goal = String(build.goal).slice(0, 20);
      existing.updatedAt = now;
    } else {
      list.push({ id: `b${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`, name, goal: String(build.goal || '').slice(0, 20), tree: cleanTree(build.tree), createdAt: now, updatedAt: now });
    }
    store.save();
    pushState();
    return existing ? existing.id : list[list.length - 1].id;
  });
  ipcMain.handle('builds:delete', (_e, { weaponId, id }) => {
    const list = store.data.builds?.[weaponId];
    if (!list) return;
    store.data.builds[weaponId] = list.filter((b) => b.id !== id);
    if (!store.data.builds[weaponId].length) delete store.data.builds[weaponId];
    store.save();
    pushState();
  });

  ipcMain.handle('plan:set', (_e, { mapId, plan }) => {
    store.updateProfile(viewMode(), (p) => {
      const point = (s) => (s && Number.isFinite(s.x) ? { x: s.x, y: s.y, z: s.z, label: String(s.label || '').slice(0, 120) } : null);
      const strings = (a, max) => (Array.isArray(a) ? a.filter((t) => typeof t === 'string' && t.length < 64).slice(0, max) : []);
      const sc = plan?.scav;
      const scav = sc
        ? {
            start: point(sc.start),
            extract: sc.extract ? String(sc.extract) : null,
            cats: strings(sc.cats, 12),
            picks: Array.isArray(sc.picks) ? strings(sc.picks, 30) : null, // null = let the app pick
            size: ['short', 'medium', 'long'].includes(sc.size) ? sc.size : 'medium',
          }
        : null;
      if (!plan || (!plan.tasks?.length && !plan.start && !plan.extract && plan.type !== 'scav' && !scav)) delete p.plans[mapId];
      else
        p.plans[mapId] = {
          type: plan.type === 'scav' ? 'scav' : 'pmc',
          tasks: (plan.tasks || []).filter((t) => typeof t === 'string'),
          start: point(plan.start),
          extract: plan.extract ? String(plan.extract) : null,
          scav,
        };
    });
    pushState();
  });

  ipcMain.handle('profile:set', (_e, patch) => {
    const allowed = ['since', 'level', 'faction', 'ignorePrestige', 'traderLevels', 'useFlea', 'useBarters'];
    store.updateProfile(viewMode(), (p) => {
      for (const k of allowed) if (k in patch) p[k] = patch[k];
      if ('since' in patch) p.sinceReason = patch.since ? 'date' : null;
      if ('since' in patch && !patch.since && p.beforeWipe) {
        p.prestigeManual = p.beforeWipe.prestigeManual; // undoing a wipe brings the prestige level back too
        p.beforeWipe = null;
      }
      if ('prestigeLevel' in patch) {
        p.beforeWipe = null; // you've set it since: that's the one to keep
        const level = Number(patch.prestigeLevel);
        p.prestigeManual = Number.isInteger(level) && level >= 0 && level <= MAX_PRESTIGE ? { level, time: Date.now() } : null;
      }
    });
    pushState();
  });

  // Game wipe: progress before `time` stops counting for the chosen modes. Logs themselves are untouched.
  ipcMain.handle('profile:wipe', (_e, { modes, time, resetPrestige }) => {
    const when = Number.isFinite(time) ? time : Date.now();
    for (const mode of (modes || []).filter((m) => MODES.includes(m))) {
      store.updateProfile(mode, (p) => {
        p.since = when;
        p.sinceReason = 'wipe';
        p.manual = {};
        p.manualAt = {};
        p.objectivesDone = {};
        p.plans = {};
        p.story = {};
        if (resetPrestige) {
          p.beforeWipe = p.beforeWipe || { prestigeManual: p.prestigeManual || null };
          p.prestigeManual = { level: 0, time: when };
        }
      });
    }
    pushState();
  });

  ipcMain.handle('profile:resetManual', () => {
    store.updateProfile(viewMode(), (p) => {
      p.manual = {};
      p.manualAt = {};
      p.objectivesDone = {};
      p.story = {};
    });
    pushState();
  });

  ipcMain.handle('settings:set', (_e, patch) => {
    const allowed = ['viewMode', 'markerFilter', 'showExtracts', 'showSpawns', 'followRaidMap', 'followFloor', 'alwaysOnTop', 'questSort', 'sidebarCollapsed', 'filtersCollapsed', 'walkPaths', 'showLocks', 'extractFactions', 'showLoot', 'lootCats', 'showBosses'];
    const clean = {};
    for (const k of allowed) if (k in patch) clean[k] = patch[k];
    store.setSettings(clean);
    if ('alwaysOnTop' in clean && win) win.setAlwaysOnTop(!!clean.alwaysOnTop || !!fullWindow);
    pushState();
  });

  ipcMain.handle('window:compact', (_e, on) => setCompact(!!on));

  ipcMain.handle('folder:pick', async (_e, kind) => {
    const r = await dialog.showOpenDialog(win, {
      title: kind === 'screenshots' ? 'Select the EFT Screenshots folder' : 'Select the Escape from Tarkov install folder (or its Logs folder)',
      properties: ['openDirectory'],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    if (kind === 'screenshots') {
      store.setSettings({ screenshotsDirOverride: r.filePaths[0] });
      startScreenshotWatcher();
    } else {
      store.setSettings({ logsDirOverride: r.filePaths[0] });
      await startWatching();
    }
    pushState();
    return r.filePaths[0];
  });

  // pictures from a quest's wiki page, for the Details panel
  ipcMain.handle('wiki:images', (_e, link) => wiki.forLink(String(link || '')));

  ipcMain.handle('link:open', (_e, url) => {
    const u = new URL(String(url));
    if (u.protocol === 'https:') shell.openExternal(u.toString());
  });
}

// ---------------------------------------------------------------- app
const MIN_SIZE = [900, 600];
let fullWindow = null; // while the Compact window is showing: { bounds, maximized } to go back to

/** Compact: a small always-on-top window for over the game, in the place you last left it. */
function setCompact(on) {
  if (!win || on === !!fullWindow) return;
  if (on) {
    fullWindow = { bounds: win.getNormalBounds(), maximized: win.isMaximized() };
    if (fullWindow.maximized) win.unmaximize();
    win.setMinimumSize(COMPACT_MIN.width, COMPACT_MIN.height);
    win.setBounds(compactBounds(store.settings.compactBounds, screen.getAllDisplays(), screen.getDisplayMatching(fullWindow.bounds)));
    win.setAlwaysOnTop(true);
    return;
  }
  const { bounds, maximized } = fullWindow;
  store.setSettings({ compactBounds: win.getBounds() });
  fullWindow = null;
  win.setAlwaysOnTop(!!store.settings.alwaysOnTop);
  win.setBounds(bounds);
  win.setMinimumSize(...MIN_SIZE);
  if (maximized) win.maximize();
}

function createWindow() {
  // TQM_HIDDEN: dev aid, renders offscreen so test runs never put a window on screen
  const hidden = !!process.env.TQM_HIDDEN;
  win = new BrowserWindow({
    show: !hidden,
    width: Number(process.env.TQM_WIDTH) || 1500, // TQM_WIDTH: dev aid for testing layouts
    height: Number(process.env.TQM_HEIGHT) || 950, // TQM_HEIGHT: same, for short windows
    minWidth: MIN_SIZE[0],
    minHeight: MIN_SIZE[1],
    backgroundColor: '#14161a',
    title: 'Tarkov Quest Map',
    icon: path.join(__dirname, '..', '..', 'assets', 'icon.png'),
    autoHideMenuBar: true,
    alwaysOnTop: !!store.settings.alwaysOnTop,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      offscreen: hidden,
    },
  });
  win.on('close', () => {
    if (fullWindow) store.setSettings({ compactBounds: win.getBounds() }); // closed while compact
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  // Dev aid: TQM_CAPTURE=<file.png> saves a screenshot of the window after it settles,
  // and renderer console output is echoed to the terminal.
  if (process.env.TQM_CAPTURE) {
    win.webContents.on('console-message', (e) => console.log(`[renderer:${e.level}] ${e.message}`));
    win.webContents.on('did-finish-load', () => {
      setTimeout(
        async () => {
          if (process.env.TQM_JS) {
            console.log('js result:', JSON.stringify(await win.webContents.executeJavaScript(process.env.TQM_JS)));
            await new Promise((r) => setTimeout(r, 4000));
          }
          const img = await win.webContents.capturePage();
          fs.writeFileSync(process.env.TQM_CAPTURE, img.toPNG());
          console.log('captured', process.env.TQM_CAPTURE);
          if (process.env.TQM_EXIT) app.quit();
        },
        Number(process.env.TQM_CAPTURE_DELAY || 6000),
      );
    });
  }
}

// Dev aid: TQM_USER_DATA=<folder> keeps test runs away from your real progress file.
if (process.env.TQM_USER_DATA) app.setPath('userData', process.env.TQM_USER_DATA);

// Lets Windows group the window with its taskbar/desktop shortcuts.
app.setAppUserModelId('TarkovQuestMap.App');

// One copy at a time: a second launch just brings the open window forward, so two
// windows can never overwrite each other's saved progress.
if (!process.env.TQM_CAPTURE && !app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.focus();
});

app.whenReady().then(async () => {
  store = new Store(app.getPath('userData'));
  store.onSaveStatus = (error) => {
    live.saveError = error;
    pushState();
    if (error) send('toast', { kind: 'save-error', error });
  };
  data = new TarkovData(path.join(app.getPath('userData'), 'cache'));
  wiki = new WikiImages(path.join(app.getPath('userData'), 'cache'));
  storyScanner = new StoryScanner(path.join(app.getPath('userData'), 'cache', 'story-scan.json'));
  registerIpc();
  createWindow();
  initUpdater(send, () => store.flush());
  startScreenshotWatcher();
  setInterval(refreshOldData, REFRESH_CHECK_MS);
  await startWatching();
});

app.on('window-all-closed', () => {
  if (watcher) watcher.stop();
  if (screenshotWatcher) screenshotWatcher.close();
  try {
    store.flush();
  } catch {
    /* ignore */
  }
  app.quit();
});
