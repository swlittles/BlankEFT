'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { TarkovData } = require('../src/main/tarkovData');
const MAPS = require('../src/data/maps.json');

const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'index.html'), 'utf8');
const imgSrc = /img-src ([^;"]+)/.exec(html)[1].split(/\s+/);
const allowed = (url) => {
  const u = new URL(url);
  return imgSrc.some((s) => s === u.origin || (s.startsWith('https://*.') && u.protocol === 'https:' && u.hostname.endsWith(s.slice('https://*'.length))));
};

test('the page is allowed to load every interactive map\'s image tiles', () => {
  // Icebreaker went blank when tarkov.dev moved its tiles to maps.tarkov.dev and only assets.tarkov.dev was allowed
  const urls = MAPS.flatMap((g) => g.maps.filter((m) => m.projection === 'interactive').flatMap((m) => [m, ...(m.layers || [])].map((x) => x.tilePath))).filter(Boolean);
  assert.ok(urls.some((u) => u.includes('/icebreaker/')));
  assert.deepStrictEqual(urls.filter((u) => !allowed(u)), []);
  assert.ok(!allowed('https://eviltarkov.dev/x.png'));
});

test('map SVGs are only fetched from tarkov.dev and GitHub', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tqm-svg-'));
  try {
    const d = new TarkovData(dir);
    d.fetchText = async () => '<svg/>';
    assert.strictEqual(await d.svg('https://maps.tarkov.dev/svg/A.svg'), '<svg/>');
    for (const bad of ['https://eviltarkov.dev/A.svg', 'http://assets.tarkov.dev/A.svg', 'https://example.com/A.svg']) await assert.rejects(d.svg(bad), /Blocked SVG host/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a damaged cache file is downloaded again; a good stale one is used when offline', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tqm-cache-'));
  try {
    const d = new TarkovData(dir);
    fs.writeFileSync(path.join(dir, 'x.json'), '{"cut":');
    d.fetchText = async () => '{"ok":1}';
    assert.deepStrictEqual((await d.cachedJson('u', 'x.json')).json, { ok: 1 });
    d.fetchText = async () => {
      throw new Error('offline');
    };
    const r = await d.cachedJson('u', 'x.json', { force: true });
    assert.deepStrictEqual([r.json, r.stale], [{ ok: 1 }, true]);
    fs.writeFileSync(path.join(dir, 'x.json'), '{"cut":');
    await assert.rejects(d.cachedJson('u', 'x.json', { force: true }), /offline/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
