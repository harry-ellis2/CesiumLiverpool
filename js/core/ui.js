// UI framework: a collapsible side panel made of sections, plus an info panel,
// legends, a status line and toasts. Controls bind two-way to settings keys, so
// a feature only declares its settings and the UI stays in sync (including when
// a quality preset changes many settings at once).
//
//   const sec = ui.section('water', 'Water', { icon: '🌊', order: 40 });
//   sec.toggle('Animated water', 'water.enabled', { cost: 'medium', hint: 'Ripples and reflections on the Mersey' });
//   sec.slider('Water level', 'water.height', { min: -5, max: 10, step: 0.1, unit: 'm' });
//   sec.select('Style', 'water.style', [{ value: 'a', label: 'A' }]);
//   sec.button('Do thing', () => ...);
//   sec.note('Some help text');
//   sec.body  // a plain <div> for custom content
//   sec.reveal() // open it and scroll to it
//
// `cost` marks options that cost frame rate: 'low' | 'medium' | 'high'. It is
// shown as a coloured badge so users on weak machines know what to turn off.

import { settings } from './settings.js';
import { events } from './events.js';

// The panel's sections are listed under these headings. A section names its
// group with { group }, and is sorted by `order` inside it.
export const GROUPS = [
  { id: 'explore', title: 'Explore' },
  { id: 'tools', title: 'Tools' },
  { id: 'environment', title: 'Environment' },
  { id: 'life', title: 'City life' },
  { id: 'travel', title: 'Getting around' },
  { id: 'data', title: 'City data' },
  { id: 'play', title: 'Play' },
  { id: 'system', title: 'Settings & help' },
];
const groupIndex = (id) => {
  const i = GROUPS.findIndex((g) => g.id === id);
  return i < 0 ? GROUPS.length : i;
};

const sections = [];
/**
 * Greyed-out stand-ins for sections whose feature hasn't loaded yet (made by
 * ui.loading.start from the metadata in js/features/index.js), by section id:
 * { id, feature, title, icon, group, order, root, failed }. ui.section() puts
 * the real section in its place; a feature that fails leaves it, marked failed.
 */
const placeholders = new Map();
let panelBody, statusEl, infoEl, legendsEl, toastsEl, windowsEl, loaderEl;

const bySlot = (a, b) => groupIndex(a.group) - groupIndex(b.group) || a.order - b.order;
/** Sections and placeholders, in display order. */
const slots = () => [...sections, ...placeholders.values()].sort(bySlot);

/** Put a section's (or placeholder's) root in the panel, under its group heading, by order. */
function place(item) {
  let head = panelBody.querySelector(`.group-head[data-group="${item.group}"]`);
  if (!head) {
    // the group's first section brings the heading with it
    head = el('div', { class: 'group-head', 'data-group': item.group, text: GROUPS[groupIndex(item.group)]?.title ?? item.group });
    const next = [...panelBody.querySelectorAll('.group-head')].find((h) => groupIndex(h.dataset.group) > groupIndex(item.group));
    panelBody.insertBefore(head, next ?? null);
  }
  // after the last one in the group that sorts before it (or level with it: first come, first placed)
  const prev = slots()
    .filter((s) => s !== item && s.group === item.group && s.order <= item.order && s.root.isConnected)
    .at(-1);
  (prev ? prev.root : head).after(item.root);
}

/** Take a placeholder out; drop its group heading if nothing else is left under it. */
function dropPlaceholder(ph) {
  placeholders.delete(ph.id);
  ph.root.remove();
  if (!slots().some((s) => s.group === ph.group)) panelBody.querySelector(`.group-head[data-group="${ph.group}"]`)?.remove();
}

function placeholderRoot({ id, feature, title, icon }) {
  return el(
    'details',
    { class: 'section section-placeholder', 'data-section': id, 'data-feature': feature, 'aria-disabled': 'true', 'aria-busy': 'true', title: `${title}: loading…` },
    el(
      'summary',
      { tabindex: '-1', 'aria-disabled': 'true', onclick: (e) => e.preventDefault() },
      el('span', { class: 'section-icon', text: icon }),
      el('span', { class: 'section-title', text: title }),
      el('span', { class: 'section-state' }, el('span', { class: 'spinner', 'aria-hidden': 'true' }), el('span', { class: 'sr-only', text: 'Loading' })),
    ),
  );
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'html') node.innerHTML = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

