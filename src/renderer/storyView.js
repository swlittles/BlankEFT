'use strict';
/* global S, escapeHtml, Story, QuestDetails */
// Story tab: the story chapters (Tour, Falling Skies, ...), their steps with tick boxes, and for each step
// the pictures and directions from the chapter's wiki guide. tarkov.dev has no story data: the steps
// come from TarkovTracker's MIT data overlay, the pictures and guide text from the Escape from Tarkov Wiki.

const SV = { chapters: null, loading: false, sel: null, wiki: new Map(), sig: '', pics: [] };
const SV_STATUS = {
  completed: ['Completed', 'You marked it completed'],
  started: ['In progress', ''],
  notStarted: ['Not started', 'You marked it not started'],
  probablyDone: ['Probably finished', ''],
  unknown: ['No sign in your logs', 'Your game logs never mentioned this chapter: not started yet, or finished before your oldest logs'],
};
const svDate = (t) => (t ? new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '');

function svStatusInfo(c) {
  const st = Story.chapterStatus(c, S.state.story);
  const p = st.progress;
  let tip = SV_STATUS[st.status][1];
  let sub = '';
  if (st.source === 'log' && st.status === 'started') {
    tip = 'Your latest game session still listed steps of this chapter you haven’t reached.';
    sub = p.total ? `${p.reached} of ${p.total} steps reached` : '';
  } else if (st.status === 'probablyDone') {
    tip = `Your game logs last listed open steps of this chapter on ${svDate(p.lastSeen)}. It stopped showing up after that, which usually means it’s finished (or you’ve reached all its steps).`;
    sub = `last open ${svDate(p.lastSeen)}`;
  } else if (st.source === 'manual' && st.status === 'started') tip = 'You marked it in progress';
  return { ...st, tip, sub };
}

function svChip(info) {
  return `<span class="chip sv-st-${info.status}" title="${escapeHtml(info.tip)}">${SV_STATUS[info.status][0]}${info.source === 'manual' ? ' ✎' : ''}</span>`;
}

async function svEnsure() {
  if (SV.chapters || SV.loading) return;
  SV.loading = true;
  try {
    SV.chapters = await window.tqm.storyChapters();
  } finally {
    SV.loading = false;
  }
  renderStory();
}

/** Pictures and guide text for the selected chapter's steps, from its wiki page (cached for a week). */
function svWiki(c) {
  if (SV.wiki.has(c.wikiLink)) return SV.wiki.get(c.wikiLink);
  SV.wiki.set(c.wikiLink, { loading: true });
  window.tqm
    .wikiImages(c.wikiLink)
    .catch((err) => ({ sections: [], error: String(err) }))
    .then((r) => {
      const steps = Story.guideSteps(r.sections || []);
      SV.wiki.set(c.wikiLink, { steps, match: Story.matchGuide(c.objectives, steps), error: r.error && !steps.length ? r.error : null, stale: !!r.stale });
      SV.sig = '';
      renderStory();
    });
  return SV.wiki.get(c.wikiLink);
}

function svPicsHtml(images, label) {
  if (!images.length) return '';
  const start = SV.pics.length;
  SV.pics.push(...images.map((p) => ({ full: p.full, caption: [label, p.group, p.caption].filter(Boolean).join(' · ') })));
  return `<div class="sv-pics">${images
    .map((p, i) => `<figure data-sv-pic="${start + i}" title="${escapeHtml([p.group, p.caption].filter(Boolean).join(' · ') || 'Enlarge')}"><img src="${escapeHtml(p.thumb)}" alt="" loading="lazy">${p.caption || p.group ? `<figcaption>${escapeHtml([p.group, p.caption].filter(Boolean).join(' · '))}</figcaption>` : ''}</figure>`)
    .join('')}</div>`;
}

function svGuideHtml(step, shared) {
  if (!step) return '';
  const text = step.text ? `<details class="sv-text"${shared ? '' : ' open'}><summary>Wiki guide${shared ? `: “${escapeHtml(step.heading)}”` : ''}</summary><p>${escapeHtml(step.text).replace(/\n/g, '<br>')}</p></details>` : '';
  return `${text}${svPicsHtml(step.images, step.heading)}`;
}

