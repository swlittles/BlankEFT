'use strict';
// Story chapter hints from the game's output log (read only).
//
// tarkov.dev has no story data and the game logs no story hand-ins, but while a story chapter is in
// progress the game's output log warns, once per session,
//   "Can't find condition for target <step quest id> quest id: <chapter quest id>"
// for each step of that chapter you haven't reached yet (the game only sends a step once you reach it).
// So a chapter named in your latest session is in progress, fewer warnings means further along, and a
// chapter that stops showing up has been finished (or every step of it reached).
const fs = require('fs');
const path = require('path');

const WARN_RE = /Can't find condition for target ([0-9a-f]{24}) quest id: ([0-9a-f]{24})/g;
const NEEDLE = "Can't find condition for target";
const OUTPUT_RE = /output(_\d+)?\.log$/i;

/** { [chapter quest id]: [step quest ids not reached yet] } from one output log's text. */
function storyWarnings(text) {
  const out = {};
  if (!String(text).includes(NEEDLE)) return out;
  for (const m of String(text).matchAll(WARN_RE)) (out[m[2]] ||= new Set()).add(m[1]);
  return Object.fromEntries(Object.entries(out).map(([q, s]) => [q, [...s].sort()]));
}

/**
 * Where you are in each story chapter, for one game mode.
 * @param chapters  storyChapters.json chapters
 * @param scans     [{ folder, time, mode, warnings }] one per log session
 * @returns { latest: time of the newest session with story warnings, chapters: { [chapterId]: {
 *   seen, active, firstSeen, lastSeen, unreached: [step quest ids], reached, total } } }
 */
function storyProgress(chapters, scans, mode) {
  const chapterQuests = new Set(chapters.map((c) => c.chapterQuestId));
  const mine = scans.filter((s) => s.mode === mode && Object.keys(s.warnings || {}).some((q) => chapterQuests.has(q))).sort((a, b) => (a.time || 0) - (b.time || 0));
  const latest = mine[mine.length - 1] || null;
  const out = {};
  for (const c of chapters) {
    const seen = mine.filter((s) => s.warnings[c.chapterQuestId]);
    if (!seen.length) {
      out[c.id] = { seen: false, active: false };
      continue;
    }
    const last = seen[seen.length - 1];
    const steps = new Set(c.subQuests);
    const unreached = last.warnings[c.chapterQuestId].filter((id) => steps.has(id));
    out[c.id] = { seen: true, active: last === latest, firstSeen: seen[0].time, lastSeen: last.time, unreached, total: steps.size, reached: steps.size - unreached.length };
  }
  return { latest: latest ? latest.time : null, chapters: out };
}

/** Scans every session's output log once (cached by file size), then only sessions that changed. */
class StoryScanner {
  constructor(cacheFile) {
    this.file = cacheFile;
    try {
      this.cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    } catch {
      this.cache = {};
    }
  }

  /**
   * @param sessions [{ name, time, mode }] log folders
   * @returns [{ folder, time, mode, warnings }] for every session ever scanned: the results are kept
   *   after the game deletes old logs, so a chapter you finished long ago still shows as seen.
   */
  async scan(logsDir, sessions) {
    let dirty = false;
    for (const s of sessions) {
      const dir = path.join(logsDir, s.name);
      let files;
      try {
        files = (await fs.promises.readdir(dir)).filter((f) => OUTPUT_RE.test(f)).sort();
      } catch {
        continue;
      }
      let sig = '';
      for (const f of files) {
        try {
          sig += `${f}:${(await fs.promises.stat(path.join(dir, f))).size};`;
        } catch {
          /* gone */
        }
      }
      let entry = this.cache[s.name];
      if (!entry || entry.sig !== sig) {
        const warnings = {};
        for (const f of files) {
          let text;
          try {
            text = await fs.promises.readFile(path.join(dir, f), 'utf8');
          } catch {
            continue;
          }
          for (const [q, targets] of Object.entries(storyWarnings(text))) warnings[q] = [...new Set([...(warnings[q] || []), ...targets])].sort();
        }
        entry = this.cache[s.name] = { sig, time: s.time, mode: s.mode, warnings };
        dirty = true;
      } else if (s.mode && entry.mode !== s.mode) {
        entry.mode = s.mode;
        dirty = true;
      }
    }
    if (dirty) {
      try {
        fs.writeFileSync(this.file, JSON.stringify(this.cache));
      } catch {
        /* cache only */
      }
    }
    return Object.entries(this.cache).map(([folder, e]) => ({ folder, time: e.time, mode: e.mode, warnings: e.warnings }));
  }
}

module.exports = { storyWarnings, storyProgress, StoryScanner };