let idCounter = 0;
const uid = (p) => `${p}-${++idCounter}`;

function costBadge(cost) {
  if (!cost) return null;
  const labels = { low: 'Low cost', medium: 'Medium cost', high: 'High cost' };
  return el('span', {
    class: `cost cost-${cost}`,
    title: `Performance impact: ${labels[cost] || cost}`,
    text: cost === 'high' ? '●●●' : cost === 'medium' ? '●●' : '●',
  });
}

class Section {
  constructor(id, title, { icon = '', open = false, order = 100, group = 'system' } = {}) {
    this.id = id;
    this.title = title;
    this.icon = icon;
    this.order = order;
    this.group = group;
    /** Switches in this section, for the command palette: [{ label, key, hint, disabled }] */
    this.toggles = [];
    const storeKey = `cesiumLiverpool.section.${id}`;
    const stored = localStorage.getItem(storeKey);
    const isOpen = stored === null ? open : stored === '1';

    this.body = el('div', { class: 'section-body' });
    this.root = el(
      'details',
      { class: 'section', 'data-section': id, open: isOpen },
      el('summary', {}, el('span', { class: 'section-icon', text: icon }), el('span', { text: title })),
      this.body,
    );
    this.root.addEventListener('toggle', () => {
      if (this.filtering) return; // opened by the filter box, not by the user
      try {
        localStorage.setItem(storeKey, this.root.open ? '1' : '0');
      } catch {
        /* ignore */
      }
    });
  }

  /** Open the section and scroll it into view (also un-hides the panel). */
  reveal() {
    ui.clearFilter();
    ui.collapse(false);
    this.root.open = true;
    this.root.scrollIntoView({ block: 'start', behavior: 'smooth' });
    this.root.classList.remove('section-flash');
    void this.root.offsetWidth; // restart the animation
    this.root.classList.add('section-flash');
  }

  _row(...children) {
    const row = el('div', { class: 'row' }, ...children);
    this.body.append(row);
    return row;
  }

  toggle(label, key, { cost, hint, disabled } = {}) {
    this.toggles.push({ label, key, hint, disabled });
    const id = uid('t');
    const input = el('input', { type: 'checkbox', id, disabled });
    input.checked = !!settings.get(key);
    input.addEventListener('change', () => settings.set(key, input.checked));
    settings.onChange(key, (v) => (input.checked = !!v));
    const row = this._row(
      el('label', { class: 'toggle', for: id, title: hint }, input, el('span', { class: 'switch' }), el('span', { class: 'label', text: label })),
      costBadge(cost),
    );
    return { row, input };
  }

  slider(label, key, { min = 0, max = 1, step = 0.01, unit = '', format, cost, hint } = {}) {
    const input = el('input', { type: 'range', min, max, step, title: hint });
    const fmt = format || ((v) => `${+(+v).toFixed(4)}${unit ? ' ' + unit : ''}`);
    const out = el('span', { class: 'value' });
    const sync = (v) => {
      input.value = v;
      out.textContent = fmt(+v);
    };
    sync(settings.get(key));
    input.addEventListener('input', () => {
      out.textContent = fmt(+input.value);
      settings.set(key, +input.value);
    });
    settings.onChange(key, sync);
    const row = this._row(
      el('div', { class: 'slider' }, el('div', { class: 'slider-head' }, el('span', { class: 'label', text: label }), out, costBadge(cost)), input),
    );
    return { row, input };
  }

  select(label, key, options, { cost, hint } = {}) {
    const select = el('select', { title: hint });
    for (const o of options) select.append(el('option', { value: o.value, text: o.label ?? o.value }));
    select.value = String(settings.get(key));
    // Keep numeric settings numeric (option values are always strings in the DOM).
    const numeric = typeof settings.get(key) === 'number';
    select.addEventListener('change', () => settings.set(key, numeric ? Number(select.value) : select.value));
    settings.onChange(key, (v) => (select.value = String(v)));
    const row = this._row(el('label', { class: 'select' }, el('span', { class: 'label', text: label }), select), costBadge(cost));
    return { row, select };
  }

