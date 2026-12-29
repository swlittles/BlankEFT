'use strict';
/* global L, Declutter */
// Leaflet map that draws tarkov.dev's map art with the same game-coordinate projection
// tarkov.dev uses (projection logic adapted from the-hideout/tarkov-dev, MIT licensed).

const SVG_NS = 'http://www.w3.org/2000/svg';

function applyRotation(latLng, rotation) {
  if (!latLng.lng && !latLng.lat) return L.latLng(0, 0);
  if (!rotation) return latLng;
  const a = (rotation * Math.PI) / 180;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  const { lng: x, lat: y } = latLng;
  return L.latLng(x * sin + y * cos, x * cos - y * sin);
}

function getCRS(display) {
  let scaleX = 1;
  let scaleY = 1;
  let marginX = 0;
  let marginY = 0;
  if (display.transform) {
    scaleX = display.transform[0];
    scaleY = display.transform[2] * -1;
    marginX = display.transform[1];
    marginY = display.transform[3];
  }
  return L.extend({}, L.CRS.Simple, {
    transformation: new L.Transformation(scaleX, marginX, scaleY, marginY),
    projection: L.extend({}, L.Projection.LonLat, {
      project: (latLng) => L.Projection.LonLat.project(applyRotation(latLng, display.coordinateRotation)),
      unproject: (point) => applyRotation(L.Projection.LonLat.unproject(point), display.coordinateRotation * -1),
    }),
  });
}

const pos = (p) => [p.z, p.x];
const getBounds = (b) => (b ? L.latLngBounds([b[0][1], b[0][0]], [b[1][1], b[1][0]]) : undefined);

function scaledBounds(bounds, factor) {
  const cx = (bounds[0][0] + bounds[1][0]) / 2;
  const cy = (bounds[0][1] + bounds[1][1]) / 2;
  const w = (bounds[1][0] - bounds[0][0]) * factor;
  const h = (bounds[1][1] - bounds[0][1]) * factor;
  return [
    [cy - h / 2, cx - w / 2],
    [cy + h / 2, cx + w / 2],
  ];
}

function inExtentBounds(position, b) {
  const [x1, z1] = b[0];
  const [x2, z2] = b[1];
  return position.x >= Math.min(x1, x2) && position.x <= Math.max(x1, x2) && position.z >= Math.min(z1, z2) && position.z <= Math.max(z1, z2);
}

function onLayer(item, layer) {
  if (!layer.extents) return false;
  const top = item.top ?? item.position.y;
  const bottom = item.bottom ?? item.position.y;
  for (const ext of layer.extents) {
    if (top >= ext.height[0] && bottom < ext.height[1]) {
      if (!ext.bounds) return true;
      if (ext.bounds.some((b) => inExtentBounds(item.position, b))) return true;
    }
  }
  return false;
}

/** Strip anything executable from third-party SVG before it touches the page. */
function sanitizeSvg(text) {
  const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
  const root = doc.documentElement;
  if (!root || root.nodeName !== 'svg') throw new Error('Map SVG did not parse');
  for (const el of root.querySelectorAll('script, foreignObject, iframe, object, embed')) el.remove();
  for (const el of [root, ...root.querySelectorAll('*')]) {
    for (const attr of [...el.attributes]) {
      const v = attr.value.trim().toLowerCase();
      if (attr.name.toLowerCase().startsWith('on') || v.startsWith('javascript:')) el.removeAttribute(attr.name);
    }
  }
  return document.importNode(root, true);
}

class MapView {
  constructor(el, handlers) {
    this.el = el;
    this.handlers = handlers; // { popup(content, ctx) }
    this.map = null;
    this.display = null;
    this.apiMap = null;
    this.svgRoot = null;
    this.floor = null; // selected layer name or null for ground
    this.floorLayer = null;
    this.markerLayer = null;
    this.extractLayer = null;
    this.positionLayer = null;
    this.markerIndex = new Map(); // taskId -> [marker]
    this.loadToken = 0;
    this.routeBadges = []; // numbered stops, S and E: [{ marker, position }]
    this.lit = null; // { taskId, objectiveId } of the quest card under the pointer
  }

  /** In the small Compact window a whole map only fits when you can zoom out further than usual. */
  get minZoom() {
    return (this.display?.minZoom ?? 1) - (this.small ? 2 : 0);
  }

  setSmall(small) {
    this.small = small;
    this.map?.setMinZoom(this.minZoom);
  }

  get floors() {
    return (this.display?.layers || []).map((l) => l.name);
  }

