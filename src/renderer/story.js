'use strict';
// Story chapters: status from your logs and marks, and matching each step to its part of the chapter's
// wiki guide (pictures and text). Pure functions. Loaded in the renderer and by the Node tests.

const STORY_STOP = new Set('the a an to of on in at and or for with from your you any about by is be it its that this as into one all'.split(' '));
const storyWords = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/\(optional\)/g, ' ')
    .replace(/[’']/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((w) => w && !STORY_STOP.has(w));

// Names that tell otherwise alike steps apart ("Wait for information from Prapor / from Therapist",
// "... on Woods / on Shoreline"): when both name some and none match, they're different steps.
const STORY_NAMES = new Set('prapor therapist skier mechanic jaeger ragman peacekeeper fence lightkeeper ref btr kerman woods customs shoreline lighthouse reserve interchange streets factory lab labs terminal zero'.split(' '));

/** 0..1: how alike two step names are (shared words over the longer one's words). */
function wordSimilarity(a, b) {
  const A = new Set(storyWords(a));
  const B = new Set(storyWords(b));
  if (!A.size || !B.size) return 0;
  const nA = [...A].filter((w) => STORY_NAMES.has(w));
  const nB = [...B].filter((w) => STORY_NAMES.has(w));
  if (nA.length && nB.length && !nA.some((w) => B.has(w))) return 0;
  let n = 0;
  for (const w of A) if (B.has(w)) n++;
  return n / Math.max(A.size, B.size);
}

/** Like wordSimilarity, but a wiki heading that joins two steps ("Locate X/Search Y") matches either. */
function stepSimilarity(step, heading) {
  const parts = String(heading || '').split('/');
  return Math.max(wordSimilarity(step, heading), ...(parts.length > 1 ? parts.map((p) => wordSimilarity(step, p)) : []));
}

/**
 * The step-by-step guide of a story chapter's wiki page: every h3 under "Guide", with the pictures and
 * text of its h4 sub-sections (e.g. one per map) folded in, and those sub-sections on their own in
 * `subs` (some pages give a step its own h4). Reward lists are left out.
 * @param sections [{ level, heading, text, images }] (wikiImages.parseWikiSections)
 * @returns [{ heading, text, images: [{ thumb, full, caption, group }], subs: [{ heading, text, images }] }]
 */
function guideSteps(sections) {
  const steps = [];
  const hasGuide = sections.some((s) => s.level === 2 && /^guide$/i.test(s.heading));
  let inGuide = !hasGuide;
  let cur = null;
  for (const s of sections) {
    if (s.level === 2) {
      inGuide = !hasGuide || /^guide$/i.test(s.heading);
      cur = null;
      continue;
    }
    if (!inGuide) continue;
    if (s.level === 3) {
      cur = { heading: s.heading, text: s.text || '', images: s.images.map((i) => ({ ...i, group: null })), subs: [] };
      steps.push(cur);
    } else if (cur && !/^rewards?$/i.test(s.heading)) {
      if (s.text) cur.text += `${cur.text ? '\n' : ''}${s.heading}: ${s.text}`;
      cur.images.push(...s.images.map((i) => ({ ...i, group: s.heading })));
      cur.subs.push({ heading: s.heading, text: s.text || '', images: s.images.map((i) => ({ ...i, group: null })) });
    }
  }
  return steps;
}

/**
 * Pair each chapter step with the wiki guide step (or sub-section) of (nearly) the same name. Each is
 * used once; on a tie the one that comes next in the guide wins, so repeated names ("Wait for the
 * information from Prapor") pair up in order.
 * @returns { byObjective: { [objectiveId]: guideStep }, shared: { [objectiveId]: true }, unmatched: [guideStep] }
 */
function matchGuide(objectives, guide, min = 0.6) {
  // every guide step, each followed by its sub-sections
  const steps = guide.flatMap((g) => [g, ...(g.subs || []).map((x) => ({ ...x, parent: g }))]);
  const used = new Set();
  const byObjective = {};
  let cursor = 0;
  for (const o of objectives) {
    let best = -1;
    let bestScore = min - 1e-9;
    for (let i = 0; i < steps.length; i++) {
      if (used.has(i)) continue;
      const score = stepSimilarity(o.description, steps[i].heading) + (i >= cursor ? 1e-6 : 0);
      if (score > bestScore) {
        best = i;
        bestScore = score;
      }
    }
    if (best >= 0) {
      used.add(best);
      byObjective[o.id] = steps[best];
      cursor = best + 1;
    }
  }
  // One guide section often covers two steps ("Locate and repair the equipment..."): steps still
  // without one share the closest section, if it's a clear match.
  const shared = {};
  for (const o of objectives) {
    if (byObjective[o.id]) continue;
    let best = -1;
    let bestScore = 0.7 - 1e-9;
    for (let i = 0; i < steps.length; i++) {
      const score = stepSimilarity(o.description, steps[i].heading);
      if (score > bestScore) {
        best = i;
        bestScore = score;
      }
    }
    if (best >= 0) {
      byObjective[o.id] = steps[best];
      shared[o.id] = true;
    }
  }
  const usedSteps = new Set([...used].map((i) => steps[i].parent || steps[i]));
  return { byObjective, shared, unmatched: guide.filter((g) => !usedSteps.has(g)) };
}

/**
 * A chapter's status: your own mark wins, then the log hints (see src/main/storyLog.js).
 * @param story state.story: { chapters: { [id]: progress }, manual: { [id]: status } }
 * @returns { status: 'completed'|'started'|'notStarted'|'probablyDone'|'unknown', source: 'manual'|'log'|'none', progress }
 */
function chapterStatus(chapter, story) {
  const manual = story?.manual?.[chapter.id];
  const progress = story?.chapters?.[chapter.id] || { seen: false, active: false };
  if (manual === 'completed') return { status: 'completed', source: 'manual', progress };
  if (manual === 'started') return { status: 'started', source: 'manual', progress };
  if (manual === 'none') return { status: 'notStarted', source: 'manual', progress };
  if (progress.active) return { status: 'started', source: 'log', progress };
  if (progress.seen) return { status: 'probablyDone', source: 'log', progress };
  return { status: 'unknown', source: 'none', progress };
}

/** Has the game not given you this step yet? (Only known while the chapter is in progress.) */
function stepNotReached(objective, progress) {
  return !!(progress?.active && objective.sourceQuestId && progress.unreached?.includes(objective.sourceQuestId));
}

const Story = { stepSimilarity, guideSteps, matchGuide, chapterStatus, stepNotReached };
if (typeof module !== 'undefined' && module.exports) module.exports = Story;
if (typeof window !== 'undefined') window.Story = Story;
