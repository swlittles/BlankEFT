'use strict';
// Builds the data BlankEFT adds on top of tarkov.dev:
//   src/data/extraTasks.json     quests tarkov.dev doesn't serve (new and event quests), in tarkov.dev's
//                                raw task format so they load like every other quest
//   src/data/storyChapters.json  the story chapters (Tour, Falling Skies, ...) and their steps
//
// Sources: the MIT tarkov-data-overlay (vendored in scripts/data-sources/tarkov-data-overlay), quest pages on
// the Escape from Tarkov Wiki (scripts/extra-quests.json lists them) and tarkov.dev (map/trader names).
// Run: node scripts/build-extra-data.js
const fs = require('fs');
const path = require('path');
const JSON5 = require('json5');

const ROOT = path.join(__dirname, '..');
const OVERLAY = path.join(__dirname, 'data-sources', 'tarkov-data-overlay');
const CONFIG = require('./extra-quests.json');
const WIKI = 'https://escapefromtarkov.fandom.com';
const UA = { 'user-agent': 'BlankEFT data build (desktop quest map)' };

const readJson5 = (f) => JSON5.parse(fs.readFileSync(path.join(OVERLAY, f), 'utf8'));
const idOf = (x) => (x && typeof x === 'object' ? x.id : x) || null;
const ids = (arr) => (arr || []).map(idOf).filter(Boolean);
const alias = (id) => CONFIG.aliases[id] || id;
const isGameId = (id) => /^[0-9a-f]{24}$/.test(id);

async function getJson(url) {
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
  return res.json();
}

/** Wiki page wikitext + categories, or null if there's no such page. */
async function wikiPage(title) {
  const j = await getJson(`${WIKI}/api.php?action=parse&format=json&formatversion=2&redirects=1&prop=wikitext|categories&page=${encodeURIComponent(title)}`);
  if (!j.parse) return null;
  return { title: j.parse.title, wikitext: j.parse.wikitext, categories: j.parse.categories.map((c) => c.category) };
}

const pageOfLink = (link) => {
  const m = /\/wiki\/(.+)$/.exec(link || '');
  return m ? decodeURIComponent(m[1]).replace(/_/g, ' ') : null;
};

