// The planner's floating window: tools, the list of objects, exact values for
// whatever is selected, figures, and the saved schemes. It only talks to the
// `p` object made in ../planner.js. Field values are updated in place, so typing
// in one box isn't disturbed when something else changes.

import { ASSETS, GROUPS } from './assets.js';
import { area, asRectangle, buildingHeight, roofOptions } from './shapes.js';
import { buildingFigures, clearedBuildings, schemeFigures, SURFACES, USE_COLOUR, USES } from './state.js';

export const CSS = `
.planner { display: flex; flex-direction: column; gap: 8px; }
.planner-tools { display: flex; flex-wrap: wrap; gap: 4px; }
.planner-tools .btn { width: auto; flex: 1 1 auto; white-space: nowrap; }
.planner .btn.on { background: var(--primary); }
.planner .btn:disabled { opacity: 0.4; cursor: default; }
.planner h4 { margin: 4px 0 0; color: var(--muted); font-size: 10.5px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.8px; }
.planner-row { display: flex; align-items: center; gap: 6px; }
.planner-row select { flex: 1; min-width: 0; max-width: none; }
.planner-row .btn { width: auto; }
.planner-input { box-sizing: border-box; width: 100%; padding: 3px 6px; font: inherit; color: var(--text); background: var(--bg-2); border: 1px solid var(--bg-3); border-radius: 6px; }
.planner-input:focus { border-color: var(--primary); outline: none; }
.planner-input[type='color'] { height: 25px; padding: 1px 3px; cursor: pointer; }
.planner-fields { display: grid; grid-template-columns: 1fr 1fr; gap: 6px 8px; }
.planner-fields label { display: flex; flex-direction: column; justify-content: flex-end; gap: 2px; min-width: 0; color: var(--muted); font-size: 11px; }
.planner-fields label.wide { grid-column: 1 / -1; }
.planner-fields select { max-width: none; }
.planner-list { max-height: 168px; overflow-y: auto; border: 1px solid var(--bg-3); border-radius: 6px; scrollbar-width: thin; scrollbar-color: var(--bg-3) transparent; }
.planner-item { display: flex; gap: 7px; align-items: center; width: 100%; padding: 4px 8px; border: 0; background: none; color: var(--text); font: inherit; font-size: 12px; text-align: left; cursor: pointer; }
.planner-item:hover { background: rgba(99, 91, 255, 0.18); }
.planner-item.on { background: rgba(99, 91, 255, 0.45); }
.planner-item span:nth-child(2) { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.planner-item small { color: var(--muted); white-space: nowrap; }
.planner-empty { padding: 8px; color: var(--muted); font-size: 11.5px; line-height: 1.45; }
.planner-props { display: flex; flex-direction: column; gap: 8px; }
.planner .note { font-size: 11px; }
.planner details > summary { cursor: pointer; color: var(--accent); font-size: 12px; padding: 2px 0; }
.planner details[open] > summary { margin-bottom: 4px; }
.planner .chart-stats { margin: 0; gap: 6px 16px; }
.planner .chart-stat b { font-size: 16px; }
.planner-readout { position: fixed; left: 0; top: 0; z-index: 1600; padding: 3px 8px; pointer-events: none; background: rgba(37, 35, 45, 0.95); color: var(--text); border: 1px solid var(--primary); border-radius: 6px; font-size: 12px; font-variant-numeric: tabular-nums; white-space: nowrap; }
`;

const n0 = (v) => Math.round(v).toLocaleString('en-GB');
const m1 = (v) => `${(+v).toFixed(1)} m`;

export function labelOf(o) {
  if (o.name) return o.name;
  if (o.type === 'building') return `${USES[o.use]}, ${o.storeys} storey${o.storeys === 1 ? '' : 's'}`;
  if (o.type === 'site') return `Cleared ground (${SURFACES[o.surface][0].toLowerCase()})`;
  return ASSETS[o.asset].label;
}
const ICON = { Trees: '🌳', 'Street furniture': '🪑', Vehicles: '🚗', People: '🚶', Boats: '⛵', 'Building site': '🚧' };
const iconOf = (o) => (o.type === 'building' ? '🏢' : o.type === 'site' ? '🟩' : ICON[ASSETS[o.asset].group]);

