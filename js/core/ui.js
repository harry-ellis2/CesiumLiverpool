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
//
// `cost` marks options that cost frame rate: 'low' | 'medium' | 'high'. It is
// shown as a coloured badge so users on weak machines know what to turn off.

import { settings } from './settings.js';
import { events } from './events.js';

const sections = [];
let panelBody, statusEl, infoEl, legendsEl, toastsEl;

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
  constructor(id, title, { icon = '', open = false, order = 100 } = {}) {
    this.id = id;
    this.order = order;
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
      try {
        localStorage.setItem(storeKey, this.root.open ? '1' : '0');
      } catch {
        /* ignore */
      }
    });
  }

  _row(...children) {
    const row = el('div', { class: 'row' }, ...children);
    this.body.append(row);
    return row;
  }

  toggle(label, key, { cost, hint, disabled } = {}) {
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
      onclick: () => {
        const collapsed = app.classList.toggle('collapsed');
        collapseBtn.textContent = collapsed ? '⟩' : '⟨';
      },
    });
    statusEl = el('div', { class: 'status', text: 'Initialising…' });
    const panel = el(
      'aside',
      { class: 'panel' },
      el(
        'header',
        { class: 'panel-header' },
        el('img', { src: 'assets/brand/logo.png', alt: '', class: 'logo', onerror: (e) => e.target.remove() }),
        el('div', {}, el('div', { class: 'title', text: 'MetaLiverpool' }), el('div', { class: 'subtitle', text: 'Cesium Viewer' })),
      ),
      panelBody,
      statusEl,
    );
    infoEl = el('aside', { class: 'info hidden' });
    legendsEl = el('div', { class: 'legends' });
    toastsEl = el('div', { class: 'toasts' });
    app.append(panel, collapseBtn, infoEl, legendsEl, toastsEl);
    chainNestedScroll(panelBody);
  },

  /** Get or create a panel section. Sections are sorted by `order`. */
  section(id, title, opts = {}) {
    const existing = sections.find((s) => s.id === id);
    if (existing) return existing;
    const sec = new Section(id, title, opts);
    sections.push(sec);
    sections.sort((a, b) => a.order - b.order);
    const idx = sections.indexOf(sec);
    const next = sections[idx + 1];
    if (next) panelBody.insertBefore(sec.root, next.root);
    else panelBody.append(sec.root);
    return sec;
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
