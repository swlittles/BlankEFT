'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { TarkovData } = require('../src/main/tarkovData');

const HOURS = 60 * 60 * 1000;

test('data left open for hours is downloaded again; offline, the old data stays until it can be', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tqm-refresh-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const data = new TarkovData(dir);
  let downloads = 0;
  let online = true;
  data.fetchText = async (url) => {
    if (!online) throw new Error('offline');
    downloads++;
    if (url.endsWith('maps.json')) return '[]';
    const part = url.split('/').pop();
    return JSON.stringify({ data: { maps: { maps: {} }, tasks: { tasks: {} }, items: { items: {} }, barters: [] }[part] || {} });
  };
  const first = await data.load('pve');
  assert.deepStrictEqual(await data.refreshOld(), [], 'still fresh');
  const age = (hours) => {
    data.models.get('pve').fetchedAt -= hours * HOURS;
    for (const f of fs.readdirSync(dir)) if (f.endsWith('.json')) fs.utimesSync(path.join(dir, f), new Date(Date.now() - hours * HOURS), new Date(Date.now() - hours * HOURS));
  };

  age(7);
  online = false;
  assert.deepStrictEqual(await data.refreshOld(), []);
  assert.strictEqual(data.models.get('pve'), first, 'offline: old data kept');

  online = true;
  downloads = 0;
  data.armories = new Map([['pve', {}]]);
  assert.deepStrictEqual(await data.refreshOld(), ['pve']);
  assert.ok(downloads >= 9);
  assert.notStrictEqual(await data.load('pve'), first);
  assert.strictEqual(data.armories.size, 0, 'prices are worked out again');
  assert.deepStrictEqual(await data.refreshOld(), []);
});
