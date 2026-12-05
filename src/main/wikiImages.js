'use strict';
// Pictures from a quest's page on the Escape from Tarkov wiki (location shots, item spots...), so the
// Details panel can show them without opening the wiki. Fetched through the wiki's MediaWiki API.
const fs = require('fs');
const path = require('path');

const WIKI_HOST = 'escapefromtarkov.fandom.com';
const API = `https://${WIKI_HOST}/api.php`;
const MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const USER_AGENT = 'BlankEFT (desktop quest map)';
// the in-game quest banner, trader/item icons and the like
const SKIP_KEY = /QuestPicture|Banner|Icon|Logo|Portrait|Placeholder/i;
const MIN_WIDTH = 150;

/** "https://escapefromtarkov.fandom.com/wiki/Bad_Rep_Evidence" → "Bad_Rep_Evidence", or null. */
function pageFromLink(link) {
  try {
    const u = new URL(String(link));
    if (u.hostname !== WIKI_HOST) return null;
    const m = /^\/wiki\/(.+)$/.exec(u.pathname);
    return m ? decodeURIComponent(m[1]) : null;
  } catch {
    return null;
  }
}

const attr = (tag, name) => {
  const m = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return m ? m[1].replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#039;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>') : null;
};

/**
 * Pull the content pictures out of a parsed wiki page's HTML.
 * Returns [{ thumb, full, caption }] in page order, without duplicates.
 */
function parseWikiImages(html) {
  const out = [];
  const seen = new Set();
  for (const m of String(html || '').matchAll(/<img\b[^>]*>/g)) {
    const tag = m[0];
    const key = attr(tag, 'data-image-key') || '';
    const width = Number(attr(tag, 'width') || 0);
    const src = attr(tag, 'data-src') || attr(tag, 'src') || '';
    if (!src.startsWith('https://') || src.startsWith('data:')) continue;
    if (width < MIN_WIDTH || SKIP_KEY.test(key)) continue;
    if (seen.has(key || src)) continue;
    seen.add(key || src);
    const full = src.replace(/\/scale-to-width-down\/\d+/, '').replace(/\/smart\/width\/\d+\/height\/\d+/, '');
    const caption = (attr(tag, 'alt') || '').trim();
    out.push({ thumb: src, full, caption: caption && caption !== key.replace(/\.\w+$/, '') ? caption : '' });
  }
  return out;
}

const ENTITIES = { amp: '&', quot: '"', '#039': "'", '#39': "'", lt: '<', gt: '>', nbsp: ' ' };
/** HTML fragment → plain text. */
function htmlText(html) {
  return String(html || '')
    .replace(/<span class="mw-editsection[\s\S]*?<\/span><\/span>/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#?\w+);/g, (m, e) => ENTITIES[e] ?? (/^#\d+$/.test(e) ? String.fromCharCode(Number(e.slice(1))) : m))
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/**
 * A parsed wiki page split at its headings (h2-h4): [{ level, heading, text, images }] in page order.
 * Story chapter pages have a "Guide" with one heading per step and that step's pictures under it.
 */
function parseWikiSections(html) {
  html = String(html || '');
  const heads = [...html.matchAll(/<h([2-4])\b[^>]*>([\s\S]*?)<\/h\1>/g)];
  const out = [];
  for (let i = 0; i < heads.length; i++) {
    const m = heads[i];
    const body = html.slice(m.index + m[0].length, i + 1 < heads.length ? heads[i + 1].index : html.length);
    const heading = htmlText(m[2]).replace(/\[\]$/, '').trim();
    if (!heading || heading === 'Contents') continue;
    // paragraphs and list items (not picture galleries), as plain text
    const parts = [...body.matchAll(/<p>([\s\S]*?)<\/p>|<li>((?:(?!<li)[\s\S])*?)<\/li>/g)]
      .map((x) => (x[1] != null ? htmlText(x[1]) : x[2] && !/<img|gallery/.test(x[2]) ? `• ${htmlText(x[2])}` : ''))
      .filter((t) => t && t !== '•');
    out.push({ level: Number(m[1]), heading, text: parts.join('\n').slice(0, 2500), images: parseWikiImages(body) });
  }
  return out;
}

class WikiImages {
  constructor(cacheDir) {
    this.dir = path.join(cacheDir, 'wiki');
    fs.mkdirSync(this.dir, { recursive: true });
  }

  /**
   * Pictures for a wiki link: { page, images, sections, stale? }. Cached for a week; a stale cache
   * beats nothing. `sections` splits the page at its headings (see parseWikiSections).
   */
  async forLink(link) {
    const page = pageFromLink(link);
    if (!page) return { page: null, images: [] };
    const file = path.join(this.dir, `${page.replace(/[^a-z0-9_.-]/gi, '_').slice(0, 120)}.json`);
    let cached = null;
    try {
      cached = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      /* not cached */
    }
    // (caches from before sections were kept are fetched again)
    if (cached?.sections && Date.now() - cached.fetchedAt < MAX_AGE_MS) return { page, images: cached.images, sections: cached.sections };
    try {
      const url = `${API}?action=parse&format=json&prop=text&redirects=1&page=${encodeURIComponent(page)}`;
      const res = await fetch(url, { headers: { 'user-agent': USER_AGENT }, signal: AbortSignal.timeout(20000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (json.error) throw new Error(json.error.info || json.error.code);
      const html = json.parse?.text?.['*'];
      const images = parseWikiImages(html);
      const sections = parseWikiSections(html);
      fs.writeFileSync(file, JSON.stringify({ fetchedAt: Date.now(), images, sections }));
      return { page, images, sections };
    } catch (err) {
      if (cached) return { page, images: cached.images, sections: cached.sections || [], stale: true };
      return { page, images: [], sections: [], error: String(err.message || err) };
    }
  }
}

module.exports = { WikiImages, parseWikiImages, parseWikiSections, pageFromLink };