  async show(apiMap, display) {
    const token = ++this.loadToken;
    if (this.map) {
      this.map.remove();
      this.map = null;
    }
    this.apiMap = apiMap;
    this.display = display;
    this.floor = null;
    this.floorLayer = null;
    this.svgRoot = null;
    this.lootSig = null;
    this.openPopupKey = null;
    this.walk = null; // walking-path grid for this map, built on first use
    this.lastRoute = null;
    this.extractMarkers = [];
    this.routeBadges = [];
    if (!display) return;

    const maxZoom = Math.max(7, display.maxZoom || 5);
    const map = L.map(this.el, {
      crs: getCRS(display),
      attributionControl: false,
      zoomControl: true,
      minZoom: this.minZoom,
      maxZoom,
      zoomSnap: 0.25,
      zoomDelta: 0.5,
      wheelPxPerZoomLevel: 90,
      renderer: L.svg({ padding: 0.5 }),
    });
    this.map = map;
    map.on('popupopen', (e) => (this.openPopupKey = e.popup._source?.options.popKey || null));
    map.on('popupclose', () => (this.openPopupKey = null));
    const bounds = getBounds(display.bounds);
    const maxBounds = scaledBounds(display.bounds, 1.5);
    const visible = map.getSize().x > 0 && map.getSize().y > 0;
    if (visible) map.setMaxBounds(maxBounds);
    map.fitBounds(bounds);
    // map labels grow as you zoom in, like on tarkov.dev
    let fitZoom = map.getZoom();
    const scaleLabels = () => {
      const px = Math.max(7, Math.min(40, 11 * Math.pow(2, (map.getZoom() - fitZoom) * 0.8)));
      this.el.style.setProperty('--label-px', `${px.toFixed(1)}px`);
    };
    map.on('zoom', scaleLabels);
    map.on('zoomend', () => this.spreadLabels());
    scaleLabels();
    // Opened while the map is hidden (another tab is showing): there's no size to fit to yet, so
    // resized() fits it once there is. (Max bounds wait too: with no size, Leaflet would start
    // panning back inside them and drag the map off centre.)
    const fit = () => {
      map.fitBounds(bounds, { animate: false });
      map.setMaxBounds(maxBounds);
      fitZoom = map.getZoom();
      scaleLabels();
    };
    this.pendingFit = visible ? null : fit;
    // map art sits below quest outlines/markers no matter when it finishes loading
    map.createPane('art').style.zIndex = 250;
    map.createPane('floorArt').style.zIndex = 260;
    map.createPane('labels').style.zIndex = 450;
    this.markerLayer = L.layerGroup().addTo(map);
    this.extractLayer = L.layerGroup().addTo(map);
    this.spawnLayer = L.layerGroup().addTo(map);
    this.lockLayer = L.layerGroup().addTo(map);
    this.bossLayer = L.layerGroup().addTo(map);
    this.bossMarkers = [];
    // loot spots can number in the thousands: draw them on a canvas, not as DOM elements
    this.lootRenderer = L.canvas({ padding: 0.5 });
    this.lootLayer = L.layerGroup().addTo(map);
    this.lootMarkers = [];
    this.routeLayer = L.layerGroup().addTo(map);
    this.positionLayer = L.layerGroup().addTo(map);

    if (display.svgPath) {
      try {
        const svgText = await window.tqm.getSvg(display.svgPath);
        if (token !== this.loadToken || this.map !== map) return;
        const inner = sanitizeSvg(svgText);
        const outer = document.createElementNS(SVG_NS, 'svg');
        outer.setAttribute('viewBox', inner.getAttribute('viewBox'));
        outer.appendChild(inner);
        for (const g of inner.children) {
          if (g.nodeName !== 'g' || !g.id) continue;
          if (g.id === display.svgLayer || g.dataset?.keepWithGroup === display.svgLayer) g.classList.add('base-layer');
          else g.classList.add('svg-floor', 'hidden-layer');
        }
        this.svgRoot = inner;
        L.svgOverlay(outer, display.svgBounds ? getBounds(display.svgBounds) : bounds, { className: 'map-art', pane: 'art' }).addTo(map);
        // a route drawn while the art was loading can now follow walking paths
        if (this.lastWalk && this.lastRoute) this.setRoute(this.lastRoute, { walk: true });
      } catch (err) {
        this.handlers.error?.(`Map image failed to load: ${err.message || err}`);
      }
    } else if (display.tilePath) {
      this.tileLayer(display.tilePath, { className: 'map-art' }).addTo(map);
    }

    for (const label of display.labels || []) {
      const size = label.size || 100;
      L.marker(pos({ x: label.position[0], z: label.position[1] }), {
        interactive: false,
        keyboard: false,
        pane: 'labels',
        icon: L.divIcon({
          className: 'map-label',
          html: `<div style="font-size:calc(var(--label-px, 11px) * ${size / 100});transform:translate(-50%,-50%) rotate(${label.rotation || 0}deg)">${escapeHtml(label.text)}</div>`,
          iconSize: [0, 0],
        }),
      }).addTo(map);
    }

  }

  /** Redraw markers, then open the popup you were reading again if its marker is still there. */
  keepPopup(draw) {
    const key = this.openPopupKey;
    draw();
    if (!key || !this.map || this.openPopupKey === key) return;
    for (const group of [this.markerLayer, this.extractLayer, this.lockLayer]) {
      const m = group.getLayers().find((l) => l.options.popKey === key);
      if (!m) continue;
      const opts = m.getPopup().options;
      opts.autoPan = false; // you haven't asked the map to move
      m.openPopup();
      opts.autoPan = true;
      return;
    }
  }

