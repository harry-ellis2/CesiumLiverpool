// The two full-screen modes for saved views: presenting them one after another,
// and comparing two. Both take over the keyboard (capture phase, so the map's
// own shortcuts don't hear anything) and undo everything when they close.

import { pictures } from './pictures.js';

/**
 * Step through views full screen with the rest of the UI hidden.
 * show(view, first) opens a view; onEnd() puts things back.
 * Returns { next, prev, end, index }.
 */
export function present({ el, views, start = 0, show, onEnd }) {
  let i = Math.max(0, Math.min(views.length - 1, start));
  let over = false;
  let idle = 0;
  const name = el('div', { class: 'snapshots-caption-name' });
  const count = el('div', { class: 'snapshots-caption-count' });
  const caption = el('div', { class: 'snapshots-caption', role: 'status' }, name, count);
  const button = (text, label, fn) => el('button', { type: 'button', title: label, 'aria-label': label, text, onclick: fn });
  const bar = el('div', { class: 'snapshots-bar' }, button('◀', 'Previous view (left arrow)', () => go(i - 1)), button('▶', 'Next view (right arrow)', () => go(i + 1)), button('✕', 'Stop presenting (Esc)', end));
  const root = el('div', { class: 'snapshots-present' }, caption, bar);

  function go(n, first = false) {
    if (over || n < 0 || n >= views.length || (n === i && !first)) return;
    i = n;
    name.textContent = views[i].name;
    count.textContent = `${i + 1} / ${views.length}`;
    caption.classList.remove('snapshots-in');
    void caption.offsetWidth; // restart the fade
    caption.classList.add('snapshots-in');
    show(views[i], first);
  }
  const KEYS = {
    ArrowRight: () => go(i + 1),
    ArrowDown: () => go(i + 1),
    PageDown: () => go(i + 1),
    ' ': () => go(i + 1),
    Enter: () => go(i + 1),
    ArrowLeft: () => go(i - 1),
    ArrowUp: () => go(i - 1),
    PageUp: () => go(i - 1),
    Backspace: () => go(i - 1),
    Home: () => go(0),
    End: () => go(views.length - 1),
    Escape: () => end(),
  };
  function onKey(e) {
    if (e.ctrlKey || e.metaKey || e.altKey || /^F\d+$/.test(e.key)) return; // the browser's own
    e.preventDefault();
    e.stopImmediatePropagation();
    if (!e.repeat) KEYS[e.key]?.();
  }
  /** The buttons and the pointer show while the mouse moves. */
  function wake() {
    root.classList.add('snapshots-awake');
    document.body.classList.remove('snapshots-idle');
    clearTimeout(idle);
    idle = setTimeout(() => {
      root.classList.remove('snapshots-awake');
      document.body.classList.add('snapshots-idle');
    }, 2200);
  }
  // In full screen the browser handles Esc itself and only tells us afterwards.
  let wasFull = false;
  const onFull = () => {
    if (document.fullscreenElement) wasFull = true;
    else if (wasFull) end();
  };

  function end() {
    if (over) return;
    over = true;
    clearTimeout(idle);
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('pointermove', wake);
    document.removeEventListener('fullscreenchange', onFull);
    root.remove();
    document.body.classList.remove('snapshots-presenting', 'snapshots-idle');
    if (wasFull && document.fullscreenElement) document.exitFullscreen().catch(() => {});
    onEnd();
  }

  document.body.append(root);
  document.body.classList.add('snapshots-presenting');
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('pointermove', wake);
  document.addEventListener('fullscreenchange', onFull);
  document.documentElement.requestFullscreen?.().catch(() => {}); // refused? then it fills the window instead
  wake();
  go(i, true);
  return {
    next: () => go(i + 1),
    prev: () => go(i - 1),
    end,
    get index() {
      return i;
    },
  };
}

/**
 * Two pictures on top of each other with a slider between them; Space swaps.
 * views: all of them (for the two lists), a / b: ids to start with.
 */
export function compare({ el, views, a, b, onOpen, onEnd }) {
  const urls = new Set();
  const sides = [a, b].map((id, n) => {
    const img = el('img', { alt: '', draggable: 'false' });
    const select = el('select', { 'aria-label': n ? 'Second view' : 'First view' }, views.map((v) => el('option', { value: v.id, text: v.name })));
    select.value = id;
    const note = el('span', { class: 'snapshots-low' });
    const side = { img, select, note, token: 0 };
    select.addEventListener('change', () => fill(side));
    return side;
  });
  const [A, B] = sides;
  const slider = el('input', { type: 'range', min: 0, max: 100, step: 1, value: 0, 'aria-label': 'Fade from the first view to the second' });
  const root = el(
    'div',
    { class: 'snapshots-compare', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Compare two saved views' },
    el('div', { class: 'snapshots-stack' }, A.img, B.img),
    el(
      'div',
      { class: 'snapshots-controls' },
      el('div', { class: 'snapshots-side' }, A.select, A.note),
      slider,
      el('div', { class: 'snapshots-side' }, B.select, B.note),
      el('button', { type: 'button', class: 'btn small', title: 'Space does the same', text: 'Swap', onclick: swap }),
      el('button', { type: 'button', class: 'btn small', title: 'Go to the view that is showing', text: 'Open', onclick: () => {
        const id = (slider.value >= 50 ? B : A).select.value;
        end();
        onOpen(id);
      } }),
      el('button', { type: 'button', class: 'btn small', text: 'Close', title: 'Esc does the same', onclick: () => end() }),
    ),
  );
  let over = false;

  async function fill(side) {
    const token = ++side.token;
    const view = views.find((v) => v.id === side.select.value);
    side.img.src = view.thumb ?? '';
    side.img.style.visibility = view.thumb ? '' : 'hidden';
    side.note.textContent = '';
    const blob = await pictures.get(view.id);
    if (over || token !== side.token) return;
    if (!blob) {
      side.note.textContent = view.thumb ? 'Small picture only. Open this view and choose Update to retake it.' : 'No picture. Open this view and choose Update to take one.';
      return;
    }
    const url = URL.createObjectURL(blob);
    urls.add(url);
    side.img.src = url;
    side.img.style.visibility = '';
  }
  function fade(v, smooth) {
    slider.value = v;
    B.img.style.transition = smooth ? 'opacity 0.25s' : 'none';
    B.img.style.opacity = v / 100;
    // the picture that shows most has its name lit
    A.select.classList.toggle('snapshots-lit', v < 50);
    B.select.classList.toggle('snapshots-lit', v >= 50);
  }
  function swap() {
    fade(slider.value < 50 ? 100 : 0, true);
  }
  slider.addEventListener('input', () => fade(+slider.value, false));

  function onKey(e) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    e.stopImmediatePropagation(); // the map mustn't hear any of this; the controls still work
    if (e.key === 'Escape') end();
    else if (e.key === ' ' && !/^(SELECT|BUTTON)$/.test(e.target.tagName)) {
      e.preventDefault();
      if (!e.repeat) swap();
    }
  }
  function end() {
    if (over) return;
    over = true;
    window.removeEventListener('keydown', onKey, true);
    for (const u of urls) URL.revokeObjectURL(u);
    root.remove();
    onEnd();
  }

  document.body.append(root);
  window.addEventListener('keydown', onKey, true);
  fade(0, false);
  slider.focus();
  for (const s of sides) fill(s);
  return { swap, fade, end, root };
}
