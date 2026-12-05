'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { buildModel } = require('../src/main/tarkovData');
const { computeTaskStates } = require('../src/main/questState');
const extra = require('../src/data/extraTasks.json');

const empty = { data: {} };
const model = (tasks) =>
  buildModel({
    dataMode: 'pve',
    tasks: { data: { tasks, questItems: {} } },
    tasksEn: empty,
    maps: { data: { maps: {} } },
    mapsEn: empty,
    traders: { data: {} },
    tradersEn: empty,
    items: { data: { items: {} } },
    itemsEn: empty,
    barters: { data: [] },
    mapsConfig: [],
    extraTasks: extra,
  });

test('extra quests: added only where tarkov.dev has no quest with that id', () => {
  const fog = '6a7637fed31fb1191903fc07';
  let m = model({});
  const t = m.tasks.find((x) => x.id === fog);
  assert.strictEqual(t.name, 'Fog of War');
  assert.strictEqual(t.extra.source, 'wiki');
  assert.strictEqual(t.objectives.length, 3);
  assert.ok(m.tasks.some((x) => x.id === '6a8b8266f47489e5720a63b7' && x.name === 'Pay the Fare!'), 'overlay quest under its real game id');
  m = model({ [fog]: { id: fog, name: 'From tarkov.dev', trader: 'x', objectives: [] } });
  assert.deepStrictEqual(m.tasks.filter((x) => x.id === fog).map((x) => x.name), ['From tarkov.dev']);
});

test('extra quests: every id is a game id, every quest has a trader and objectives', () => {
  for (const t of extra.tasks) {
    assert.match(t.id, /^[0-9a-f]{24}$/, t.name);
    assert.ok(t.trader, t.name);
    assert.ok(t.objectives.length, t.name);
  }
});

test('past event quests stay locked unless your logs show them', () => {
  const m = model({});
  const fog = m.tasks.find((x) => x.id === '6a7637fed31fb1191903fc07');
  assert.strictEqual(fog.extra.historical, true);
  let st = computeTaskStates(m.tasks, []);
  assert.deepStrictEqual(st[fog.id], { status: 'locked', source: 'event' });
  st = computeTaskStates(m.tasks, [{ taskId: fog.id, status: 'finished', time: 1 }]);
  assert.strictEqual(st[fog.id].status, 'completed');
  assert.strictEqual(st['6a8b8266f47489e5720a63b7'].status, 'available', 'a live quest with no prerequisites');
});

test('a past event quest you started but never finished is no longer active', () => {
  const m = model({});
  const fog = '6a7637fed31fb1191903fc07';
  let st = computeTaskStates(m.tasks, [{ taskId: fog, status: 'started', time: 1 }]);
  assert.deepStrictEqual(st[fog], { status: 'locked', source: 'eventEnded', time: 1 });
  st = computeTaskStates(m.tasks, [{ taskId: fog, status: 'started', time: 1 }], { [fog]: 'started' });
  assert.strictEqual(st[fog].status, 'started', 'your own mark wins');
  st = computeTaskStates(m.tasks, [{ taskId: '6a8b8266f47489e5720a63b7', status: 'started', time: 1 }]);
  assert.strictEqual(st['6a8b8266f47489e5720a63b7'].status, 'started', 'live quests are unaffected');
});