  /** The map's box on screen changed size (or it just became visible). */
  resized() {
    if (!this.map) return;
    this.map.invalidateSize({ pan: false });
    this.spreadLabels(); // (names have no width to measure while the map is hidden)
    const size = this.map.getSize();
    if (!this.pendingFit || !size.x || !size.y) return;
    this.pendingFit();
    this.pendingFit = null;
  }

  /** Image tiles for the current map. Says so once if none of them load, instead of leaving a blank map. */
  tileLayer(url, opts) {
    const layer = L.tileLayer(url, {
      tileSize: this.display.tileSize || 256,
      bounds: getBounds(this.display.bounds),
      minNativeZoom: this.display.minZoom ?? 1,
      maxNativeZoom: this.display.maxZoom,
      maxZoom: this.map.getMaxZoom(),
      ...opts,
    });
    let loaded = 0;
    let failed = 0;
    let told = false;
    layer.on('tileload', () => loaded++);
    layer.on('tileerror', () => failed++); // a few are normal: tarkov.dev leaves out empty tiles
    layer.on('load', () => {
      if (loaded || !failed || told) return;
      told = true;
      this.handlers.error?.(`Map image failed to load from ${new URL(url).hostname}. Check your connection, then pick the map again.`);
    });
    return layer;
  }

  floorFor(item) {
    for (const layer of this.display?.layers || []) if (onLayer(item, layer)) return layer.name;
    return null;
  }

  /** The floor you're on at a position. Where two floors' heights overlap, the one being shown wins. */
  floorAt(p) {
    const shown = (this.display?.layers || []).find((l) => l.name === this.floor);
    return shown && onLayer({ position: p }, shown) ? shown.name : this.floorFor({ position: p });
  }

  async setFloor(name) {
    if (!this.map) return;
    const map = this.map;
    this.floor = name || null;
    if (this.floorLayer) {
      this.floorLayer.remove();
      this.floorLayer = null;
    }
    const layer = (this.display.layers || []).find((l) => l.name === this.floor);
    if (this.svgRoot) {
      for (const g of this.svgRoot.children) {
        if (!g.classList.contains('svg-floor')) continue;
        g.classList.toggle('hidden-layer', !(layer && layer.svgLayer === g.id));
      }
      for (const g of this.svgRoot.querySelectorAll(':scope > .base-layer')) g.classList.toggle('dimmed', !!layer);
    }
    if (layer?.tilePath) {
      this.floorLayer = this.tileLayer(layer.tilePath, { className: 'floor-tiles', pane: 'floorArt' }).addTo(this.map);
    } else if (layer?.svgPath) {
      try {
        const inner = sanitizeSvg(await window.tqm.getSvg(layer.svgPath));
        if (this.map !== map || this.floor !== layer.name) return; // another floor or map was picked meanwhile
        const outer = document.createElementNS(SVG_NS, 'svg');
        outer.setAttribute('viewBox', inner.getAttribute('viewBox'));
        outer.appendChild(inner);
        this.floorLayer = L.svgOverlay(outer, getBounds(this.display.svgBounds || this.display.bounds), { className: 'floor-svg', pane: 'floorArt' }).addTo(this.map);
      } catch {
        /* ignore */
      }
    }
    this.el.classList.toggle('floor-selected', !!layer);
    this.refreshFloorDimming();
  }

  refreshFloorDimming() {
    for (const m of [...(this.extractMarkers || []), ...(this.lockMarkers || []), ...(this.bossMarkers || [])]) m.getElement()?.classList.toggle('off-floor', (m.options.floor || null) !== this.floor);
    for (const m of this.lootMarkers || []) {
      const off = (m.options.floor || null) !== this.floor;
      m.setStyle({ opacity: off ? 0.3 : 1, fillOpacity: off ? 0.25 : 0.9 });
    }
    for (const markers of this.markerIndex.values()) {
      for (const m of markers) {
        const off = (m.options.floor || null) !== this.floor;
        m.getElement()?.classList.toggle('off-floor', off);
        if (m.options.outlineLayer) m.options.outlineLayer.setStyle({ opacity: off ? 0.25 : 0.9 });
      }
    }
  }