/** @param n the step number (optional steps under a main step get none) */
function svStepHtml(c, o, info, guide, n) {
  const done = info.status === 'completed' || !!S.state.objectivesDone?.[o.id];
  const notReached = Story.stepNotReached(o, info.progress);
  const ending = o.ending && c.endings.find((e) => e.id === o.ending);
  const tags = [
    o.optional ? '<span class="tag">Optional</span>' : '',
    ending ? `<span class="tag sv-ending" title="Only on this ending's route">Ending: ${escapeHtml(ending.name)}</span>` : '',
    notReached ? '<span class="muted small" title="The game hasn’t given you this step yet (from your latest game session)">not reached yet</span>' : '',
  ].join(' ');
  const unlocks = o.unlocks.length ? `<div class="small muted">Unlocks: ${escapeHtml(o.unlocks.join(', '))}</div>` : '';
  const step = guide?.match?.byObjective[o.id];
  return `<li class="sv-step${o.parent ? ' sv-sub' : ''}${done ? ' done' : ''}${notReached ? ' sv-later' : ''}"${o.parent ? '' : ` value="${n}"`}>
    <label class="sv-check"><input type="checkbox" data-sv-obj="${o.id}" ${done ? 'checked' : ''} ${info.status === 'completed' ? 'disabled title="The whole chapter is marked completed"' : ''}><span>${escapeHtml(o.description)}</span></label> ${tags}
    ${unlocks}
    ${svGuideHtml(step, guide?.match?.shared[o.id])}
  </li>`;
}

function svDetailHtml(c) {
  const info = svStatusInfo(c);
  const guide = svWiki(c);
  const manual = S.state.story?.manual?.[c.id] || '';
  const requires = c.requires.map((id) => SV.chapters.find((x) => x.id === id)?.name).filter(Boolean);
  const done = c.objectives.filter((o) => S.state.objectivesDone?.[o.id]).length;
  const more = guide?.match ? guide.match.unmatched.filter((s) => s.images.length) : [];
  const wikiNote = guide?.loading
    ? '<p class="muted small">Loading pictures from the wiki…</p>'
    : guide?.error
      ? '<p class="muted small">Couldn’t load the wiki guide. Check your connection; the steps below still work.</p>'
      : '';
  return `<header class="sv-head">
      <div>
        <h2>${escapeHtml(c.name)} ${svChip(info)}</h2>
        <div class="muted small">Chapter ${c.order}${requires.length ? ` · after ${escapeHtml(requires.join(', '))}` : c.autoStart ? ' · starts automatically' : ''}${info.sub ? ` · ${escapeHtml(info.sub)}` : ''} · ${done} of ${c.objectives.length} steps ticked</div>
      </div>
      <div class="sv-actions">
        <label class="ctl" title="BlankEFT can’t see story hand-ins, so set it here if the automatic guess is wrong">Status
          <select data-sv-status>
            <option value="" ${manual ? '' : 'selected'}>Automatic (from logs)</option>
            <option value="none" ${manual === 'none' ? 'selected' : ''}>Not started</option>
            <option value="started" ${manual === 'started' ? 'selected' : ''}>In progress</option>
            <option value="completed" ${manual === 'completed' ? 'selected' : ''}>Completed</option>
          </select>
        </label>
        <button data-sv-wiki title="Open the chapter on the Escape from Tarkov Wiki">Wiki</button>
      </div>
    </header>
    ${c.description ? `<p>${escapeHtml(c.description)}</p>` : ''}
    ${c.notes ? `<p class="sv-note">⚠ ${escapeHtml(c.notes)}</p>` : ''}
    ${c.mapUnlocks.length || c.traderUnlocks.length ? `<p class="small"><span class="muted">Unlocks</span> ${escapeHtml([...c.mapUnlocks, ...c.traderUnlocks].join(', '))}</p>` : ''}
    ${c.endings.length ? `<p class="small"><span class="muted">Endings</span> ${escapeHtml(c.endings.map((e) => e.name).join(' · '))}</p>` : ''}
    ${c.partial ? '<p class="muted small">Some later steps of this chapter aren’t known yet.</p>' : ''}
    ${wikiNote}
    <h3>Steps</h3>
    <ol class="sv-steps">${(() => {
      let n = 0;
      return c.objectives.map((o) => svStepHtml(c, o, info, guide, o.parent ? 0 : ++n)).join('');
    })()}</ol>
    ${more.length ? `<h3>More from the wiki guide</h3><p class="muted small">Guide sections not tied to a step above (other routes and extras).</p>${more.map((s) => `<div class="sv-more"><b>${escapeHtml(s.heading)}</b>${svGuideHtml(s, true)}</div>`).join('')}` : ''}
    <p class="muted small sv-credits">Steps: <a href="#" data-sv-link="https://github.com/tarkovtracker-org">TarkovTracker</a>’s tarkov-data-overlay (MIT). Pictures and guide text: the <a href="#" data-sv-link="${escapeHtml(c.wikiLink)}">Escape from Tarkov Wiki</a> (CC BY-SA). “In progress” and “steps reached” come from warnings in the game’s output log: BlankEFT can’t see story hand-ins, so tick steps yourself.</p>`;
}

