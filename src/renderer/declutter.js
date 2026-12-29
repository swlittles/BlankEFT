'use strict';
// Keeps map labels and route badges from covering each other.
// Pure functions. Loaded in the renderer and by the Node tests.

const overlap = (a, b) => Math.max(0, Math.min(a.x + a.w / 2, b.x + b.w / 2) - Math.max(a.x - a.w / 2, b.x - b.w / 2)) * Math.max(0, Math.min(a.y + a.h / 2, b.y + b.h / 2) - Math.max(a.y - a.h / 2, b.y - b.h / 2));

/**
 * Finds a free place for each box, in order (earlier ones win).
 * @param items      [{ x, y, w, h, moves: [[dx, dy]] }] centre and size in pixels, and where else it may go, best first
 * @param obstacles  [{ x, y, w, h }] things that stay put
 * @returns [[dx, dy]] how far to move each item; the least covered place if none is free
 */
function declutter(items, obstacles = []) {
  const placed = [...obstacles];
  return items.map((it) => {
    let best = [0, 0];
    let bestCost = Infinity;
    for (const move of [[0, 0], ...it.moves]) {
      const box = { x: it.x + move[0], y: it.y + move[1], w: it.w, h: it.h };
      const cost = placed.reduce((sum, p) => sum + overlap(box, p), 0);
      if (cost < bestCost) {
        best = move;
        bestCost = cost;
      }
      if (!cost) break;
    }
    placed.push({ x: it.x + best[0], y: it.y + best[1], w: it.w, h: it.h });
    return best;
  });
}

// Route badges sit just above their spot; extra ones go beside or above it, nearest first, never below.
const STEP = 22;
const BADGE_MOVES = [];
for (let row = 0; row <= 4; row++) for (let col = -4; col <= 4; col++) if (row || col) BADGE_MOVES.push([col * STEP, -row * STEP]);
BADGE_MOVES.sort((a, b) => Math.hypot(...a) - Math.hypot(...b));

/** An extract's name starts right of its dot. Where else it can go, for a name this wide (px). */
function labelMoves(width) {
  const left = -(width + 20);
  const mid = -(width / 2 + 10);
  return [[left, 0], [mid, -17], [mid, 17], [0, -13], [0, 13], [left, -13], [left, 13], [0, -26], [0, 26], [left, -26], [left, 26], [mid, -34], [mid, 34]];
}

const Declutter = { declutter, labelMoves, BADGE_MOVES };
if (typeof module !== 'undefined' && module.exports) module.exports = Declutter;
if (typeof window !== 'undefined') window.Declutter = Declutter;
