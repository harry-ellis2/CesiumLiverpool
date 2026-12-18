// Plays a guided tour: flies from stop to stop over the roofs, shows each
// stop's caption and drifts slowly round the
// landmark meanwhile. Loaded by tours.js when a tour starts.
//
// It renders every frame only while the camera is moving. Pausing (or taking
// hold of the camera) stops that; ending the tour gives back the user's time
// of day and weather.

import { clamp, distance, drift, planFlight, readingSeconds, wrap180 } from './path.js';
import { TILE_IDS, stopPose, stopText } from './stops.js';
import { createCamera } from './camera.js';

const FAR = 40000; // m: from further away than this, cut to the stop instead of flying

const CSS = `
.tours-player { max-width: calc(100vw - 20px); }
.tours-player .window-body { padding: 10px 14px 12px; }
.tours-title { font: 700 16px var(--font-head); margin: 0 0 4px; }
.tours-count { color: var(--accent); font-size: 11px; text-transform: uppercase; letter-spacing: 0.8px; }
.tours-text { font-size: 13.5px; line-height: 1.5; margin: 0; min-height: 4.5em; }
.tours-text.small { min-height: 0; }
.tours-bar { display: flex; gap: 3px; margin: 10px 0 8px; }
.tours-bar button { flex: 1; height: 14px; padding: 5px 0; border: 0; background: none; cursor: pointer; }
.tours-bar button::before { content: ''; display: block; height: 4px; border-radius: 2px; background: linear-gradient(90deg, var(--accent) var(--done, 0%), var(--bg-3) var(--done, 0%)); }
.tours-bar button:hover::before, .tours-bar button:focus-visible::before { box-shadow: 0 0 0 1px var(--text); }
.tours-controls { display: flex; align-items: center; gap: 6px; }
.tours-controls .btn { width: auto; min-width: 36px; }
.tours-controls .tours-play { min-width: 84px; background: var(--primary); }
.tours-hint { flex: 1; color: var(--muted); font-size: 11.5px; text-align: right; }
.tours-sources { margin-top: 6px; font-size: 11.5px; color: var(--muted); }
.tours-sources summary { cursor: pointer; }
.tours-sources a { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
`;

