'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { storyWarnings, storyProgress, StoryScanner } = require('../src/main/storyLog');
const Story = require('../src/renderer/story');
const { chapters } = require('../src/data/storyChapters.json');

const id = (n) => n.toString(16).padStart(24, '0');
const CH = { id: 'falling-skies', chapterQuestId: id(1), subQuests: [id(11), id(12), id(13), id(14)], objectives: [] };
const CH2 = { id: 'batya', chapterQuestId: id(2), subQuests: [id(21), id(22)], objectives: [] };
const warn = (target, quest) => `2026-12-04 13:14:00.000|1.3.5.1.48982|Warn|output|<b>Quest.</b> Can't find condition for target ${target} quest id: ${quest}`;

test('story warnings: the steps not reached yet, per chapter quest', () => {
  const text = [warn(id(13), id(1)), warn(id(14), id(1)), warn(id(13), id(1)), 'other line', warn(id(22), id(2))].join('\n');
  assert.deepStrictEqual(storyWarnings(text), { [id(1)]: [id(13), id(14)], [id(2)]: [id(22)] });
  assert.deepStrictEqual(storyWarnings('nothing here'), {});
});

test('story progress: in your latest session = in progress; dropped out = probably finished', () => {
  const scans = [
    { folder: 'a', time: 1, mode: 'pve', warnings: { [id(1)]: [id(12), id(13), id(14)], [id(2)]: [id(21), id(22)] } },
    { folder: 'b', time: 2, mode: 'pve', warnings: { [id(1)]: [id(14)] } },
    { folder: 'c', time: 3, mode: 'regular', warnings: { [id(2)]: [id(22)] } }, // other mode: ignored
    { folder: 'd', time: 4, mode: 'pve', warnings: {} }, // a session without story warnings doesn't count
  ];
  const p = storyProgress([CH, CH2], scans, 'pve');
  assert.strictEqual(p.latest, 2);
  assert.deepStrictEqual(p.chapters['falling-skies'], { seen: true, active: true, firstSeen: 1, lastSeen: 2, unreached: [id(14)], total: 4, reached: 3 });
  assert.strictEqual(p.chapters.batya.active, false);
  assert.strictEqual(p.chapters.batya.lastSeen, 1);
  assert.deepStrictEqual(storyProgress([CH], [], 'pve').chapters['falling-skies'], { seen: false, active: false });
});

test('story scanner: reads each session once, keeps results after the game deletes the logs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tqm-story-'));
  const logs = path.join(dir, 'Logs');
  const folder = 'log_2026.12.04_13-13-49_1.3.5.1.48982';
  fs.mkdirSync(path.join(logs, folder), { recursive: true });
  const file = path.join(logs, folder, '2026.12.04_13-13-49_1.3.5.1.48982 output_000.log');
  fs.writeFileSync(file, `${warn(id(13), id(1))}\n`);
  const cache = path.join(dir, 'story-scan.json');
  const sessions = [{ name: folder, time: 5, mode: 'pve' }];
  let scans = await new StoryScanner(cache).scan(logs, sessions);
  assert.deepStrictEqual(scans, [{ folder, time: 5, mode: 'pve', warnings: { [id(1)]: [id(13)] } }]);
  // the log grows: read again
  fs.appendFileSync(file, `${warn(id(14), id(1))}\n`);
  scans = await new StoryScanner(cache).scan(logs, sessions);
  assert.deepStrictEqual(scans[0].warnings, { [id(1)]: [id(13), id(14)] });
  // logs deleted: the cached result stays
  fs.rmSync(path.join(logs, folder), { recursive: true });
  scans = await new StoryScanner(cache).scan(logs, []);
  assert.deepStrictEqual(scans[0].warnings, { [id(1)]: [id(13), id(14)] });
  fs.rmSync(dir, { recursive: true });
});

test('chapter status: your mark wins, then the log hints', () => {
  const story = { chapters: { 'falling-skies': { seen: true, active: true, unreached: [id(14)] }, batya: { seen: true, active: false } }, manual: {} };
  assert.strictEqual(Story.chapterStatus(CH, story).status, 'started');
  assert.strictEqual(Story.chapterStatus(CH2, story).status, 'probablyDone');
  assert.strictEqual(Story.chapterStatus({ id: 'tour' }, story).status, 'unknown');
  assert.deepStrictEqual(Story.chapterStatus(CH2, { ...story, manual: { batya: 'completed' } }).source, 'manual');
  assert.strictEqual(Story.chapterStatus(CH, { ...story, manual: { 'falling-skies': 'none' } }).status, 'notStarted');
  const p = story.chapters['falling-skies'];
  assert.strictEqual(Story.stepNotReached({ sourceQuestId: id(14) }, p), true);
  assert.strictEqual(Story.stepNotReached({ sourceQuestId: id(13) }, p), false);
  assert.strictEqual(Story.stepNotReached({ sourceQuestId: id(14) }, { ...p, active: false }), false);
});

