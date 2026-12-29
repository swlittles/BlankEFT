'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { planRoute, stopNumbers, stepNumbers, mergePlans, buildLoadout, nearestSpawn, exitTarget } = require('../src/renderer/planner');

const M = 'map1';
const obj = (id, extra = {}) => ({ id, type: 'visit', description: id, maps: [M], zones: [], possibleLocations: [], items: [], useAny: [], requiredKeys: [], usingWeapon: [], usingWeaponMods: [], wearing: [], ...extra });
const zoneAt = (x, z) => ({ map: M, position: { x, y: 0, z }, outline: [] });

test('route visits stops nearest-first from the start and ends near the extract', () => {
  const tasks = [
    { id: 't1', name: 'Far', objectives: [obj('far', { zones: [zoneAt(100, 0)] })] },
    { id: 't2', name: 'Near', objectives: [obj('near', { zones: [zoneAt(10, 0)] })] },
    { id: 't3', name: 'Mid', objectives: [obj('mid', { zones: [zoneAt(50, 0)] }), obj('kill', { type: 'shoot' })] },
  ];
  const r = planRoute(tasks, M, { start: { x: 0, z: 0 }, end: { x: 120, z: 0 } });
  assert.deepStrictEqual(r.stops.map((s) => s.objective.id), ['near', 'mid', 'far']);
  assert.strictEqual(r.length, 120);
  assert.deepStrictEqual(r.anywhere.map((a) => a.objective.id), ['kill']);
});

test('stop numbers per quest match the numbered route, with every stop of a multi-stop quest', () => {
  const tasks = [
    { id: 't1', name: 'Two stops', objectives: [obj('far', { zones: [zoneAt(100, 0)] }), obj('near', { zones: [zoneAt(10, 0)] })] },
    { id: 't2', name: 'Middle', objectives: [obj('mid', { zones: [zoneAt(50, 0)] })] },
    { id: 't3', name: 'No spot', objectives: [obj('kill', { type: 'shoot' })] },
  ];
  const { stops } = planRoute(tasks, M, { start: { x: 0, z: 0 } });
  const nums = stopNumbers(stops);
  assert.deepStrictEqual([...stepNumbers(stops)], [['near', 1], ['mid', 2], ['far', 3]]); // and which step is which
  assert.deepStrictEqual([...nums], [['t1', [1, 3]], ['t2', [2]]]);
  assert.strictEqual(stopNumbers([{ hotspot: {}, point: {} }]).size, 0); // Scav-run stops aren't quests
});

test('objective with several candidate spots uses the closest one; done objectives are skipped', () => {
  const tasks = [{ id: 't', name: 'T', objectives: [obj('a', { zones: [zoneAt(500, 0), zoneAt(5, 5)] }), obj('b', { zones: [zoneAt(1, 1)] })] }];
  const r = planRoute(tasks, M, { start: { x: 0, z: 0 }, objectivesDone: { b: true } });
  assert.strictEqual(r.stops.length, 1);
  assert.deepStrictEqual(r.stops[0].point.position, { x: 5, y: 0, z: 5 });
});

test('loadout collects keys, plant items, markers, gear and quest items for this map', () => {
  const tasks = [
    {
      id: 't',
      name: 'Quest',
      neededKeys: [{ map: M, keys: ['key1'] }, { map: 'other', keys: ['key9'] }],
      objectives: [
        obj('p', { type: 'plantItem', items: ['wifi'], count: 2, requiredKeys: [['key2', 'key3']] }),
        obj('m', { type: 'mark', markerItem: 'ms2000' }),
        obj('s', { type: 'shoot', maps: [], usingWeapon: ['sv98'], wearing: [['paca']] }),
        obj('q', { type: 'plantQuestItem', questItem: { id: 'qi', name: 'Folder' } }),
        obj('elsewhere', { type: 'plantItem', maps: ['other'], items: ['nope'] }),
      ],
    },
  ];
  const l = buildLoadout(tasks, M);
  assert.deepStrictEqual(l.keys.map((k) => k.alts), [['key1'], ['key2', 'key3']]);
  assert.deepStrictEqual(l.bring.map((b) => [b.alts, b.count]), [[['wifi'], 2], [['ms2000'], 1]]);
  assert.deepStrictEqual(l.gear.map((g) => g.label), ['Weapon (any one)', 'Wear']);
  assert.strictEqual(l.questItems[0].item.name, 'Folder');
});