  button(label, onClick, { hint, small } = {}) {
    const btn = el('button', { class: small ? 'btn small' : 'btn', title: hint, onclick: onClick, text: label });
    this._row(btn);
    return btn;
  }

  /** Several buttons on one row. items: [{ label, onClick, hint }] */
  buttons(items) {
    const btns = items.map((i) => el('button', { class: 'btn small', title: i.hint, onclick: i.onClick, text: i.label }));
    this._row(el('div', { class: 'btn-group' }, btns));
    return btns;
  }

  note(text, { html = false } = {}) {
    return this._row(el('div', { class: 'note', [html ? 'html' : 'text']: text }));
  }

  heading(text) {
    return this._row(el('div', { class: 'subheading', text }));
  }
}

/**
 * Scroll lists inside the panel (places, transit routes, solar results...) hand
 * the wheel on to the panel once they reach their end. Without this, a trackpad
 * or smooth-wheel gesture that starts over such a list stays latched to it, and
 * the rest of the gesture is lost at the list's end, so the panel stalls every
 * time a list passes under the pointer. The (non-passive) wheel listener is only
 * attached to those inner lists, the first time the pointer enters one, so the
 * panel itself keeps scrolling on the compositor.
 */
function chainNestedScroll(panel) {
  const hooked = new WeakSet();
  const onWheel = (e) => {
    const list = e.currentTarget;
    if (e.ctrlKey || !list.isConnected) return; // pinch-zoom
    const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * list.clientHeight : e.deltaY;
    if (!dy) return;
    const atTop = list.scrollTop <= 0;
    const atEnd = list.scrollTop + list.clientHeight >= list.scrollHeight - 1;
    if ((dy < 0 && atTop) || (dy > 0 && atEnd)) {
      e.preventDefault();
      panel.scrollTop += dy;
    }
  };
  panel.addEventListener(
    'pointerover',
    (e) => {
      for (let n = e.target; n && n !== panel; n = n.parentElement) {
        if (hooked.has(n)) return;
        if (n.scrollHeight > n.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(n).overflowY)) {
          hooked.add(n);
          n.addEventListener('wheel', onWheel, { passive: false });
          return;
        }
      }
    },
    { passive: true },
  );
}

/** Show only the sections and rows that mention `query`; '' puts everything back. */
function filterPanel(query) {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const hit = (text) => words.every((w) => text.toLowerCase().includes(w));
  let any = !words.length;
  for (const sec of sections) {
    const rows = [...sec.body.children];
    if (!words.length) {
      sec.root.hidden = false;
      for (const r of rows) r.classList.remove('filtered-out');
      if (sec.filtering) {
        sec.root.open = sec.filtering.open;
        // 'toggle' events are queued: keep ignoring them until they've fired
        setTimeout(() => (sec.filtering = null));
      }
      continue;
    }
    const titleHit = hit(sec.title);
    const matches = titleHit ? rows : rows.filter((r) => hit(r.textContent));
    const show = titleHit || matches.length > 0;
    any ||= show;
    sec.filtering ??= { open: sec.root.open };
    sec.root.hidden = !show;
    sec.root.open = show;
    for (const r of rows) r.classList.toggle('filtered-out', !matches.includes(r));
  }
  // features still loading (or that failed) match on their title
  for (const ph of placeholders.values()) {
    const show = !words.length || hit(ph.title);
    ph.root.hidden = !show;
    any ||= show;
  }
  for (const head of panelBody.querySelectorAll('.group-head')) {
    head.hidden = !slots().some((x) => x.group === head.dataset.group && !x.root.hidden);
  }
  panelBody.classList.toggle('no-matches', !any);
}