  /**
   * @param {Array} entries [{ task, state, objective, kind: 'zone'|'item', item: {position, outline, top, bottom}, questItem }]
   */
  setQuestMarkers(entries) {
    if (!this.map) return;
    this.markerLayer.clearLayers();
    this.markerIndex.clear();
    for (const e of entries) {
      const floor = this.floorFor(e.item);
      let outlineLayer = null;
      if (e.kind === 'zone' && e.item.outline?.length) {
        outlineLayer = L.polygon(
          e.item.outline.map((v) => [v.z, v.x]),
          { className: `zone-outline status-${e.state.status}`, weight: 1.5, fillOpacity: 0.12, interactive: false }
        ).addTo(this.markerLayer);
      }
      const icon = L.divIcon({
        className: `quest-marker kind-${e.kind} status-${e.state.status}`,
        html: e.kind === 'item' ? '<span class="pin"><span class="dot"></span></span>' : '<span class="pin"></span>',
        iconSize: [22, 22],
        iconAnchor: [11, 11],
        popupAnchor: [0, -10],
      });
      const marker = L.marker(pos(e.item.position), { icon, riseOnHover: true, floor, outlineLayer, taskId: e.task.id, objectiveId: e.objective.id, popKey: `quest|${e.task.id}|${e.objective.id}|${pos(e.item.position)}` });
      marker.bindTooltip(`${escapeHtml(e.task.name)}<br><span class="tt-sub">${escapeHtml(e.questItem?.name || e.objective.description)}</span>`, {
        direction: 'top',
        offset: [0, -10],
        className: 'quest-tooltip',
      });
      marker.bindPopup(() => this.handlers.popup({ ...e, floor }), { maxWidth: 340, minWidth: 260, className: 'quest-popup' });
      marker.addTo(this.markerLayer);
      if (!this.markerIndex.has(e.task.id)) this.markerIndex.set(e.task.id, []);
      this.markerIndex.get(e.task.id).push(marker);
    }
    this.refreshFloorDimming();
    this.applyHighlight();
  }

  /** Light up a quest's markers and stops (or just one step's), and fade the others. null: back to normal. */
  highlight(taskId, objectiveId = null) {
    const next = taskId ? { taskId, objectiveId } : null;
    if (this.lit?.taskId === next?.taskId && this.lit?.objectiveId === next?.objectiveId) return;
    this.lit = next;
    this.applyHighlight();
  }

  applyHighlight() {
    const all = [...[...this.markerIndex.values()].flat(), ...this.routeBadges.map((b) => b.marker)];
    const ofTask = this.lit ? all.filter((m) => m.options.taskId === this.lit.taskId) : [];
    const ofStep = ofTask.filter((m) => m.options.objectiveId === this.lit.objectiveId);
    const on = new Set(ofStep.length ? ofStep : ofTask); // a step with no marker lights the whole quest
    this.el.classList.toggle('has-lit', on.size > 0);
    for (const m of all) {
      m.getElement()?.classList.toggle('lit', on.has(m));
      m.options.outlineLayer?.getElement()?.classList.toggle('lit', on.has(m));
    }
  }

  /**
   * Moves route badges and extract names apart where they'd cover each other. How crowded it gets
   * depends on the zoom, so this runs again after every zoom. (Once per frame, before it's painted.)
   */
  spreadLabels() {
    if (this.spreading) return;
    this.spreading = requestAnimationFrame(() => {
      this.spreading = null;
      this.spreadNow();
    });
  }

  spreadNow() {
    if (!this.map || !this.map.getSize().x) return;
    const at = (p) => this.map.latLngToLayerPoint(pos(p));
    const dot = (p, size) => ({ ...xy(at(p)), w: size, h: size });
    const xy = (pt) => ({ x: pt.x, y: pt.y });

    const badges = this.routeBadges.filter((b) => b.marker.getElement());
    const badgeBoxes = badges.map((b) => {
      const pt = at(b.position);
      return { x: pt.x, y: pt.y - 16, w: 21, h: 21, moves: Declutter.BADGE_MOVES };
    });
    // a badge shouldn't sit on another stop's spot either
    const moved = Declutter.declutter(badgeBoxes, badges.map((b) => dot(b.position, 8)));
    badges.forEach((b, i) => {
      const [dx, dy] = moved[i];
      const el = b.marker.getElement();
      el.querySelector('span').style.transform = dx || dy ? `translate(${dx}px, ${dy}px)` : '';
      // a line back to the spot (which is 16 px below the badge's usual centre)
      const line = el.querySelector('i');
      line.hidden = !dx && !dy;
      line.style.width = `${Math.hypot(dx, dy - 16)}px`;
      line.style.transform = `rotate(${Math.atan2(dy - 16, dx)}rad)`;
    });

    const names = (this.extractMarkers || []).map((m) => ({ m, el: m.getElement()?.querySelector('.ex-name') })).filter((n) => n.el);
    for (const n of names) n.width = n.el.offsetWidth;
    const shown = names.filter((n) => n.width);
    const nameBoxes = shown.map((n) => {
      const pt = this.map.latLngToLayerPoint(n.m.getLatLng());
      return { x: pt.x + 10 + n.width / 2, y: pt.y, w: n.width, h: 15, moves: Declutter.labelMoves(n.width) };
    });
    const taken = [
      ...badgeBoxes.map((b, i) => ({ ...b, x: b.x + moved[i][0], y: b.y + moved[i][1] })),
      ...shown.map((n) => ({ ...xy(this.map.latLngToLayerPoint(n.m.getLatLng())), w: 12, h: 12 })),
    ];
    Declutter.declutter(nameBoxes, taken).forEach(([dx, dy], i) => {
      shown[i].el.style.transform = dx || dy ? `translate(${dx}px, ${dy}px)` : '';
    });
  }