function renderStory() {
  const el = document.getElementById('view-story');
  if (!SV.chapters) {
    el.innerHTML = '<p class="muted pad">Loading…</p>';
    svEnsure();
    return;
  }
  if (!SV.sel) {
    // start on the chapter you're working on
    SV.sel = (SV.chapters.find((c) => svStatusInfo(c).status === 'started') || SV.chapters[0]).id;
  }
  const c = SV.chapters.find((x) => x.id === SV.sel) || SV.chapters[0];
  const sig = JSON.stringify([SV.sel, S.state.story, c.objectives.map((o) => !!S.state.objectivesDone?.[o.id])]);
  if (sig === SV.sig) return;
  SV.sig = sig;
  const main = el.querySelector('.sv-main');
  const scroll = main && main.dataset.chapter === c.id ? main.scrollTop : 0;
  SV.pics = [];
  el.innerHTML = `<div class="sv">
      <aside class="sv-list">
        ${SV.chapters
          .map((x) => {
            const info = svStatusInfo(x);
            return `<button class="sv-item ${x.id === c.id ? 'on' : ''}" data-sv-chapter="${x.id}">
              <span class="sv-num">${x.order}</span>
              <span class="sv-name">${escapeHtml(x.name)}<span class="muted small">${escapeHtml(info.sub)}</span></span>
              ${svChip(info)}
            </button>`;
          })
          .join('')}
      </aside>
      <section class="sv-main" data-chapter="${c.id}">${svDetailHtml(c)}</section>
    </div>`;
  el.querySelector('.sv-main').scrollTop = scroll;
}

function wireStory() {
  const el = document.getElementById('view-story');
  el.addEventListener('click', (e) => {
    const item = e.target.closest('[data-sv-chapter]');
    if (item) {
      SV.sel = item.dataset.svChapter;
      return renderStory();
    }
    const pic = e.target.closest('[data-sv-pic]');
    if (pic) return QuestDetails.showPictures(SV.pics, Number(pic.dataset.svPic));
    if (e.target.closest('[data-sv-wiki]')) return window.tqm.openLink(SV.chapters.find((c) => c.id === SV.sel).wikiLink);
    const link = e.target.closest('[data-sv-link]');
    if (link) {
      e.preventDefault();
      window.tqm.openLink(link.dataset.svLink);
    }
  });
  el.addEventListener('change', (e) => {
    if (e.target.dataset.svObj) window.tqm.setObjective(e.target.dataset.svObj, e.target.checked);
    if (e.target.matches('[data-sv-status]')) window.tqm.setStory(SV.sel, e.target.value || null);
  });
}

window.StoryView = { render: renderStory, wire: wireStory };
