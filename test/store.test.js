'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../src/main/store');
const { watchScreenshots } = require('../src/main/screenshotWatcher');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tqm-store-'));

test('a damaged progress file is set aside and the last good copy is used', () => {
  const dir = tmp();
  const file = path.join(dir, 'progress.json');
  try {
    let s = new Store(dir);
    assert.strictEqual(s.recovered, null); // first run
    s.updateProfile('pve', (p) => (p.manual.quest = 'completed'));
    s.flush();
    s = new Store(dir); // a normal start keeps a copy
    assert.strictEqual(s.recovered, null);

    fs.writeFileSync(file, '{"profiles":{"pve":{"man');
    s = new Store(dir);
    assert.strictEqual(s.recovered, 'backup');
    assert.strictEqual(s.profile('pve').manual.quest, 'completed');
    assert.strictEqual(fs.readFileSync(path.join(dir, 'progress.damaged.json'), 'utf8'), '{"profiles":{"pve":{"man');

    fs.writeFileSync(file, '');
    fs.rmSync(path.join(dir, 'progress.bak.json'));
    s = new Store(dir);
    assert.strictEqual(s.recovered, 'empty');
    assert.strictEqual(s.settings.viewMode, 'pve');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('screenshots: new ones give a position, deleted ones do not, and a deleted folder is reported once', async () => {
  const dir = path.join(tmp(), 'Screenshots');
  fs.mkdirSync(dir);
  const name = (x) => path.join(dir, `2026-08-14[00-49]_${x}.50, 25.93, 137.28_0.04829, -0.64264, -0.03765, 0.76372_12.75 (0).png`);
  fs.writeFileSync(name(1), 'x');
  await sleep(100);
  const shots = [];
  let gone = 0;
  const w = watchScreenshots(dir, { onShot: (p) => shots.push(p.x), onGone: () => gone++ });
  try {
    fs.unlinkSync(name(1));
    await sleep(100);
    assert.deepStrictEqual(shots, []);
    fs.writeFileSync(name(2), 'x');
    await sleep(100);
    assert.deepStrictEqual([...new Set(shots)], [2.5]);
    fs.rmSync(dir, { recursive: true });
    await sleep(200);
    assert.strictEqual(gone, 1);
  } finally {
    w.close();
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  }
});
