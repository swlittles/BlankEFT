'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { compactBounds } = require('../src/main/compactWindow');

const main = { workArea: { x: 0, y: 0, width: 1920, height: 1040 } };
const second = { workArea: { x: 1920, y: 0, width: 1280, height: 1000 } };

test('compact window: top right the first time, then where you left it', () => {
  assert.deepStrictEqual(compactBounds(null, [main], main), { x: 1488, y: 12, width: 420, height: 600 });
  const saved = { x: 2000, y: 300, width: 500, height: 700 };
  assert.deepStrictEqual(compactBounds(saved, [main, second], main), saved);
});

test('compact window: comes back on screen when its monitor is gone', () => {
  const saved = { x: 2000, y: 300, width: 500, height: 700 };
  assert.deepStrictEqual(compactBounds(saved, [main], main), compactBounds(null, [main], main));
});