  /**
   * Extracts, labelled PMC / SCAV / SHARED. factions: which to show.
   * Hover shows requirements and the extract area; click opens handlers.extractPopup(ex).
   */
  setExtracts(extracts, show, factions = ['pmc', 'scav', 'shared']) {
    if (!this.map) return;
    this.extractLayer.clearLayers();
    this.extractMarkers = [];
    if (!show) return;
    const TAG = { pmc: 'PMC', scav: 'SCAV', shared: 'PMC+SCAV' };
    const KIND_ICON = window.EXTRACT_KINDS || {};
    for (const ex of extracts) {
      if (!ex.position) continue;
      const faction = ex.faction || 'shared';
      if (!factions.includes(faction)) continue;
      const area = ex.outline?.length
        ? L.polygon(
            ex.outline.map((v) => [v.z, v.x]),
            { className: `extract-area faction-${faction}`, weight: 1.5, fillOpacity: 0.18, interactive: false }
          )
        : null;
      const needs = [];
      if (ex.switches?.length) needs.push(`needs ${ex.switches.map((s) => s.name).join(', ')}`);
      if (ex.payment) needs.push('costs money');
      const m = L.marker(pos(ex.position), {
        icon: L.divIcon({
          className: `extract-marker faction-${faction}`,
          html: `<span class="ex-dot"></span><span class="ex-name">${(ex.kinds || []).map((k) => `<span class="ex-kind" title="${escapeHtml(KIND_ICON[k]?.label || k)}">${KIND_ICON[k]?.icon || ''}</span>`).join('')}${escapeHtml(ex.name)}<span class="ex-tag">${TAG[faction]}</span>${needs.length ? '<span class="ex-req">!</span>' : ''}</span>`,
          iconSize: [12, 12],
          iconAnchor: [6, 6],
        }),
        keyboard: false,
        riseOnHover: true,
        floor: this.floorFor(ex),
        popKey: `extract|${faction}|${ex.name}|${pos(ex.position)}`,
      });
      this.extractMarkers.push(m);
      m.bindTooltip(
        `<b>${escapeHtml(ex.name)}</b><br><span class="tt-sub">${(ex.kinds || []).map((k) => `${KIND_ICON[k]?.icon || ''} ${escapeHtml(KIND_ICON[k]?.label || k)} · `).join('')}${TAG[faction]} extract${needs.length ? ` · ${escapeHtml(needs.join(' · '))}` : ''} · click for details</span>`,
        { direction: 'top', offset: [0, -6], className: 'quest-tooltip' }
      );
      if (area) {
        m.on('mouseover', () => area.addTo(this.extractLayer));
        m.on('mouseout', () => area.remove());
      }
      m.bindPopup(() => this.handlers.extractPopup(ex), { maxWidth: 320, minWidth: 240, className: 'quest-popup' });
      m.addTo(this.extractLayer);
    }
    this.spreadLabels();
    this.refreshFloorDimming();
  }

  /**
   * Locked doors / trunks. entries: [{ lock, key, questNames: [] }]
   * Hover shows the key; click opens handlers.lockPopup(entry).
   */
  setLocks(entries, show) {
    if (!this.map) return;
    this.lockLayer.clearLayers();
    this.lockMarkers = [];
    if (!show) return;
    for (const e of entries) {
      const floor = this.floorFor(e.lock);
      const quest = e.questNames.length ? ' quest-key' : '';
      const m = L.marker(pos(e.lock.position), {
        icon: L.divIcon({
          className: `lock-marker lock-${e.lock.type}${quest}`,
          html: '<span>🔑</span>',
          iconSize: [20, 20],
          iconAnchor: [10, 10],
          popupAnchor: [0, -10],
        }),
        riseOnHover: true,
        floor,
        popKey: `lock|${e.lock.key}|${pos(e.lock.position)}`,
      });
      const tip = `<b>${escapeHtml(e.key?.name || 'Unknown key')}</b><br><span class="tt-sub">${e.lock.type === 'trunk' ? 'Car trunk' : 'Locked door'}${e.lock.needsPower ? ' · needs power' : ''}${floor ? ` · ${escapeHtml(floor)}` : ''}${e.questNames.length ? ' · needed for a quest' : ''}</span>`;
      m.bindTooltip(tip, { direction: 'top', offset: [0, -10], className: 'quest-tooltip' });
      m.bindPopup(() => this.handlers.lockPopup({ ...e, floor }), { maxWidth: 320, minWidth: 240, className: 'quest-popup' });
      m.addTo(this.lockLayer);
      this.lockMarkers.push(m);
    }
    this.refreshFloorDimming();
  }

