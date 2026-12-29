'use strict';
// Watches the game's Screenshots folder for new screenshots (their names carry your position).
const fs = require('fs');
const path = require('path');
const { parseScreenshotName } = require('./logParser');

/**
 * @param dir     the Screenshots folder
 * @param onShot  called with { x, y, z, yaw } for each new screenshot taken in a raid
 * @param onGone  called once if the folder is deleted or can't be watched any more
 * @returns { close() }; throws if the folder can't be watched at all
 */
function watchScreenshots(dir, { onShot, onGone }) {
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    watcher.close();
  };
  // Windows keeps firing events non-stop for a watched folder that was deleted, so stop at the first
  const gone = () => {
    if (closed) return;
    close();
    onGone?.();
  };
  const watcher = fs.watch(dir, (_event, filename) => {
    if (closed) return;
    if (!fs.existsSync(dir)) return gone();
    if (!filename || !/\.png$/i.test(filename)) return;
    // deleting or renaming an old screenshot reports its name too: that's not where you are now
    if (!fs.existsSync(path.join(dir, filename))) return;
    const p = parseScreenshotName(filename);
    if (p) onShot(p);
  });
  watcher.on('error', gone);
  return { close };
}

module.exports = { watchScreenshots };
