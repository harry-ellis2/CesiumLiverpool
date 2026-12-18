// Panel and info-card pieces shared by the city data features (crime, food,
// counts, heritage): a status line, filter chips, a search box with results,
// and detail tables. One <style data-feature="citydata"> for all four.

const CSS = `
.citydata-status { font-size: 12px; color: var(--muted); min-height: 16px; }
.citydata-status.citydata-error { color: var(--warn); }
.citydata-chips { display: flex; flex-wrap: wrap; gap: 4px; width: 100%; }
.citydata-chips button { display: inline-flex; align-items: center; gap: 5px; padding: 3px 8px; border: 1px solid var(--bg-3); border-radius: 12px; background: var(--bg-2); color: var(--muted); font: inherit; font-size: 11.5px; cursor: pointer; }
.citydata-chips button i { width: 9px; height: 9px; border-radius: 50%; flex: none; opacity: 0.35; }
.citydata-chips button[aria-pressed='true'] { color: var(--text); border-color: var(--bg-3); background: var(--bg-3); }
.citydata-chips button[aria-pressed='true'] i { opacity: 1; }
.citydata-search { width: 100%; display: flex; flex-direction: column; gap: 4px; }
.citydata-search input { width: 100%; box-sizing: border-box; padding: 5px 8px; font: inherit; color: var(--text); background: var(--bg-2); border: 1px solid var(--bg-3); border-radius: 6px; }
.citydata-results { display: flex; flex-direction: column; max-height: 220px; overflow-y: auto; }
.citydata-results button { display: grid; grid-template-columns: auto 1fr; gap: 0 7px; align-items: center; padding: 4px 6px; border: 0; border-radius: 5px; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.citydata-results button:hover, .citydata-results button:focus-visible { background: var(--bg-2); }
.citydata-results button i { grid-row: span 2; width: 10px; height: 10px; border-radius: 50%; }
.citydata-results small { color: var(--muted); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.citydata-results span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.citydata-chart { width: 100%; }
.citydata-card p { margin: 6px 0; }
.citydata-card .citydata-big { display: flex; align-items: center; gap: 8px; margin: 4px 0 8px; font-size: 15px; font-weight: 600; }
.citydata-card .citydata-big i { flex: none; width: 12px; height: 12px; border-radius: 50%; }
.citydata-card ul { margin: 4px 0; padding-left: 18px; }
.citydata-card .note { margin-top: 8px; }
`;

/** Add the shared style once (every feature calls this). */
export function ensureCss(ui) {
  if (document.head.querySelector('style[data-feature="citydata"]')) return;
  document.head.append(ui.el('style', { 'data-feature': 'citydata', text: CSS }));
}

/** A status line in a section: set(text, { error }) / clear(). */
export function statusLine(ui, sec) {
  const node = ui.el('div', { class: 'citydata-status', role: 'status', 'aria-live': 'polite' });
  sec.body.append(ui.el('div', { class: 'row' }, node));
  return {
    node,
    set(text, { error = false } = {}) {
      node.textContent = text || '';
      node.classList.toggle('citydata-error', !!error);
    },
    clear() {
      node.textContent = '';
      node.classList.remove('citydata-error');
    },
  };
}

/**
 * Toggle chips: items [{ key, label, color, hint }], on = Set of keys (changed in place).
 * onChange(on) after each click. Returns { node, sync() }.
 */
export function chips(ui, items, on, onChange, label = 'Filter') {
  const node = ui.el('div', { class: 'citydata-chips', role: 'group', 'aria-label': label });
  const buttons = items.map((it) => {
    const b = ui.el('button', { type: 'button', title: it.hint || it.label }, ui.el('i', { style: `background:${it.color}` }), it.label);
    b.addEventListener('click', () => {
      if (on.has(it.key)) on.delete(it.key);
      else on.add(it.key);
      sync();
      onChange(on);
    });
    node.append(b);
    return b;
  });
  const sync = () => items.forEach((it, i) => buttons[i].setAttribute('aria-pressed', String(on.has(it.key))));
  sync();
  return { node, sync };
}

/**
 * A search box with a list of results under it.
 * find(query) -> items; show(item) -> { label, sub, color }; pick(item).
 */
export function searchBox(ui, { placeholder, label, find, show, pick }) {
  const input = ui.el('input', { type: 'search', placeholder, 'aria-label': label || placeholder });
  const list = ui.el('div', { class: 'citydata-results' });
  let timer = 0;
  const run = () => {
    const items = input.value.trim().length >= 2 ? find(input.value) : [];
    list.replaceChildren(
      ...items.map((it) => {
        const s = show(it);
        return ui.el(
          'button',
          { type: 'button', onclick: () => pick(it) },
          ui.el('i', { style: `background:${s.color || 'transparent'}` }),
          ui.el('span', { text: s.label }),
          ui.el('small', { text: s.sub || '' }),
        );
      }),
    );
    if (input.value.trim().length >= 2 && !items.length) list.append(ui.el('small', { text: 'Nothing found.' }));
  };
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(run, 150);
  });
  return { node: ui.el('div', { class: 'citydata-search' }, input, list), input, refresh: run };
}

/** Rows [label, value] -> a table.props element; values are text, rows with no value are left out. */
export function propsTable(ui, rows) {
  const t = ui.el('table', { class: 'props' });
  for (const [k, v] of rows) {
    if (v == null || v === '') continue;
    t.append(ui.el('tr', {}, ui.el('th', { text: k }), ui.el('td', {}, v instanceof Node ? v : String(v))));
  }
  return t;
}

/** The address if it is an absolute http(s) URL, else null (data can carry javascript: or other schemes). */
export function webUrl(href) {
  try {
    const u = new URL(String(href ?? ''));
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch {
    return null;
  }
}

/** An outside link that opens in a new tab and sends no referrer. Anything but http(s) is shown as plain text. */
export function link(ui, href, text) {
  const url = webUrl(href);
  return url ? ui.el('a', { href: url, text, target: '_blank', rel: 'noopener noreferrer' }) : ui.el('span', { text });
}

/** A note element (muted small text). */
export const note = (ui, text) => ui.el('div', { class: 'note', text });

/** '2004-04-22' -> '22 April 2004' */
export function dayLabel(iso) {
  const m = /^(\d{4})-(\d\d)-(\d\d)/.exec(iso || '');
  if (!m) return iso || '';
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  return `${+m[3]} ${months[+m[2] - 1]} ${m[1]}`;
}