test('wiki guide: steps from the Guide section, sub-sections folded in, rewards left out', () => {
  const img = (n) => ({ thumb: `t${n}`, full: `f${n}`, caption: `c${n}` });
  const sections = [
    { level: 2, heading: 'Objectives', text: '• Locate the fallen plane', images: [img(0)] },
    { level: 2, heading: 'Guide', text: '', images: [] },
    { level: 3, heading: 'Locate the fallen plane', text: 'East Woods.', images: [img(1)] },
    { level: 4, heading: 'Woods', text: 'Near the sawmill.', images: [img(2)] },
    { level: 3, heading: 'Wait for the information from Prapor', text: 'Wait 30 minutes.', images: [] },
    { level: 4, heading: 'Rewards', text: '• 300,000 Roubles', images: [] },
    { level: 3, heading: 'Wait for the information from Prapor', text: 'Wait 3 hours.', images: [] },
    { level: 2, heading: 'Rewards', text: '', images: [img(3)] },
  ];
  const steps = Story.guideSteps(sections);
  assert.deepStrictEqual(steps.map((s) => s.heading), ['Locate the fallen plane', 'Wait for the information from Prapor', 'Wait for the information from Prapor']);
  assert.strictEqual(steps[0].text, 'East Woods.\nWoods: Near the sawmill.');
  assert.deepStrictEqual(steps[0].images.map((i) => [i.full, i.group]), [['f1', null], ['f2', 'Woods']]);
  assert.strictEqual(steps[1].text, 'Wait 30 minutes.');

  const objectives = [
    { id: 'a', description: 'Locate the fallen plane' },
    { id: 'b', description: 'Wait for the information from Prapor' },
    { id: 'c', description: 'Talk to Therapist' },
    { id: 'd', description: 'Wait for the information from Prapor' },
    { id: 'e', description: 'Locate the fallen plane on Woods' }, // shares a section with a
  ];
  const m = Story.matchGuide(objectives, steps);
  assert.strictEqual(m.byObjective.a, steps[0]);
  assert.strictEqual(m.byObjective.b, steps[1], 'repeated names pair up in order');
  assert.strictEqual(m.byObjective.d, steps[2]);
  assert.strictEqual(m.byObjective.c, undefined);
  assert.strictEqual(m.byObjective.e, steps[0]);
  assert.strictEqual(m.shared.e, true);
  assert.deepStrictEqual(m.unmatched, []);
});

test('bundled story chapters: every step has a game id and every chapter a wiki page', () => {
  assert.strictEqual(chapters.length, 10);
  for (const c of chapters) {
    assert.match(c.chapterQuestId, /^[0-9a-f]{24}$/);
    assert.match(c.wikiLink, /^https:\/\/escapefromtarkov\.fandom\.com\/wiki\//);
    assert.ok(c.objectives.length > 5, c.name);
    for (const o of c.objectives) assert.match(o.id, /^[0-9a-f]{24}$/);
  }
});

test('wiki guide: a step can match a sub-section, and different traders never match', () => {
  const steps = Story.guideSteps([
    { level: 2, heading: 'Guide', text: '', images: [] },
    { level: 3, heading: 'Secret TerraGroup facility The Lab', text: 'Use a transit.', images: [] },
    { level: 4, heading: 'Search the server room', text: 'Next to the hangar.', images: [{ thumb: 't', full: 'f', caption: 'Server room' }] },
    { level: 3, heading: 'Wait for the information from Prapor', text: '', images: [] },
  ]);
  const m = Story.matchGuide(
    [
      { id: 'a', description: 'Search the server room in The Lab' },
      { id: 'b', description: 'Wait for information from Therapist' },
    ],
    steps,
  );
  assert.strictEqual(m.byObjective.a.heading, 'Search the server room');
  assert.deepStrictEqual(m.byObjective.a.images.map((i) => i.full), ['f']);
  assert.strictEqual(m.byObjective.b, undefined);
  assert.deepStrictEqual(m.unmatched.map((g) => g.heading), ['Wait for the information from Prapor']);
});