export function createPlayer(ctx, { light, onEnd }) {
  const { scene, settings, ui, render } = ctx;
  const { el } = ui;
  const cam = createCamera(ctx);
  const calm = matchMedia('(prefers-reduced-motion: reduce)');

  let tour = null;
  let index = 0;
  let phase = 'idle'; // 'fly' | 'stop' | 'done' | 'idle'
  let playing = false;
  let flight = null; // { plan, t, hours }
  let elapsed = 0; // s at this stop
  let last = 0;
  let running = ''; // how tick() is being called: 'frames', 'timer' or ''
  let removeTick = null;
  let stopListening = null;
  let pausedPose = null;
  let win = null;
  let ui_ = null;
  let style = null;
  let panelWasOpen = false;
  let areas = []; // tile areas loaded for this tour

  const stop = () => tour.stops[index];
  const hourOf = (s) => s.hour ?? tour.hour;
  const dwell = () => readingSeconds(stopText(stop()));

  // ---- moving ----
  /** Run tick() on every frame while the camera moves, on a slow timer while it rests, or not at all. */
  function schedule() {
    const want = !playing || phase === 'done' ? '' : phase === 'fly' || drifting() ? 'frames' : 'timer';
    if (want === running) return;
    running = want;
    removeTick?.();
    removeTick = null;
    render.setAnimating('tours', want === 'frames');
    last = performance.now();
    if (want === 'frames') removeTick = scene.preUpdate.addEventListener(tick);
    else if (want === 'timer') {
      const id = setInterval(tick, 200);
      removeTick = () => clearInterval(id);
    }
    if (want) stopListening ??= cam.onUser(() => pause('You have the camera'));
    else {
      stopListening?.();
      stopListening = null;
    }
  }
  const drifting = () => settings.get('tours.drift') && !calm.matches;
  const homePose = () => (drifting() ? drift(stop().target, stop().view, elapsed) : stopPose(stop()));

  function flyTo(i, { keep = false } = {}) {
    index = i;
    if (!keep) elapsed = 0;
    const from = cam.pose();
    const to = homePose();
    const s = stop();
    const borrow = settings.get('tours.light');
    const hours = borrow ? { from: light.borrowed && settings.get('lighting.mode') === 'custom' ? settings.get('lighting.hour') : null, to: hourOf(s) } : null;
    if (borrow) light.use({ day: tour.day, weather: s.weather ?? tour.weather, hour: hours.from ?? hours.to });
    show();
    if (calm.matches || distance(from, to) > FAR) {
      cam.set(to);
      if (borrow) light.use({ hour: hours.to });
      arrive();
      return;
    }
    const terrain = ctx.terrain.ready;
    flight = { plan: planFlight(from, to, { surface: terrain ? terrain.surface : undefined, clearance: 25 }), t: 0, hours, hourAt: 0 };
    phase = 'fly';
    schedule();
  }

  function arrive() {
    flight = null;
    phase = 'stop';
    schedule();
    progress();
  }

  function tick() {
    const now = performance.now();
    const dt = Math.min(0.4, (now - last) / 1000); // no leap after a stall
    last = now;
    if (phase === 'fly') {
      flight.t = Math.min(1, flight.t + dt / flight.plan.duration);
      cam.set(flight.plan.at(flight.t));
      const h = flight.hours;
      // Several features redo their look when the hour changes, so a few times a second will do.
      if (h && h.from !== null && h.from !== h.to && (now - flight.hourAt > 200 || flight.t === 1)) {
        flight.hourAt = now;
        const turn = wrap180((h.to - h.from) * 15) / 15; // the short way round the clock
        light.use({ hour: Math.round((((h.from + turn * flight.t) % 24) + 24) % 24 * 100) / 100 });
      }
      if (flight.t >= 1) arrive();
    } else if (phase === 'stop') {
      elapsed += dt;
      if (drifting()) cam.set(homePose());
      if (elapsed >= dwell()) {
        if (index + 1 < tour.stops.length) flyTo(index + 1);
        else finish();
      }
    }
    progress();
  }

  function play() {
    if (!tour || playing) return;
    if (phase === 'done') return start(tour, { areas });
    playing = true;
    cam.takeOver();
    const here = cam.pose();
    const moved = !pausedPose || distance(here, pausedPose) > 1 || Math.abs(wrap180(here.heading - pausedPose.heading)) > 0.5 || Math.abs(here.pitch - pausedPose.pitch) > 0.5;
    pausedPose = null;
    if (moved || phase !== 'stop') {
      // Back to where we were, wherever the user has wandered off to.
      flyTo(index, { keep: phase === 'stop' });
    } else {
      schedule();
    }
    show();
    return undefined;
  }

  function pause(why = '') {
    if (!playing) return;
    playing = false;
    pausedPose = cam.pose();
    schedule();
    show(why);
  }

  function go(i) {
    if (!tour) return;
    phase = 'stop';
    playing = true;
    pausedPose = null;
    cam.takeOver();
    flyTo(clamp(i, 0, tour.stops.length - 1));
  }

  const next = () => (index + 1 < tour.stops.length ? go(index + 1) : finish());

  function finish() {
    phase = 'done';
    playing = false;
    schedule();
    light.giveBack();
    show();
  }

  // ---- the caption window ----
  function build() {
    style = el('style', { 'data-feature': 'tours-player', text: CSS });
    document.head.append(style);
    win = ui.window('tours-player', { title: tour.title, width: 500, position: 'bottom', className: 'tours-player', onClose: () => end() });
    const b = (label, name, fn, cls = '') => el('button', { type: 'button', class: `btn small ${cls}`.trim(), title: name, 'aria-label': name, text: label, onclick: fn });
    ui_ = {
      count: el('div', { class: 'tours-count' }),
      title: el('h3', { class: 'tours-title' }),
      text: el('p', { class: 'tours-text' }),
      bar: el('div', { class: 'tours-bar' }),
      play: b('', 'Play or pause', () => (playing ? pause() : play()), 'tours-play'),
      prev: b('⏮', 'Previous stop', () => go(index - 1)),
      next: b('⏭', 'Next stop', next),
      hint: el('span', { class: 'tours-hint' }),
      sources: el('details', { class: 'tours-sources' }),
      extra: el('div', { class: 'btn-group' }),
    };
    win.body.append(
      ui_.count,
      el('div', { 'aria-live': 'polite' }, ui_.title, ui_.text),
      ui_.bar,
      el('div', { class: 'tours-controls' }, ui_.prev, ui_.play, ui_.next, ui_.hint),
      ui_.extra,
      ui_.sources,
    );
  }

  function show(hint = '') {
    if (!win) return;
    const done = phase === 'done';
    const s = stop();
    win.setTitle(tour.title);
    ui_.count.textContent = done ? `${tour.stops.length} stops` : `Stop ${index + 1} of ${tour.stops.length}`;
    ui_.title.textContent = done ? 'That’s the end of the tour' : s.title;
    ui_.text.textContent = done ? 'Your own time of day and weather are back.' : stopText(s);
    ui_.text.classList.toggle('small', done);
    ui_.play.textContent = playing ? '⏸ Pause' : done ? '↺ Again' : '▶ Play';
    ui_.prev.disabled = done || index === 0;
    ui_.next.disabled = done;
    ui_.hint.textContent = hint ? `${hint}: press Play to go on` : '';
    ui_.sources.hidden = done;
    ui_.sources.replaceChildren(el('summary', { text: 'Where these facts come from' }), ...sourceLinks(s.sources));
    ui_.extra.replaceChildren();
    if (done && areas.length) {
      ui_.extra.append(
        el('button', {
          type: 'button',
          class: 'btn small',
          style: 'margin-top:8px',
          title: 'These were loaded for the tour. Unloading them frees graphics memory.',
          text: `Unload ${areas.map((id) => TILE_IDS[id]).join(' and ')}`,
          onclick: (e) => {
            for (const id of areas) settings.set(`tiles.${id}`, false);
            areas = [];
            e.target.remove();
          },
        }),
      );
    }
    if (ui_.bar.childElementCount !== tour.stops.length || ui_.bar.dataset.tour !== tour.id) {
      ui_.bar.dataset.tour = tour.id;
      ui_.bar.replaceChildren(...tour.stops.map((x, i) => el('button', { type: 'button', title: `${i + 1}. ${x.title}`, 'aria-label': `Go to stop ${i + 1}: ${x.title}`, onclick: () => go(i) })));
    }
    progress();
  }

  /** Links for a stop's sources: http(s) only (they come from a data file), shown without the scheme. */
  function sourceLinks(list) {
    const out = [];
    for (const u of Array.isArray(list) ? list : []) {
      if (typeof u !== 'string' || !/^https?:\/\//i.test(u)) continue;
      let text = u.replace(/^https?:\/\/(www\.)?/i, '');
      try {
        text = decodeURIComponent(text);
      } catch {
        // a stray % in the link: show it as written
      }
      out.push(el('a', { href: u, target: '_blank', rel: 'noopener noreferrer', text }));
    }
    return out;
  }

  function progress() {
    if (!win) return;
    [...ui_.bar.children].forEach((b, i) => {
      const share = phase === 'done' || i < index ? 1 : i > index ? 0 : clamp(elapsed / dwell(), 0, 1);
      b.style.setProperty('--done', `${(share * 100).toFixed(1)}%`);
    });
  }

  function start(t, { at = 0, areas: loaded = [] } = {}) {
    tour = t;
    areas = loaded;
    index = at;
    phase = 'stop';
    playing = true;
    pausedPose = null;
    if (!win) {
      panelWasOpen = !document.getElementById('app-ui').classList.contains('collapsed');
      ui.collapse(true); // the panel would cover a third of the view
      build();
    }
    cam.takeOver();
    // The flights need the roof heights. If they come late or not at all, the
    // first flights go over on the long-distance arc alone.
    ctx.terrain.load().catch((err) => console.warn('[tours] no surface model, flying without it:', err.message));
    flyTo(at);
  }

  function end() {
    if (!tour) return;
    tour = null;
    playing = false;
    phase = 'idle';
    schedule();
    light.giveBack();
    style?.remove();
    if (panelWasOpen) ui.collapse(false);
    const w = win;
    win = ui_ = null;
    w?.close();
    render.request();
    onEnd?.();
  }

  settings.onChange('tours.drift', () => tour && schedule());

  return {
    start,
    play,
    pause,
    next: () => tour && phase !== 'done' && next(),
    previous: () => go(index - 1),
    go,
    end,
    get state() {
      return tour ? { tour: tour.id, index, phase, playing, elapsed, dwell: dwell(), flight: flight && { t: flight.t, duration: flight.plan.duration, rise: flight.plan.rise } } : null;
    },
  };
}