/** Drag `node` around by `handle`, keeping it on screen. */
function makeDraggable(node, handle) {
  handle.addEventListener('pointerdown', (e) => {
    if (e.button || e.target.closest('button, input, select, a')) return;
    const r = node.getBoundingClientRect();
    const dx = e.clientX - r.left, dy = e.clientY - r.top;
    handle.setPointerCapture(e.pointerId);
    const move = (m) => {
      node.style.left = `${Math.max(0, Math.min(innerWidth - 60, m.clientX - dx))}px`;
      node.style.top = `${Math.max(0, Math.min(innerHeight - 40, m.clientY - dy))}px`;
      node.style.right = node.style.bottom = 'auto';
      node.style.transform = 'none';
      node.style.margin = '0'; // drop the cascade offset: left/top are absolute now
    };
    const up = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  });
}

const windows = new Map();
let setCollapsed = () => {};
let filterInput = null;

export const ui = {
  el,
  costBadge,

  init() {
    const app = document.getElementById('app-ui');
    panelBody = el('div', { class: 'panel-body' });
    const collapseBtn = el('button', {
      class: 'panel-collapse',
      title: 'Hide / show panel',
      text: '⟨',
      onclick: () => setCollapsed(!app.classList.contains('collapsed')),
    });
    setCollapsed = (on) => {
      app.classList.toggle('collapsed', on);
      collapseBtn.textContent = on ? '⟩' : '⟨';
    };
    filterInput = el('input', {
      type: 'search',
      class: 'panel-filter',
      placeholder: 'Filter features…',
      'aria-label': 'Filter the features in this panel',
      oninput: () => filterPanel(filterInput.value),
      onkeydown: (e) => {
        if (e.key !== 'Escape') return;
        e.stopPropagation();
        ui.clearFilter();
        filterInput.blur();
      },
    });
    statusEl = el('div', { class: 'status', text: 'Initialising…' });
    loaderEl = el('div', { class: 'loader', hidden: true });
    const panel = el(
      'aside',
      { class: 'panel' },
      el(
        'header',
        { class: 'panel-header' },
        el('img', { src: 'assets/brand/logo.png', alt: '', class: 'logo', onerror: (e) => e.target.remove() }),
        el('div', {}, el('div', { class: 'title', text: 'MetaLiverpool' }), el('div', { class: 'subtitle', text: 'Cesium Viewer' })),
      ),
      filterInput,
      loaderEl,
      panelBody,
      statusEl,
    );
    windowsEl = el('div', { class: 'windows' });
    infoEl = el('aside', { class: 'info hidden' });
    legendsEl = el('div', { class: 'legends' });
    toastsEl = el('div', { class: 'toasts' });
    app.append(panel, collapseBtn, windowsEl, infoEl, legendsEl, toastsEl);
    chainNestedScroll(panelBody);
  },

  /**
   * Get or create a panel section. Sections are sorted by group, then `order`.
   * If the section's placeholder is showing (see ui.loading), it takes its slot.
   */
  section(id, title, opts = {}) {
    const existing = sections.find((s) => s.id === id);
    if (existing) return existing;
    const sec = new Section(id, title, opts);
    const ph = placeholders.get(id);
    if (ph && ph.root.isConnected && ph.group === sec.group && ph.order === sec.order) {
      placeholders.delete(id);
      ph.root.replaceWith(sec.root);
    } else {
      if (ph) dropPlaceholder(ph); // metadata out of date (tests/loading.test.mjs catches this)
      place(sec);
    }
    sections.push(sec);
    sections.sort(bySlot);
    if (filterInput?.value) filterPanel(filterInput.value);
    return sec;
  },

  /**
   * Startup progress, driven by js/main.js: a bar at the top of the panel, and a
   * greyed-out placeholder for every section of every feature (from the metadata
   * in js/features/index.js) that turns into the real section once its feature
   * has initialised. A feature that fails leaves its placeholders marked failed.
   */
  loading: {
    total: 0,
    done: 0,
    /** ids of the features that failed */
    failed: [],
    /** features: FEATURES entries ({ id, sections: [{ id, title, icon, group, order }] }); steps: extra steps before them. */
    start(features, { steps = 0, label = 'Starting…' } = {}) {
      this.total = features.length + steps;
      this.done = 0;
      this.failed = [];
      this.finished = false;
      for (const f of features) {
        for (const s of f.sections ?? []) {
          if (placeholders.has(s.id) || sections.some((x) => x.id === s.id)) continue;
          const ph = { ...s, feature: f.id, failed: false };
          ph.root = placeholderRoot(ph);
          placeholders.set(s.id, ph);
          place(ph);
        }
      }
      this.bar = el('div', { class: 'loader-fill' });
      this.text = el('div', { class: 'loader-text' });
      this.track = el('div', {
        class: 'loader-track',
        role: 'progressbar',
        'aria-label': 'Loading features',
        'aria-valuemin': 0,
        'aria-valuemax': this.total,
      }, this.bar);
      loaderEl.replaceChildren(this.text, this.track);
      loaderEl.hidden = false;
      loaderEl.classList.remove('loader-done');
      this._show(label);
    },
    /** One step that isn't a feature (e.g. creating the viewer) has finished. */
    step(label) {
      this.done++;
      this._show(label);
    },
    /** About to import and initialise the index-th of `count` features, called `name`. */
    feature(name, index, count) {
      this._show(`Loading features ${index + 1} / ${count} — ${name}…`);
    },
    /** `f` initialised: any placeholder it didn't replace goes (it chose not to make that section). */
    loaded(f) {
      this.done++;
      for (const ph of [...placeholders.values()]) if (ph.feature === f.id && !ph.failed) dropPlaceholder(ph);
      if (filterInput?.value) filterPanel(filterInput.value); // its rows were added after the section
      this._show();
    },
    /** `f` couldn't be imported or initialised: its placeholders stay, marked as failed. */
    failedOne(f, err) {
      this.done++;
      this.failed.push(f.id);
      for (const ph of placeholders.values()) {
        if (ph.feature !== f.id) continue;
        ph.failed = true;
        ph.root.classList.add('section-failed');
        ph.root.removeAttribute('aria-busy');
        ph.root.title = `${ph.title} couldn't load${err?.message ? `: ${err.message}` : ''}. See the browser console.`;
        ph.root.querySelector('.section-state').replaceChildren(el('span', { class: 'section-failed-note', text: "⚠ couldn't load" }));
      }
      this._show();
    },
    /** Everything has been tried: fill the bar, say how it went, then fade it out. */
    finish() {
      this.done = this.total;
      this.finished = true;
      const n = this.failed.length;
      this._show(n ? `Ready, but ${n} feature${n === 1 ? '' : 's'} couldn't load` : 'Ready');
      this.track.classList.toggle('loader-has-failed', n > 0);
      const node = loaderEl;
      setTimeout(() => {
        node.classList.add('loader-done'); // fades out (css/app.css)
        setTimeout(() => (node.hidden = true), 800);
      }, n ? 3000 : 400);
    },
    _show(label) {
      if (label) this.label = label;
      const n = this.failed.length;
      this.text.textContent = n && !this.finished ? `${this.label} (${n} failed)` : this.label;
      this.bar.style.width = `${Math.max(3, (this.total ? this.done / this.total : 1) * 100).toFixed(1)}%`; // never an empty bar
      this.track.setAttribute('aria-valuenow', this.done);
      this.track.setAttribute('aria-valuetext', this.text.textContent);
      if (n) this.track.classList.add('loader-has-failed');
    },
  },

  /** Every section, in display order: { id, title, icon, group, toggles, reveal() }. */
  sections: () => [...sections],

  /** Hide (true) or show (false) the side panel. */
  collapse(on) {
    setCollapsed(on);
  },

  clearFilter() {
    if (!filterInput?.value) return;
    filterInput.value = '';
    filterPanel('');
  },
  focusFilter() {
    setCollapsed(false);
    filterInput.focus();
    filterInput.select();
  },

  /**
   * A floating window for dashboards, editors and games: draggable by its title,
   * closed with ✕. Calling it again with the same id returns the open window.
   *   const win = ui.window('routing', { title: 'Directions', width: 340, onClose: () => ... });
   *   win.body.append(...); win.setTitle('...'); win.close();
   * position: 'left' (beside the panel, default), 'right', 'bottom' or 'centre'.
   */
  window(id, { title = '', width = 340, position = 'left', onClose, className = '' } = {}) {
    const open = windows.get(id);
    if (open) return open;
    const name = el('strong', { text: title });
    const body = el('div', { class: 'window-body' });
    const head = el(
      'div',
      { class: 'window-head' },
      name,
      el('button', { class: 'close', title: 'Close', 'aria-label': 'Close', text: '✕', onclick: () => win.close() }),
    );
    const root = el(
      'section',
      { class: `window window-${position} ${className}`.trim(), 'data-window': id, style: `width:${width}px`, role: 'dialog', 'aria-label': title },
      head,
      body,
    );
    const win = {
      root,
      body,
      setTitle: (t) => (name.textContent = t),
      close() {
        if (windows.get(id) !== win) return;
        windows.delete(id);
        root.remove();
        onClose?.();
      },
    };
    // Later windows go on top; pressing one brings it to the front.
    root.addEventListener('pointerdown', () => {
      for (const w of windows.values()) w.root.style.zIndex = w === win ? 1001 : '';
    });
    // Several features can open a window in the same place at once (a route and
    // a viewshed, say): step each new one down and across so none hides another.
    const n = [...windows.values()].filter((w) => w.root.classList.contains(`window-${position}`)).length % 6;
    if (n) {
      const d = `${n * 28}px`;
      root.style.marginTop = position === 'bottom' ? '' : d;
      root.style.marginBottom = position === 'bottom' ? d : '';
      if (position === 'right') root.style.marginRight = d;
      else root.style.marginLeft = d;
    }
    makeDraggable(root, head);
    windowsEl.append(root);
    windows.set(id, win);
    return win;
  },

  status(text) {
    if (statusEl) statusEl.textContent = text;
  },

  toast(text, { timeout = 3500, kind = 'info' } = {}) {
    const t = el('div', { class: `toast toast-${kind}`, text });
    toastsEl.append(t);
    setTimeout(() => t.remove(), timeout);
  },

  /** Show the right-hand info panel. html is trusted markup built by the caller (escape user data with ui.escape). */
  showInfo({ title, html }) {
    const body = el('div', { class: 'info-body', html: html || '' });
    infoEl.replaceChildren(
      el('div', { class: 'info-head' }, el('strong', { text: title || 'Details' }), el('button', { class: 'close', title: 'Close', text: '✕', onclick: () => ui.hideInfo() })),
      body,
    );
    infoEl.classList.remove('hidden');
    return body; // so callers can wire up buttons inside the card
  },

  /** Hide the info panel; emits 'info:hidden' so features can clear highlights. */
  hideInfo() {
    if (infoEl.classList.contains('hidden')) return;
    infoEl.classList.add('hidden');
    events.emit('info:hidden');
  },

  /**
   * Add a floating legend (bottom right). items: [{ color, label }] or pass `html`.
   * Returns { remove() }. Calling again with the same id replaces it.
   */
  legend(id, { title, items = [], html } = {}) {
    legendsEl.querySelector(`[data-legend="${id}"]`)?.remove();
    const body = html
      ? el('div', { html })
      : el(
          'ul',
          {},
          items.map((i) => el('li', {}, el('span', { class: 'swatch', style: `background:${i.color}` }), el('span', { text: i.label }))),
        );
    const node = el('div', { class: 'legend', 'data-legend': id }, title ? el('strong', { text: title }) : null, body);
    legendsEl.append(node);
    return { remove: () => node.remove() };
  },

  removeLegend(id) {
    legendsEl.querySelector(`[data-legend="${id}"]`)?.remove();
  },

  /** Escape text for safe use inside showInfo html. */
  escape(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  },

  /** Build an HTML table from a plain object of properties (null/empty values skipped). */
  propertiesTable(obj) {
    const rows = Object.entries(obj || {})
      .filter(([, v]) => v !== null && v !== undefined && v !== '')
      .map(([k, v]) => `<tr><th>${ui.escape(k)}</th><td>${ui.escape(typeof v === 'object' ? JSON.stringify(v) : v)}</td></tr>`)
      .join('');
    return rows ? `<table class="props">${rows}</table>` : '<p class="muted">No properties.</p>';
  },
};