// ------------------------------------------------------------------ wiki text helpers
/** "[[Lighthouse]]" / "[[Prapor|the trader]]" / "'''x'''" / "<font>in raid</font>" → plain text. */
function plain(s) {
  return String(s || '')
    .replace(/\{\{[^{}]*\}\}/g, '')
    .replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, '$1')
    .replace(/\[https?:\/\/\S+ ([^\]]*)\]/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/'''?/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
const links = (s) => [...String(s || '').matchAll(/\[\[([^\]|#]+)/g)].map((m) => m[1].trim());
function infobox(wikitext, key) {
  const m = new RegExp(String.raw`\|\s*${key}\s*=([^\n]*)`).exec(wikitext);
  return m ? m[1].trim() : '';
}
function objectiveLines(wikitext) {
  const sec = /==\s*Objectives\s*==([\s\S]*?)(?:\n==[^=]|$)/.exec(wikitext);
  if (!sec) return [];
  return sec[1]
    .split('\n')
    .filter((l) => /^\*/.test(l))
    .map((l) => ({ optional: /optional/i.test(l), text: plain(l.replace(/^\*+/, '')) }))
    .filter((o) => o.text);
}
// rough objective type from its wording, so the raid planner treats it sensibly
function objectiveType(text) {
  if (/^(hand over|hand in|give|transfer)\b/i.test(text)) return 'giveItem';
  if (/^(eliminate|kill|neutralize)\b/i.test(text)) return 'shoot';
  if (/^(stash|place|plant|hide|leave|install)\b/i.test(text)) return 'plantItem';
  if (/^(survive and extract|extract|use the transit)\b/i.test(text)) return 'extract';
  if (/^(obtain|retrieve|pick up|get)\b/i.test(text)) return 'findQuestItem';
  if (/^find\b/i.test(text)) return 'findItem';
  if (/^(locate|scout|visit|reach|check|inspect|explore|survey)\b/i.test(text)) return 'visit';
  if (/^mark\b/i.test(text)) return 'mark';
  return 'misc';
}

// ------------------------------------------------------------------ overlay task → tarkov.dev raw task
const questItems = {};
function rawObjective(o) {
  if (o.questItem && typeof o.questItem === 'object') questItems[o.questItem.id] = { id: o.questItem.id, name: o.questItem.name, shortName: o.questItem.shortName || null };
  const alts = (a) => (a || []).map((x) => (Array.isArray(x) ? ids(x) : ids([x]))).filter((x) => x.length);
  return {
    id: o.id,
    type: o.type,
    description: o.description,
    optional: !!o.optional,
    count: o.count || null,
    maps: ids(o.maps),
    exitName: o.exitName || null,
    zones: (o.zones || []).filter((z) => z.position).map((z) => ({ id: z.id || null, map: idOf(z.map), position: z.position, outline: z.outline || null, top: z.top ?? null, bottom: z.bottom ?? null })),
    possibleLocations: (o.possibleLocations || []).map((l) => ({ map: idOf(l.map), positions: l.positions || [] })),
    questItem: idOf(o.questItem),
    foundInRaid: !!o.foundInRaid,
    task: idOf(o.task) ? alias(idOf(o.task)) : null,
    items: ids(o.items),
    markerItem: idOf(o.markerItem),
    useAny: ids(o.useAny),
    requiredKeys: alts(o.requiredKeys),
    usingWeapon: ids(o.usingWeapon),
    usingWeaponMods: alts(o.usingWeaponMods),
    wearing: alts(o.wearing),
  };
}
function rawTask(t) {
  const fr = t.finishRewards || {};
  return {
    id: alias(t.id),
    name: t.name,
    normalizedName: t.normalizedName || null,
    trader: idOf(t.trader),
    map: idOf(t.map),
    wikiLink: t.wikiLink || null,
    minPlayerLevel: t.minPlayerLevel || 0,
    kappaRequired: !!t.kappaRequired,
    lightkeeperRequired: !!t.lightkeeperRequired,
    factionName: t.factionName || 'Any',
    experience: t.experience || 0,
    taskRequirements: (t.taskRequirements || []).map((r) => ({ task: alias(idOf(r.task)), status: r.status || ['complete'] })).filter((r) => r.task),
    neededKeys: (t.neededKeys || []).map((nk) => ({ map: idOf(nk.map), keys: ids(nk.keys) })),
    finishRewards: {
      items: (fr.items || []).map((r) => ({ item: idOf(r.item), count: r.count || 1 })).filter((r) => r.item),
      traderStanding: (fr.traderStanding || []).map((r) => ({ trader: idOf(r.trader), standing: r.standing })),
      offerUnlock: (fr.offerUnlock || []).map((u) => ({ item: idOf(u.item), trader: idOf(u.trader), level: u.level || 1 })).filter((u) => u.item),
    },
    objectives: (t.objectives || []).map(rawObjective),
  };
}

// ------------------------------------------------------------------ build
async function main() {
  // names → ids, from tarkov.dev
  const [maps, mapsEn, traders, tradersEn] = await Promise.all(['maps', 'maps_en', 'traders', 'traders_en'].map((p) => getJson(`https://json.tarkov.dev/regular/${p}`)));
  const mapId = new Map();
  for (const m of Object.values(maps.data.maps)) mapId.set((mapsEn.data[m.name] || m.name).toLowerCase(), m.id);
  mapId.set('night factory', mapId.get('factory'));
  const traderId = new Map();
  for (const tr of Object.values(traders.data)) traderId.set((tradersEn.data[tr.name] || tr.name).toLowerCase(), tr.id);
  const knownTaskIds = new Set(Object.keys((await getJson('https://json.tarkov.dev/regular/tasks')).data.tasks));
  for (const id of Object.keys((await getJson('https://json.tarkov.dev/pve/tasks')).data.tasks)) knownTaskIds.add(id);

  const out = new Map();
  const warn = (...a) => console.warn('!', ...a);

  // 1) overlay additions (skip the ones it marks disabled, and made-up ids we can't map to a game id)
  const overlayTasks = [...Object.values(readJson5('tasksAdd.json5')), ...Object.values(readJson5('tasksAdd.pve.json5'))];
  for (const t of overlayTasks) {
    if (t.disabled) continue;
    const raw = rawTask(t);
    if (!isGameId(raw.id)) {
      warn('skipped (no game id):', t.id, t.name);
      continue;
    }
    raw.extra = { source: 'overlay' };
    out.set(raw.id, raw);
  }

  // 2) quests built from their wiki page
  for (const { id, page } of CONFIG.wiki) {
    if (out.has(id)) continue;
    const p = await wikiPage(page);
    if (!p) {
      warn('no wiki page:', page);
      continue;
    }
    const w = p.wikitext;
    const giver = plain(infobox(w, 'given by'));
    const locations = links(infobox(w, 'location')).map((n) => mapId.get(n.toLowerCase())).filter(Boolean);
    const objectives = objectiveLines(w).map((o, i) => {
      const onMaps = [...mapId.entries()].filter(([name]) => new RegExp(String.raw`\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\b`, 'i').test(o.text)).map(([, mid]) => mid);
      return {
        id: `${id}-w${i + 1}`,
        type: objectiveType(o.text),
        description: o.text,
        optional: o.optional,
        maps: [...new Set(onMaps.length ? onMaps : locations.length === 1 ? locations : [])],
        zones: [],
        possibleLocations: [],
      };
    });
    if (!traderId.get(giver.toLowerCase())) warn('unknown trader', giver, 'for', page);
    out.set(id, {
      id,
      name: p.title,
      normalizedName: p.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
      trader: traderId.get(giver.toLowerCase()) || giver,
      map: locations.length === 1 ? locations[0] : null,
      wikiLink: `${WIKI}/wiki/${encodeURIComponent(p.title.replace(/ /g, '_'))}`,
      minPlayerLevel: 0,
      kappaRequired: false,
      lightkeeperRequired: false,
      factionName: 'Any',
      experience: 0,
      taskRequirements: [],
      _previous: links(infobox(w, 'previous')),
      _previousAccept: /accept/i.test(infobox(w, 'previous')),
      neededKeys: [],
      finishRewards: { items: [], traderStanding: [], offerUnlock: [] },
      objectives,
      extra: { source: 'wiki' },
    });
  }

  // 3) wiki categories for every quest: event / no-longer-available quests
  const byName = new Map([...out.values()].map((t) => [t.name.toLowerCase(), t.id]));
  for (const t of out.values()) {
    const page = pageOfLink(t.wikiLink);
    const p = page && (await wikiPage(page));
    if (!p) {
      warn('no wiki page for', t.name, t.wikiLink);
      continue;
    }
    if (p.categories.includes('Event_content')) t.extra.event = true;
    if (p.categories.includes('Historical_content')) t.extra.historical = true;
    for (const prev of t._previous || []) {
      const pid = byName.get(prev.toLowerCase());
      if (pid) t.taskRequirements.push({ task: pid, status: t._previousAccept ? ['active', 'complete'] : ['complete'] });
    }
    delete t._previous;
    delete t._previousAccept;
  }
  for (const t of out.values()) {
    if (knownTaskIds.has(t.id)) warn('now on tarkov.dev (kept as a fallback):', t.id, t.name);
    // a prerequisite that no longer exists (removed quests) would keep the quest locked forever
    const gone = t.taskRequirements.filter((r) => !out.has(r.task) && !knownTaskIds.has(r.task));
    if (gone.length) warn('dropped missing prerequisites of', t.name, gone.map((r) => r.task).join(', '));
    t.taskRequirements = t.taskRequirements.filter((r) => !gone.includes(r));
  }

  const tasks = [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
  fs.writeFileSync(
    path.join(ROOT, 'src', 'data', 'extraTasks.json'),
    JSON.stringify(
      {
        note: 'Quests tarkov.dev does not serve. Built by scripts/build-extra-data.js from the MIT tarkov-data-overlay (TarkovTracker.org) and the Escape from Tarkov Wiki (CC BY-SA). Used only for ids tarkov.dev lacks.',
        builtAt: new Date().toISOString().slice(0, 10),
        tasks,
        questItems,
      },
      null,
      1,
    ),
  );
  console.log('extraTasks.json:', tasks.length, 'quests', `(${tasks.filter((t) => t.extra.historical).length} past events)`);

  // 4) story chapters
  const chapters = Object.values(readJson5('storyChapters.json5'))
    .sort((a, b) => a.order - b.order)
    .map((c) => ({
      id: c.id,
      name: c.name,
      order: c.order,
      wikiLink: c.wikiLink,
      chapterQuestId: c.chapterQuestId,
      autoStart: !!c.autoStart,
      partial: !!c.referenceCoverage?.partial,
      requires: (c.chapterRequirements || []).map((r) => r.id),
      description: c.description || null,
      notes: c.notes || null,
      endings: (c.endings || []).map((e) => ({ id: e.id, name: e.systemName.replace(/^EscapedFromTarkov/, '').replace(/([a-z])([A-Z])/g, '$1 $2') || e.systemName })),
      mapUnlocks: (c.mapUnlocks || []).map((u) => u.name).filter(Boolean),
      traderUnlocks: (c.traderUnlocks || []).map((u) => u.name).filter(Boolean),
      subQuests: [...new Set(c.objectives.map((o) => o.sourceQuestId).filter(Boolean))],
      objectives: c.objectives.map((o) => ({
        id: o.id,
        description: o.description,
        optional: o.type === 'optional',
        sourceQuestId: o.sourceQuestId || null,
        parent: o.parentObjectiveId || null,
        ending: o.endingId || null,
        unlocks: (o.unlocks || []).map((u) => u.name).filter(Boolean),
      })),
    }));
  fs.writeFileSync(
    path.join(ROOT, 'src', 'data', 'storyChapters.json'),
    JSON.stringify({ note: 'Story chapters. Built by scripts/build-extra-data.js from the MIT tarkov-data-overlay (TarkovTracker.org).', chapters }, null, 1),
  );
  console.log('storyChapters.json:', chapters.length, 'chapters,', chapters.reduce((n, c) => n + c.objectives.length, 0), 'steps');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