  /**
   * Loot containers and loose-loot spots, coloured by category.
   * points: [{ c: category, n: label, p: {x,y,z}, x?: possible items }]
   */
  setLoot(points) {
    if (!this.map) return;
    this.lootLayer.clearLayers();
    this.lootMarkers = [];
    for (const l of points || []) {
      const cat = window.Loot?.CAT_BY_ID[l.c];
      const floor = this.floorFor({ position: l.p });
      const loose = !l.w;
      const m = L.circleMarker(pos(l.p), {
        renderer: this.lootRenderer,
        radius: loose ? 3.5 : 5,
        weight: loose ? 1 : 1.5,
        color: '#111',
        fillColor: cat?.color || '#999',
        fillOpacity: 0.9,
        floor,
      });
      const tip = `${cat ? cat.icon + ' ' : ''}<b>${escapeHtml(l.n)}</b>${l.x ? `<br><span class="tt-sub">Can spawn: ${escapeHtml(l.x)}</span>` : ''}${floor ? `<br><span class="tt-sub">${escapeHtml(floor)}</span>` : ''}`;
      m.bindTooltip(tip, { direction: 'top', offset: [0, -4], className: 'quest-tooltip' });
      m.addTo(this.lootLayer);
      this.lootMarkers.push(m);
    }
    this.refreshFloorDimming();
  }

  /** Spawn points (PMC or Scav). Clicking one calls handlers.spawnClick(spawn). */
  setSpawns(spawns, show, kind = 'pmc') {
    if (!this.map) return;
    this.spawnLayer.clearLayers();
    if (!show) return;
    for (const sp of spawns) {
      L.marker(pos(sp.position), {
        icon: L.divIcon({ className: `spawn-marker spawn-${kind}`, html: '<span></span>', iconSize: [12, 12], iconAnchor: [6, 6] }),
        keyboard: false,
      })
        .bindTooltip(`${kind === 'scav' ? 'Scav' : 'PMC'} spawn: click to start your route here`, { direction: 'top', offset: [0, -6] })
        .on('click', () => this.handlers.spawnClick?.(sp))
        .addTo(this.spawnLayer);
    }
  }

  /**
   * Boss spawn spots. spots: [{ label, position, bosses: [{ name, portrait, chance, mapChance, escorts }] }]
   * Hovering one lists the bosses that can spawn there.
   */
  setBosses(spots, show) {
    if (!this.map) return;
    this.bossLayer.clearLayers();
    this.bossMarkers = [];
    if (!show) return;
    for (const s of spots || []) {
      if (!s.position) continue;
      const floor = this.floorFor({ position: s.position });
      const top = s.bosses[0];
      const m = L.marker(pos(s.position), {
        icon: L.divIcon({ className: 'boss-marker', html: '<span>💀</span>', iconSize: [24, 24], iconAnchor: [12, 12] }),
        keyboard: false,
        zIndexOffset: 900,
        floor,
      });
      const rows = s.bosses
        .map(
          (b) => `<div class="boss-row">${b.portrait ? `<img src="${escapeHtml(b.portrait)}" alt="" />` : '<span class="boss-noimg">💀</span>'}<div><b>${escapeHtml(b.name)}</b> <span class="boss-chance">${escapeHtml(window.Bosses.pct(b.chance))}</span>${
            b.mapChance && Math.abs(b.mapChance - b.chance) > 0.05 ? `<span class="tt-sub"> · ${escapeHtml(window.Bosses.pct(b.mapChance))} per raid</span>` : ''
          }${b.groups > 1 ? `<span class="tt-sub"> · up to ${b.groups} groups</span>` : ''}${b.escorts ? `<br><span class="tt-sub">with ${escapeHtml(b.escorts)}</span>` : ''}</div></div>`,
        )
        .join('');
      const tip = `<div class="boss-tip"><div class="boss-title">💀 Boss spawn · <b>${escapeHtml(s.label)}</b>${floor ? ` <span class="tt-sub">(${escapeHtml(floor)})</span>` : ''}</div>${rows}<div class="tt-sub boss-foot">% = chance this boss spawns here in a raid</div></div>`;
      m.bindTooltip(tip, { direction: 'top', offset: [0, -12], className: 'quest-tooltip boss-tooltip' });
      m.addTo(this.bossLayer);
      this.bossMarkers.push(m);
      if (top) m.getElement()?.setAttribute('aria-label', `Boss spawn: ${s.bosses.map((b) => b.name).join(', ')}`);
    }
    this.refreshFloorDimming();
  }

  /**
   * Walking path through game positions, following the map art's walkable ground: { latlngs, meters },
   * or null when it isn't ready yet (the grid builds in the background and redraws the route) or the
   * map has no vector art (Lab, Labyrinth, Icebreaker), in which case straight lines are used.
   */
  walkPath(points) {
    const W = this.walk;
    if (!W) {
      this.buildWalkGrid();
      return null;
    }
    if (W.status !== 'ready') return null;
    const latlngs = [];
    let meters = 0;
    let prevGame = null;
    for (let i = 0; i < points.length - 1; i++) {
      const a = W.toCell(points[i]);
      const b = W.toCell(points[i + 1]);
      const key = Math.round(a.x) + ',' + Math.round(a.y) + '>' + Math.round(b.x) + ',' + Math.round(b.y);
      let cells = W.cache.get(key);
      if (cells === undefined) {
        const raw = window.Pathing.findPath(W.grid, W.w, W.h, a, b);
        cells = raw ? window.Pathing.smoothPath(W.grid, W.w, raw) : null;
        W.cache.set(key, cells);
      }
      // no way through (e.g. a stop out on the water): straight line for that leg
      const leg = cells ? cells.map((c) => W.toGame(c)) : [points[i], points[i + 1]];
      if (cells) {
        leg[0] = points[i];
        leg[leg.length - 1] = points[i + 1];
      }
      for (const g of i === 0 ? leg : leg.slice(1)) {
        if (prevGame) meters += Math.hypot(g.x - prevGame.x, g.z - prevGame.z);
        prevGame = g;
        latlngs.push(pos(g));
      }
    }
    return { latlngs, meters };
  }

