'use strict';
// Where the small "Compact" window goes. Pure, so the tests can check it without a screen.

const COMPACT_SIZE = { width: 420, height: 600 };
const COMPACT_MIN = { width: 320, height: 360 };

/**
 * @param saved     { x, y, width, height } from last time, or null
 * @param displays  [{ workArea }] the monitors connected now
 * @param current   the display the full window is on
 */
function compactBounds(saved, displays, current) {
  if (saved && ['x', 'y', 'width', 'height'].every((k) => Number.isFinite(saved[k]))) {
    // still on a connected monitor, with enough of its title bar in reach to drag it
    const reachable = displays.some(({ workArea: a }) => Math.min(saved.x + saved.width, a.x + a.width) - Math.max(saved.x, a.x) >= 120 && saved.y >= a.y - 8 && saved.y <= a.y + a.height - 40);
    if (reachable) return { x: saved.x, y: saved.y, width: Math.max(COMPACT_MIN.width, saved.width), height: Math.max(COMPACT_MIN.height, saved.height) };
  }
  const a = current.workArea;
  const width = Math.min(COMPACT_SIZE.width, a.width);
  const height = Math.min(COMPACT_SIZE.height, a.height);
  return { x: a.x + a.width - width - 12, y: a.y + 12, width, height };
}

module.exports = { compactBounds, COMPACT_MIN };
