'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { declutter, labelMoves, BADGE_MOVES } = require('../src/renderer/declutter');

const hits = (a, b) => Math.abs(a.x - b.x) < (a.w + b.w) / 2 && Math.abs(a.y - b.y) < (a.h + b.h) / 2;
const at = (item, [dx, dy]) => ({ ...item, x: item.x + dx, y: item.y + dy });
const apart = (boxes) => boxes.every((a, i) => boxes.slice(i + 1).every((b) => !hits(a, b)));

test('stops at the same spot are spread out; the first keeps its place and lone ones never move', () => {
  const badge = (x, y) => ({ x, y, w: 21, h: 21, moves: BADGE_MOVES });
  const items = [badge(100, 100), badge(100, 100), badge(101, 99), badge(400, 100), ...Array.from({ length: 8 }, () => badge(100, 100))];
  const moves = declutter(items);
  assert.deepStrictEqual(moves[0], [0, 0]);
  assert.deepStrictEqual(moves[3], [0, 0]);
  assert.ok(apart(items.map((it, i) => at(it, moves[i]))));
  assert.ok(moves.every(([, dy]) => dy <= 0), 'never down onto the spot itself');
});

test('extract names move off each other and off things that stay put', () => {
  const name = (x, y, w) => ({ x: x + 10 + w / 2, y, w, h: 15, moves: labelMoves(w) });
  const items = [name(0, 0, 90), name(30, 4, 120), name(32, 6, 80)];
  const dots = [[0, 0], [30, 4], [32, 6]].map(([x, y]) => ({ x, y, w: 12, h: 12 }));
  const placed = items.map((it, i) => at(it, declutter(items, dots)[i]));
  assert.ok(apart(placed));
  assert.ok(placed.every((p) => dots.every((d) => !hits(p, d))));
});

test('with no free place, the least covered one is used', () => {
  const [move] = declutter([{ x: 0, y: 0, w: 10, h: 10, moves: [[8, 0], [4, 0]] }], [{ x: 0, y: 0, w: 14, h: 14 }]);
  assert.deepStrictEqual(move, [8, 0]);
});