test('nearest spawn', () => {
  const n = nearestSpawn([{ position: { x: 0, z: 0 } }, { position: { x: 30, z: 40 } }], { x: 28, z: 41 });
  assert.deepStrictEqual(n.spawn.position, { x: 30, z: 40 });
  assert.ok(n.distance < 3);
});

test('extract objectives: pinned to the named exit or transit, or to your chosen extract', () => {
  const map = {
    id: M,
    extracts: [{ key: 'Gate_o', name: 'Courtyard Gate', position: { x: 40, y: 0, z: 0 } }, { key: 'E9', name: 'Klimov Street (Flare)', position: { x: 90, y: 0, z: 0 } }],
    transits: [{ key: 'TR_1', name: 'Transit to Shoreline', position: { x: 70, y: 0, z: 0 } }],
  };
  const named = obj('named', { type: 'extract', exitName: 'Gate_o', description: 'Survive and extract through the Courtyard Gate' });
  const spaced = obj('spaced', { type: 'extract', exitName: ' E9', description: 'Survive and extract through Klimov Street (Flare)' });
  const byName = obj('byName', { type: 'extract', description: 'Survive and extract from Map through Klimov Street (Flare)' });
  const transit = obj('transit', { type: 'extract', description: 'Use the transit from Customs to Shoreline (In one raid)' });
  const any = obj('any', { type: 'extract', description: 'Survive and extract from Shoreline' });
  const otherMap = obj('other', { type: 'extract', maps: ['elsewhere'], exitName: 'Gate_o' });
  assert.strictEqual(exitTarget(named, map).name, 'Courtyard Gate');
  assert.strictEqual(exitTarget(spaced, map).name, 'Klimov Street (Flare)');
  assert.strictEqual(exitTarget(byName, map).name, 'Klimov Street (Flare)');
  assert.strictEqual(exitTarget(transit, map).name, 'Transit to Shoreline');
  assert.strictEqual(exitTarget(any, map), null);
  assert.strictEqual(exitTarget(otherMap, map), null);

  const tasks = [{ id: 't', name: 'T', objectives: [named, transit, any] }];
  // no extract picked: "extract through any exit" has no spot yet
  let r = planRoute(tasks, M, { start: { x: 0, z: 0 }, map });
  assert.deepStrictEqual(r.stops.map((s) => s.objective.id), ['named', 'transit']);
  assert.deepStrictEqual(r.anywhere.map((a) => a.objective.id), ['any']);
  // with an extract picked it becomes the last stop, at that extract
  r = planRoute(tasks, M, { start: { x: 0, z: 0 }, end: { x: 100, z: 0 }, map });
  assert.deepStrictEqual(r.stops.map((s) => s.objective.id), ['named', 'transit', 'any']);
  assert.deepStrictEqual(r.stops[2].point.position, { x: 100, z: 0 });
});

test('plans made for two versions of a map are joined into one', () => {
  const day = { type: 'pmc', tasks: ['a', 'b'], start: null, extract: 'Gate 3', scav: null };
  const night = { type: 'scav', tasks: ['b', 'c'], start: { x: 1, z: 2 }, extract: 'Cellars', scav: { size: 'long' } };
  assert.deepStrictEqual(mergePlans(day, night), { type: 'pmc', tasks: ['a', 'b', 'c'], start: { x: 1, z: 2 }, extract: 'Gate 3', scav: { size: 'long' } });
  assert.strictEqual(mergePlans(undefined, night), night);
});