  /** Redraws the map's ground level in walkability colours (see pathing.js) and reads it into a grid. */
  async buildWalkGrid() {
    if (this.walk || !this.map || !this.display) return;
    const map = this.map;
    const display = this.display;
    if (!display.svgPath) {
      this.walk = { status: 'none' }; // tile-only map art: nothing to read
      return;
    }
    if (!this.svgRoot) return; // art still loading: show() redraws the route once it's in
    this.walk = { status: 'building' };
    const walk = this.walk;
    try {
      const crs = map.options.crs;
      const b = getBounds(display.svgBounds || display.bounds);
      const box = L.bounds(crs.latLngToPoint(b.getNorthWest(), 0), crs.latLngToPoint(b.getSouthEast(), 0));
      const bw = box.max.x - box.min.x;
      const bh = box.max.y - box.min.y;
      const game = (pt) => {
        const ll = crs.pointToLatLng(pt, 0);
        return { x: ll.lng, z: ll.lat };
      };
      const g0 = game(box.min);
      const g1 = game(L.point(box.max.x, box.min.y));
      const metersW = Math.hypot(g1.x - g0.x, g1.z - g0.z);
      const CELL_M = 1.25;
      const k = Math.min(metersW / CELL_M, 1800) / bw; // grid cells per projected unit (width capped)
      const w = Math.max(1, Math.round(bw * k));
      const h = Math.max(1, Math.round(bh * k));

      // the ground level only, recoloured
      const clone = this.svgRoot.cloneNode(true);
      for (const el of clone.querySelectorAll('style')) el.remove();
      for (const g of [...clone.children]) if (g.classList && g.classList.contains('svg-floor')) g.remove();
      const svg = document.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('xmlns', SVG_NS);
      svg.setAttribute('viewBox', this.svgRoot.getAttribute('viewBox'));
      svg.setAttribute('width', String(w));
      svg.setAttribute('height', String(h));
      svg.setAttribute('shape-rendering', 'crispEdges');
      const style = document.createElementNS(SVG_NS, 'style');
      style.textContent = window.Pathing.RASTER_CSS;
      svg.appendChild(style);
      svg.appendChild(clone);
      const img = new Image();
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(svg));
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(img, 0, 0, w, h);
      const grid = window.Pathing.classify(ctx.getImageData(0, 0, w, h).data, w, h);
      if (this.walk !== walk || this.map !== map) return; // map changed meanwhile
      Object.assign(walk, {
        status: 'ready',
        grid,
        w,
        h,
        cellMeters: metersW / w,
        cache: new Map(),
        toCell: (p) => {
          const pt = crs.latLngToPoint(L.latLng(p.z, p.x), 0);
          return { x: ((pt.x - box.min.x) / bw) * w - 0.5, y: ((pt.y - box.min.y) / bh) * h - 0.5 };
        },
        toGame: (c) => game(L.point(box.min.x + ((c.x + 0.5) / w) * bw, box.min.y + ((c.y + 0.5) / h) * bh)),
      });
      if (this.lastWalk && this.lastRoute) {
        this.setRoute(this.lastRoute, { walk: true });
        if (this.handlers.walkReady) this.handlers.walkReady(this.walkMeters);
      }
    } catch (err) {
      walk.status = 'none';
      console.warn('walking-path grid failed', err);
    }
  }

  /** Planned route: start → numbered stops → extract. */
  setRoute(route, { walk = false } = {}) {
    if (!this.map) return;
    this.lastRoute = route;
    this.lastWalk = walk;
    this.routeLayer.clearLayers();
    this.routeBadges = [];
    this.walkMeters = null;
    this.spreadLabels(); // extract names can go back to where badges were
    if (!route || (!route.stops.length && !route.start && !route.candidates?.length)) return this.applyHighlight();
    const stops = [];
    if (route.start) stops.push(route.start);
    for (const s of route.stops) stops.push(s.point.position);
    if (route.end) stops.push(route.end);
    let pts = stops.map(pos);
    let walked = false;
    if (walk && stops.length > 1) {
      const w = this.walkPath(stops);
      if (w) {
        pts = w.latlngs;
        this.walkMeters = Math.round(w.meters);
        walked = true;
      }
    }
    if (pts.length > 1) {
      L.polyline(pts, { className: 'route-line-shadow', weight: 7, interactive: false }).addTo(this.routeLayer);
      L.polyline(pts, { className: walked ? 'route-line walked' : 'route-line', weight: 3, dashArray: walked ? '2 7' : '8 7', interactive: false }).addTo(this.routeLayer);
    }
    const badge = (p, text, cls, extra, ids) => {
      const m = L.marker(pos(p), {
        zIndexOffset: cls === 'cand' ? 1400 : 1500,
        interactive: !!extra,
        ...ids,
        icon: L.divIcon({ className: `route-badge ${cls}`, html: `<i hidden></i><span>${text}</span>`, iconSize: [20, 20], iconAnchor: [10, 26] }),
      }).addTo(this.routeLayer);
      if (extra?.tip) m.bindTooltip(extra.tip, { direction: 'top', offset: [0, -26], className: 'quest-tooltip' });
      if (extra?.click) m.on('click', extra.click);
      if (cls !== 'cand') this.routeBadges.push({ marker: m, position: p });
    };
    // Scav runs: other loot hotspots you could add (click toggles them in or out of the route)
    for (const c of route.candidates || []) badge(c.position, '+', 'cand', { tip: c.tip, click: () => this.handlers.hotspotClick?.(c.id) });
    if (route.start) badge(route.start, 'S', 'start');
    route.stops.forEach((s, i) =>
      badge(s.point.position, i + 1, 'stop', s.tip ? { tip: s.tip, click: s.id ? () => this.handlers.hotspotClick?.(s.id) : null } : null, { taskId: s.task?.id, objectiveId: s.objective?.id })
    );
    if (route.end) badge(route.end, 'E', 'end');
    this.applyHighlight();
  }

  /** Where the map is looking, for goTo() later. */
  viewpoint() {
    return this.map && { map: this.apiMap?.id, center: this.map.getCenter(), zoom: this.map.getZoom() };
  }

  goTo(view) {
    if (this.map && view && view.map === this.apiMap?.id) this.jump(() => this.map.setView(view.center, view.zoom, { animate: false }));
    else this.fitAll();
  }

  fitAll() {
    if (this.map) this.jump(() => this.map.fitBounds(getBounds(this.display.bounds), { animate: false }));
  }

  /** Move the map at once. (Max bounds are off meanwhile: Leaflet may still be panning back inside them after a resize, and that would carry on from the new place.) */
  jump(move) {
    this.map.setMaxBounds(null);
    move();
    this.map.setMaxBounds(scaledBounds(this.display.bounds, 1.5));
  }

  panTo(p) {
    this.map?.panTo(pos(p));
  }

  /** Returns whether there was a route to show. */
  fitRoute(route) {
    if (!this.map || !route) return false;
    const pts = [...(route.start ? [pos(route.start)] : []), ...route.stops.map((s) => pos(s.point.position)), ...(route.end ? [pos(route.end)] : [])];
    if (pts.length) this.map.flyToBounds(L.latLngBounds(pts).pad(0.25), { duration: 0.6, maxZoom: (this.display.maxZoom || 5) + 0.5 });
    return pts.length > 0;
  }

  flyTo(p) {
    if (this.map && p) this.map.flyTo(pos(p), Math.max(this.map.getZoom(), (this.display.maxZoom || 5) - 0.5), { duration: 0.5 });
  }

  /** A ring that pulses at a spot for a moment, so you see where the map just went. */
  ping(p) {
    if (!this.map) return;
    const m = L.marker(pos(p), { interactive: false, keyboard: false, zIndexOffset: 1450, icon: L.divIcon({ className: 'map-ping', html: '<span></span>', iconSize: [44, 44], iconAnchor: [22, 22] }) }).addTo(this.map);
    setTimeout(() => m.remove(), 2600);
  }

  setPosition(p) {
    if (!this.map) return;
    this.positionLayer.clearLayers();
    if (!p) return;
    let add = this.display.coordinateRotation || 0;
    if (add === 90 || add === 270) add += 180;
    const rotation = (p.yaw ?? 0) + add;
    L.marker(pos(p), {
      zIndexOffset: 2000,
      interactive: false,
      icon: L.divIcon({
        className: 'player-marker',
        html: p.yaw == null ? '<div class="arrow no-dir"></div>' : `<div class="arrow" style="transform: rotate(${rotation}deg)"></div>`,
        iconSize: [28, 28],
        iconAnchor: [14, 14],
      }),
    }).addTo(this.positionLayer);
  }

  focusTask(taskId) {
    const markers = this.markerIndex.get(taskId);
    if (!markers?.length || !this.map) return false;
    const b = L.latLngBounds(markers.map((m) => m.getLatLng()));
    this.map.flyToBounds(b.pad(0.6), { maxZoom: Math.min(this.map.getMaxZoom(), (this.display.maxZoom || 5) + 0.5), duration: 0.6 });
    if (markers[0].options.floor !== this.floor) this.handlers.floorChange?.(markers[0].options.floor);
    setTimeout(() => this.markerIndex.get(taskId)?.[0]?.openPopup(), 650); // (markers may have been redrawn meanwhile)
    return true;
  }

  focusPosition(p) {
    if (this.map && p) this.map.flyTo(pos(p), Math.max(this.map.getZoom(), (this.display.maxZoom || 5) - 1), { duration: 0.5 });
  }
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

window.MapView = MapView;
window.escapeHtml = escapeHtml;