export function createPanel(ctx, p) {
  const { ui, charts, settings } = ctx;
  const { el } = ui;
  let win = null;
  let fields = []; // [{ input, get }]
  let propsKey = null;
  let parts = {};

  const btn = (text, onclick, title) => el('button', { class: 'btn small', text, onclick, title });

  /** A labelled box. set(value) is called when the user commits a valid value. */
  function field(label, get, set, { type = 'number', min, max, step = 'any', wide, options, title, live } = {}) {
    let input;
    if (options) input = el('select', {}, options.map(([value, text]) => el('option', { value, text })));
    else input = el('input', { class: 'planner-input', type, min, max, step: type === 'number' ? step : undefined });
    input.title = title || '';
    const apply = () => {
      if (type !== 'number' || options) return set(input.value);
      const v = Number(input.value);
      if (input.value !== '' && Number.isFinite(v)) set(Math.min(max ?? Infinity, Math.max(min ?? -Infinity, v)));
      refresh(true); // show what was accepted
    };
    input.addEventListener(live ? 'input' : 'change', apply);
    input.addEventListener('keydown', (e) => e.key === 'Enter' && input.blur());
    fields.push({ input, get });
    return el('label', { class: wide ? 'wide' : '' }, label, input);
  }
  function refresh(force = false) {
    for (const f of fields) {
      const v = String(f.get() ?? '');
      if (f.input.value !== v && (force || document.activeElement !== f.input)) f.input.value = v;
    }
  }
  const round = (v, d = 2) => +(+v).toFixed(d);

  // ---- properties ----

  function drawProps() {
    const sel = p.selected();
    const one = sel.length === 1 ? sel[0] : null;
    const rect = one?.ring && asRectangle(one.ring);
    // anything that changes which boxes there are
    const key = one
      ? [one.id, one.use, !!one.podium, !!rect, one.ring && roofOptions(one.ring).join(), one.roof !== 'flat', one.group].join('|')
      : sel.map((o) => o.id).join();
    if (key === propsKey) return refresh();
    propsKey = key;
    fields = [];
    const box = parts.props;
    box.replaceChildren();
    parts.figures = null;
    if (!sel.length) {
      box.append(el('div', { class: 'planner-empty', text: 'Nothing selected. Click an object in the view or the list; Shift+click adds to the selection.' }));
      return;
    }
    const cur = () => p.selected()[0];
    const set = (k) => (v) => p.update((o) => ({ ...o, [k]: v }), k);
    const grid = el('div', { class: 'planner-fields' });
    if (one) {
      grid.append(field('Name', () => cur()?.name, (v) => p.update((o) => ({ ...o, name: v }), 'name'), { type: 'text', wide: true }));
      if (one.type === 'building') {
        grid.append(
          field('Storeys', () => cur()?.storeys, (v) => set('storeys')(Math.round(v)), { min: 1, max: 120, step: 1 }),
          field('Height to eaves (m)', () => round(cur()?.storeys * cur()?.floorH), (v) => p.setHeight(v), { min: 2, max: 600, title: 'Sets the nearest number of storeys and adjusts the floor height to match exactly' }),
          field('Floor to floor (m)', () => round(cur()?.floorH), set('floorH'), { min: 2, max: 12, step: 0.1 }),
          field('Use', () => cur()?.use, (v) => p.update((o) => ({ ...o, use: v, colour: o.colour === USE_COLOUR[o.use] ? USE_COLOUR[v] : o.colour }), 'use'), { options: Object.entries(USES) }),
        );
        if (one.use === 'mixed') {
          grid.append(
            field('Shop storeys at the bottom', () => cur()?.shops, (v) => set('shops')(Math.round(v)), { min: 0, max: 20, step: 1 }),
            field('Above the shops', () => cur()?.upper, set('upper'), { options: [['residential', 'Homes'], ['office', 'Offices']] }),
          );
        }
        const roofs = roofOptions(one.ring);
        grid.append(
          field('Wall colour', () => cur()?.colour, set('colour'), { type: 'color', live: true }),
          field('Roof', () => cur()?.roof, set('roof'), {
            options: [['flat', 'Flat'], ['hip', 'Hipped'], ['gable', 'Gabled']].filter(([r]) => roofs.includes(r)),
            title: roofs.length < 3 ? 'Hipped roofs need a footprint with no inward corners; gabled roofs need four sides' : '',
          }),
        );
        if (one.roof !== 'flat') grid.append(field('Roof pitch (°)', () => round(cur()?.pitch, 1), set('pitch'), { min: 5, max: 70, step: 1 }));
        if (one.podium) {
          grid.append(
            field('Podium storeys', () => cur()?.podium?.storeys, (v) => p.update((o) => ({ ...o, podium: { ...o.podium, storeys: Math.round(v) } }), 'podium'), { min: 1, max: 60, step: 1 }),
            field('Tower set back (m)', () => round(cur()?.podium?.setback), (v) => p.update((o) => ({ ...o, podium: { ...o.podium, setback: v } }), 'setback'), { min: 0.5, max: 200, step: 0.5, title: 'If the tower would vanish, the largest set-back that fits is used' }),
          );
        }
      } else if (one.type === 'site') {
        grid.append(field('Surface', () => cur()?.surface, set('surface'), { options: Object.entries(SURFACES).map(([k, [t]]) => [k, t]) }));
      } else {
        const a = ASSETS[one.asset];
        grid.append(
          field('Size (%)', () => round(cur()?.scale * 100, 0), (v) => set('scale')(v / 100), { min: 10, max: 1000, step: 5 }),
          field('Swap for', () => cur()?.asset, (v) => p.swapAsset(v), { options: Object.entries(ASSETS).filter(([, x]) => x.group === a.group).map(([k, x]) => [k, x.label]) }),
        );
        if (a.paint) grid.append(field('Paint', () => cur()?.colour, set('colour'), { type: 'color' }));
      }
      if (rect) {
        grid.append(
          field('Length (m)', () => round(asRectangle(cur()?.ring || [])?.width), (v) => p.setSize(0, v), { min: 1, max: 1000, step: 0.5 }),
          field('Depth (m)', () => round(asRectangle(cur()?.ring || [])?.depth), (v) => p.setSize(1, v), { min: 1, max: 1000, step: 0.5 }),
        );
      }
      grid.append(
        field('Bearing (°)', () => round(cur()?.rot, 1), (v) => p.turnTo(v), { min: -360, max: 360, step: 1, title: 'Compass bearing of the front, or of the long side of a footprint' }),
        field('Raised (m)', () => round(cur()?.raise), set('raise'), { min: -50, max: 1000, step: 0.1, title: 'Height above the ground' }),
        field('Longitude', () => round(cur()?.lon, 6), (v) => p.moveTo(v, null), { min: -180, max: 180, step: 0.00001 }),
        field('Latitude', () => round(cur()?.lat, 6), (v) => p.moveTo(null, v), { min: -89, max: 89, step: 0.00001 }),
      );
    }
    const row = el('div', { class: 'planner-tools' });
    if (one?.type === 'building') {
      row.append(btn(one.podium ? 'Remove podium' : 'Add podium', () => p.update((o) => ({ ...o, podium: o.podium ? null : { storeys: Math.max(1, Math.min(2, o.storeys - 1)), setback: 5 } }), null), 'A wider base with the tower set back on top'));
    }
    if (one?.group) {
      const n = p.objects().filter((o) => o.group === one.group).length;
      if (n > 1) row.append(btn(`Select the row (${n})`, () => p.selectGroup(one.group)));
    }
    row.append(
      btn('Look at', () => p.flyTo(), 'Move the camera to the selection'),
      btn('On the ground', () => p.update((o) => ({ ...o, raise: 0 }), null), 'Put it back at ground level'),
      btn('Duplicate', () => p.duplicate(), 'Ctrl+D'),
      btn('Delete', () => p.remove(), 'Delete key'),
    );
    if (sel.length > 1) box.append(el('div', { class: 'note', text: `${sel.length} objects selected. Drag the handles to move, turn, resize or raise them together.` }));
    parts.figures = el('div', { class: 'note' });
    box.append(grid, parts.figures, row);
    refresh(true);
  }

  function drawFigures() {
    const sel = p.selected();
    if (!parts.figures || !sel.length) return;
    const a = p.assumptions(), t = ctx.terrain.ready;
    const out = [];
    const o = sel[0];
    if (sel.length === 1 && o.type === 'building') {
      const f = buildingFigures(o, a);
      out.push(`Footprint ${n0(f.footprint)} m², floor area ${n0(f.gfa)} m² gross, ${m1(f.height)} to the top${t ? ` (${m1(t.odn(o.h + o.raise + f.height))} above sea level)` : ''}.`);
      const e = [f.homes && `${n0(f.homes)} homes`, f.jobs && `${n0(f.jobs)} jobs`].filter(Boolean).join(' and ');
      if (e) out.push(`Room for about ${e} (estimate).`);
      if (o.roof !== 'flat') out.push('Roof space isn’t counted as floor area.');
    } else if (sel.length === 1 && o.type === 'site') {
      out.push(`${n0(area(o.ring))} m² cleared.`);
      const c = clearedBuildings(o, t);
      if (c?.built) out.push(`It removes about ${n0(c.built)} m² of existing buildings, ${n0(c.volume)} m³ (estimate from the 3D scan, 5 m grid).`);
    } else if (sel.some((x) => x.type === 'building')) {
      const f = schemeFigures(sel, a);
      out.push(`Together: ${n0(f.gfa)} m² floor area, about ${n0(f.homes)} homes and ${n0(f.jobs)} jobs (estimate).`);
    }
    parts.figures.textContent = out.join(' ');
  }

  // ---- list ----

  function drawList() {
    const sel = new Set(p.selected().map((o) => o.id));
    const rows = [];
    const seen = new Map();
    for (const o of p.objects()) {
      if (o.group && seen.has(o.group)) {
        seen.get(o.group).push(o);
        continue;
      }
      const list = [o];
      if (o.group) seen.set(o.group, list);
      rows.push(list);
    }
    const items = rows.slice(0, 300).map((list) => {
      const o = list[0];
      const detail = list.length > 1 ? `× ${list.length}` : o.type === 'building' ? `${Math.round(buildingHeight(o))} m` : o.type === 'site' ? `${n0(area(o.ring))} m²` : '';
      return el(
        'button',
        {
          class: `planner-item${list.some((x) => sel.has(x.id)) ? ' on' : ''}`,
          title: 'Click to select, double-click to look at it',
          onclick: (e) => p.select(list.map((x) => x.id), e.shiftKey || e.ctrlKey),
          ondblclick: () => p.flyTo(list.map((x) => x.id)),
        },
        el('span', { text: iconOf(o) }),
        el('span', { text: list.length > 1 ? `Row: ${labelOf(o).toLowerCase()}` : labelOf(o) }),
        el('small', { text: detail }),
      );
    });
    if (rows.length > 300) items.push(el('div', { class: 'planner-empty', text: `and ${rows.length - 300} more: click them in the view.` }));
    if (!items.length) items.push(el('div', { class: 'planner-empty', text: 'Nothing here yet. Draw a footprint, or pick something to place.' }));
    const top = parts.list.scrollTop;
    parts.list.replaceChildren(...items);
    parts.list.scrollTop = top;
  }

  // ---- schemes and figures ----

  function drawSchemes() {
    parts.scheme.replaceChildren(...p.schemes().map((s) => el('option', { value: s.id, text: s.name })));
    parts.scheme.value = p.scheme().id;
    const f = schemeFigures(p.objects(), p.assumptions());
    parts.stats.replaceChildren(
      charts.stats([
        { label: 'Floor area', value: `${n0(f.gfa)} m²` },
        { label: 'Homes (est.)', value: n0(f.homes) },
        { label: 'Jobs (est.)', value: n0(f.jobs) },
        { label: 'Tallest', value: f.tallest ? m1(f.tallest) : '–' },
        { label: 'Trees', value: n0(f.trees) },
      ]),
    );
    if (parts.compare.open) drawCompare();
    parts.undo.disabled = !p.canUndo();
    parts.redo.disabled = !p.canRedo();
    const on = settings.get('planner.proposed');
    parts.existing.classList.toggle('on', !on);
    parts.proposed.classList.toggle('on', on);
  }

  function drawCompare() {
    const all = p.schemes().slice(0, 6);
    const f = all.map((s) => schemeFigures(s.objects, p.assumptions(), ctx.terrain.ready));
    const row = (label, get) => [label, ...f.map(get)];
    const R = Math.round;
    parts.compareBody.replaceChildren(
      charts.table(
        ['', ...all.map((s) => s.name)],
        [
          row('Buildings', (x) => x.buildings),
          row('Footprint (m²)', (x) => R(x.footprint)),
          row('Floor area (m²)', (x) => R(x.gfa)),
          row('… homes', (x) => R(x.areas.residential)),
          row('… offices', (x) => R(x.areas.office)),
          row('… shops', (x) => R(x.areas.retail)),
          row('Homes (est.)', (x) => x.homes),
          row('Jobs (est.)', (x) => x.jobs),
          row('Most storeys', (x) => x.storeys),
          row('Tallest (m)', (x) => +x.tallest.toFixed(1)),
          row('Cleared ground (m²)', (x) => R(x.site)),
          ...(ctx.terrain.ready ? [row('Buildings removed (m², est.)', (x) => R(x.cleared))] : []),
          row('Plot ratio', (x) => (x.plotRatio ? +x.plotRatio.toFixed(2) : '–')),
          row('Trees', (x) => x.trees),
          row('Other objects', (x) => x.props),
        ],
        { max: 330 },
      ),
      el('div', { class: 'note', text: `Plot ratio is floor area divided by cleared ground.${p.schemes().length > 6 ? ' Showing the first six schemes.' : ''}` }),
    );
  }

  // ---- the window ----

  /** A button that asks once more before doing something that can't be undone. */
  function confirmBtn(text, ask, run, title) {
    const b = btn(text, () => {
      const sure = b.textContent === ask;
      b.textContent = sure ? text : ask;
      if (sure) run();
      else setTimeout(() => (b.textContent = text), 3000);
    }, title);
    return b;
  }

  function assumptionFields() {
    const grid = el('div', { class: 'planner-fields' });
    for (const [key, label, min, max, step] of [
      ['netGross', 'Usable share of floor area', 0.3, 1, 0.01],
      ['homeSize', 'Average home (m²)', 20, 300, 1],
      ['officeJob', 'Office floor per job (m²)', 4, 60, 0.5],
      ['shopJob', 'Shop floor per job (m²)', 4, 120, 0.5],
    ]) {
      const i = el('input', { class: 'planner-input', type: 'number', min, max, step });
      i.value = settings.get(`planner.${key}`);
      i.addEventListener('change', () => {
        const v = Number(i.value);
        if (i.value !== '' && Number.isFinite(v)) settings.set(`planner.${key}`, Math.min(max, Math.max(min, v)));
        i.value = settings.get(`planner.${key}`);
      });
      grid.append(el('label', {}, label, i));
    }
    return grid;
  }

  function open() {
    if (win) return win;
    win = ui.window('planner', {
      title: 'Planner',
      width: 350,
      position: 'right',
      onClose() {
        win = null;
        fields = [];
        propsKey = null;
        p.windowClosed();
      },
    });
    const asset = el(
      'select',
      { title: 'What to place', onchange: () => p.setAsset(asset.value) },
      GROUPS.map((g) => el('optgroup', { label: g }, Object.entries(ASSETS).filter(([, a]) => a.group === g).map(([id, a]) => el('option', { value: id, text: a.label })))),
    );
    const gap = el('input', { class: 'planner-input', type: 'number', min: 0.5, max: 500, step: 0.5, style: 'width:62px', title: 'Metres between objects in a row', onchange: () => p.setGap(+gap.value) });
    const rename = el('input', { class: 'planner-input', type: 'text', maxlength: 60, title: 'Scheme name', onchange: () => p.rename(rename.value), onkeydown: (e) => e.key === 'Enter' && rename.blur() });
    const file = el('input', { type: 'file', accept: '.json,application/json', style: 'display:none', onchange: () => (p.importFile(file.files[0]), (file.value = '')) });
    parts = {
      asset,
      gap,
      rename,
      props: el('div', { class: 'planner-props' }),
      list: el('div', { class: 'planner-list' }),
      stats: el('div'),
      undo: btn('↶ Undo', () => p.undo(), 'Ctrl+Z'),
      redo: btn('↷ Redo', () => p.redo(), 'Ctrl+Y'),
      existing: btn('Existing', () => settings.set('planner.proposed', false), 'Show the city as it is'),
      proposed: btn('Proposed', () => settings.set('planner.proposed', true), 'Show this scheme in the city'),
      scheme: el('select', { title: 'Scheme', onchange: () => p.switchTo(parts.scheme.value) }),
      shadowBack: btn('Put back', () => p.shadowReset(), 'Back to the time, weather and shadows you had'),
      compareBody: el('div'),
    };
    parts.compare = el('details', { ontoggle: () => parts.compare.open && drawCompare() }, el('summary', { text: 'Compare schemes' }), parts.compareBody);

    win.body.append(
      el(
        'div',
        { class: 'planner' },
        el('div', { class: 'planner-row' }, parts.scheme, parts.existing, parts.proposed),
        parts.stats,
        el('h4', { text: 'Add' }),
        el(
          'div',
          { class: 'planner-tools' },
          btn('Draw a building', () => p.drawBuilding(), 'Click the corners of the footprint (Shift+B)'),
          btn('Box', () => p.placeShape('box'), 'Place a simple block, then drag its handles'),
          btn('Tower on podium', () => p.placeShape('tower'), 'Place a tower on a wider base'),
          btn('Clear the ground', () => p.clearGround(), 'Hide the scanned city inside an area you draw'),
        ),
        el('div', { class: 'planner-row' }, asset, btn('Place', () => p.place(), 'Click to place, as many as you like; Esc stops')),
        el('div', { class: 'planner-row' }, btn('Paint a row', () => p.paintRow(), 'Draw a line and fill it'), el('span', { class: 'note', text: 'one every' }), gap, el('span', { class: 'note', text: 'm' })),
        el('div', { class: 'planner-row' }, el('h4', { text: 'Objects', style: 'flex:1' }), parts.undo, parts.redo),
        parts.list,
        parts.props,
        el('h4', { text: 'Shadows on 21 March' }),
        el('div', { class: 'planner-tools' }, [9, 12, 15].map((h) => btn(`${String(h).padStart(2, '0')}:00`, () => p.shadowCheck(h), 'Sets a clear sky, sun shadows and this time')), parts.shadowBack),
        parts.compare,
        el(
          'details',
          {},
          el('summary', { text: 'Assumptions behind homes and jobs' }),
          assumptionFields(),
          el('div', {
            class: 'note',
            style: 'margin-top:6px',
            text: 'Rough capacity, not a design. Homes = floor area × usable share ÷ average home. The national space standard asks for at least 50 m² for a one-bedroom home and 61 to 70 m² for two bedrooms. Jobs follow the Employment Density Guide (HCA, 2015): roughly 10 to 13 m² of usable office, or 15 to 20 m² of shop, per full-time job.',
          }),
        ),
        el(
          'details',
          {},
          el('summary', { text: 'Schemes and files' }),
          el('div', { class: 'planner-row', style: 'margin-bottom:6px' }, el('span', { class: 'note', text: 'Name' }), rename),
          el('div', { class: 'planner-tools' }, btn('New', () => p.newScheme()), btn('Duplicate this one', () => p.duplicateScheme()), confirmBtn('Delete', 'Delete for good?', () => p.deleteScheme())),
          el(
            'div',
            { class: 'planner-tools', style: 'margin-top:4px' },
            btn('Save all (JSON)', () => p.exportJson(), 'Every scheme, to open again here'),
            btn('Open JSON', () => file.click(), 'Adds the schemes in a saved file'),
            btn('GeoJSON', () => p.exportGeoJson(), 'Footprints and objects of this scheme for mapping software'),
            btn('3D model (.glb)', () => p.exportGlb(), 'Buildings and cleared ground of this scheme for 3D software'),
            file,
          ),
          el('div', { class: 'note', style: 'margin-top:6px', text: 'Schemes are kept in this browser only. Save a file to keep or share them.' }),
        ),
      ),
    );
    update();
    return win;
  }

  function update() {
    if (!win) return;
    drawList();
    drawProps();
    drawFigures();
    drawSchemes();
    parts.shadowBack.disabled = !p.shadowOn();
    parts.asset.value = p.asset();
    if (document.activeElement !== parts.rename) parts.rename.value = p.scheme().name;
    if (document.activeElement !== parts.gap) parts.gap.value = p.gap();
    win.setTitle(`Planner: ${p.scheme().name}`);
  }

  return {
    open,
    update,
    close: () => win?.close(),
    get isOpen() {
      return !!win;
    },
  };
}
