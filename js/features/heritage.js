// Heritage and land: listed buildings, conservation areas and brownfield land,
// three layers that switch on separately. Click any of them for its name, grade
// or status, and a link to the official record.
//
//   heritage/model.js  parsing and the words for grades and statuses (tested)
//   citydata/          the drawing, panel and card pieces the city data features share
//
// Data: data/heritage.json, built by tools/build-heritage.mjs from
// planning.data.gov.uk (about 700 KB, fetched the first time a layer is shown).
//
// Cost: nothing while all three are off. On: one point collection per point
// layer (about 2,500 listed buildings, 330 brownfield sites) and one draped
// layer of about 90 areas. No work per frame.
//
// For scripts and tests: ctx.heritage.load(), .data(), .show(kind, entity).

import { fetchJson } from '../core/geo.js';
import { GRADES, gradeInfo, permissionLabel, permissionTypeLabel, ownershipLabel, homesLabel, links } from './heritage/model.js';
import { heightFn, createPoints, createAreas, pickedData, flyTo } from './citydata/map.js';
import { ensureCss, statusLine, propsTable, link, note, dayLabel, webUrl } from './citydata/panel.js';

const ID = 'heritage';
const CREDIT =
  'Source: planning.data.gov.uk. Listed buildings from the National Heritage List for England (Historic England); ' +
  'conservation areas and brownfield land registers from the local councils. Open Government Licence v3.0.';

export default {
  id: ID,
  title: 'Heritage and land',
  async init(ctx) {
    const { settings, ui, charts, events, commands, render } = ctx;
    const { el } = ui;
    ensureCss(ui);

    settings.define('heritage.listed', false);
    settings.define('heritage.conservation', false);
    settings.define('heritage.brownfield', false);
    const KEYS = ['heritage.listed', 'heritage.conservation', 'heritage.brownfield'];

    const GRADE_COLOR = { I: charts.COLORS[4], 'II*': charts.COLORS[1], II: charts.COLORS[3] };
    const AREA = charts.COLORS[2];
    const BROWN = charts.COLORS[6];

    const sec = ui.section(ID, 'Heritage and land', { icon: '🏛️', order: 57, group: 'data' });
    sec.toggle('Listed buildings', 'heritage.listed', { cost: 'low', hint: 'Buildings and structures on the National Heritage List, coloured by grade' });
    sec.toggle('Conservation areas', 'heritage.conservation', { cost: 'medium', hint: 'Areas of special architectural or historic interest, draped over the city' });
    sec.toggle('Brownfield land', 'heritage.brownfield', { cost: 'low', hint: "Previously developed sites on the councils' brownfield land registers" });
    const status = statusLine(ui, sec);
    sec.note('Click a building, area or site for details and a link to its official record. Listed building points are where Historic England places them, which can be beside the building.');
    sec.note(CREDIT);

    let data = null, loading = null, selected = null;
    const layers = { listed: null, conservation: null, brownfield: null };

    function load() {
      loading ??= (async () => {
        const [d, h] = await Promise.all([fetchJson('data/heritage.json'), heightFn(ctx)]);
        for (const b of d.listed) b.h = h(b.lon, b.lat, 'surface');
        for (const b of d.brownfield) b.h = h(b.lon, b.lat, 'ground');
        for (const a of d.conservation) a.kind = 'conservation';
        for (const b of d.listed) b.kind = 'listed';
        for (const b of d.brownfield) b.kind = 'brownfield';
        data = d;
        return d;
      })().catch((err) => {
        loading = null;
        throw err;
      });
      return loading;
    }

    const orgName = (id) => (id != null && data?.organisations?.[id]) || '';

    function legend() {
      const on = KEYS.filter((k) => settings.get(k));
      if (!on.length || !data) return ui.removeLegend(ID);
      const items = [];
      if (settings.get('heritage.listed')) for (const g of GRADES) items.push({ color: GRADE_COLOR[g.grade], label: `Listed, ${g.label}` });
      if (settings.get('heritage.conservation')) items.push({ color: AREA, label: 'Conservation area' });
      if (settings.get('heritage.brownfield')) items.push({ color: BROWN, label: 'Brownfield site' });
      ui.legend(ID, { title: 'Heritage and land', items });
    }

    function summary() {
      if (!data) return;
      const parts = [];
      if (settings.get('heritage.listed')) parts.push(`${data.listed.length.toLocaleString('en-GB')} listed buildings`);
      if (settings.get('heritage.conservation')) parts.push(`${data.conservation.length} conservation areas`);
      if (settings.get('heritage.brownfield')) parts.push(`${data.brownfield.length} brownfield sites`);
      status.set(parts.length ? `${parts.join(', ')}. Data as of ${dayLabel(data.built)}.` : '');
    }

    const builders = {
      listed() {
        const order = { I: 0, 'II*': 1, II: 2 };
        // Grade II last, so the rarer grades are drawn on top where points crowd.
        const items = [...data.listed]
          .sort((a, b) => order[b.grade] - order[a.grade])
          .map((b) => ({ lon: b.lon, lat: b.lat, h: b.h, size: b.grade === 'II' ? 7 : 10, color: GRADE_COLOR[b.grade] || GRADE_COLOR.II, data: b }));
        const l = createPoints(ctx, ID);
        l.set(items);
        return l;
      },
      conservation() {
        const l = createAreas(ctx, ID);
        l.set(data.conservation.map((a) => ({ polys: a.polys, fill: AREA, alpha: 0.22, line: AREA, data: a })));
        return l;
      },
      brownfield() {
        const l = createPoints(ctx, ID);
        l.set(
          data.brownfield.map((b) => ({
            lon: b.lon,
            lat: b.lat,
            h: b.h,
            size: 6 + Math.min(12, Math.sqrt(Math.max(0, b.ha || 0)) * 3),
            color: BROWN,
            data: b,
          })),
        );
        return l;
      },
    };

    async function apply(kind, on) {
      if (!on) {
        layers[kind]?.destroy();
        layers[kind] = null;
        if (selected?.kind === kind) selected = null;
        legend();
        summary();
        if (!KEYS.some((k) => settings.get(k))) status.clear();
        render.request();
        return;
      }
      if (!data) status.set('Loading heritage data…');
      try {
        await load();
      } catch (err) {
        console.error('[heritage]', err);
        status.set('Could not load the heritage data.', { error: true });
        return;
      }
      if (!settings.get(`heritage.${kind}`) || layers[kind]) return; // switched off while loading, or already drawn
      layers[kind] = builders[kind]();
      legend();
      summary();
    }

    function select(item) {
      for (const k of ['listed', 'brownfield']) layers[k]?.select(item?.kind === k ? item : null);
      selected = item;
    }

    function card(item) {
      select(item);
      if (item.kind === 'listed') {
        const g = gradeInfo(item.grade);
        const body = ui.showInfo({ title: item.name || 'Listed building' });
        body.classList.add('citydata-card');
        body.append(
          el('div', { class: 'citydata-big' }, el('i', { style: `background:${GRADE_COLOR[item.grade]}` }), g ? g.label : 'Listed'),
          g ? el('p', { class: 'muted', text: g.about }) : '',
          propsTable(ui, [
            ['List entry', item.ref],
            ['First listed', dayLabel(item.listed)],
          ]),
          el('p', {}, link(ui, links.listed(item.ref), 'Official list entry (Historic England)')),
          note(ui, CREDIT),
        );
      } else if (item.kind === 'conservation') {
        const body = ui.showInfo({ title: item.name || 'Conservation area' });
        body.classList.add('citydata-card');
        body.append(
          el('div', { class: 'citydata-big' }, el('i', { style: `background:${AREA}` }), 'Conservation area'),
          propsTable(ui, [
            ['Council', orgName(item.org)],
            ['Designated', dayLabel(item.designated) || 'Not recorded'],
            ['Reference', item.ref],
          ]),
          el(
            'p',
            {},
            webUrl(item.doc) ? link(ui, item.doc, "Council's page for this area") : '',
            webUrl(item.doc) ? ' · ' : '',
            link(ui, links.entity(item.entity), 'Record on planning.data.gov.uk'),
          ),
          note(ui, CREDIT),
        );
      } else {
        const body = ui.showInfo({ title: item.address || `Brownfield site ${item.ref}` });
        body.classList.add('citydata-card');
        const permission = [permissionLabel(item.permission), permissionTypeLabel(item.permissionType), dayLabel(item.permissionDate)].filter(Boolean).join(', ');
        body.append(
          el('div', { class: 'citydata-big' }, el('i', { style: `background:${BROWN}` }), 'Brownfield site'),
          propsTable(ui, [
            ['Council', orgName(item.org)],
            ['Area', item.ha != null ? `${item.ha} ha` : 'Not recorded'],
            ['Planning', permission],
            ['Homes (net)', homesLabel(item.minHomes, item.maxHomes)],
            ['Owner', ownershipLabel(item.ownership)],
            ['Deliverable', item.deliverable === 'yes' ? 'Yes, within 5 years' : item.deliverable ? 'No' : ''],
            ['Notes', item.notes],
            ['Register entry', `${item.ref}, updated ${dayLabel(item.updated)}`],
          ]),
          el(
            'p',
            {},
            webUrl(item.plan) ? link(ui, item.plan, "Council's register") : '',
            item.plan && /^https?:/i.test(item.plan) ? ' · ' : '',
            link(ui, links.entity(item.entity), 'Record on planning.data.gov.uk'),
          ),
          note(ui, 'As the council published it. The point marks the site, not its boundary.'),
          note(ui, CREDIT),
        );
      }
    }

    events.on('pick', (picked) => {
      const item = pickedData(picked, ID);
      if (item) card(item);
      else if (selected) select(null);
    });
    events.on('info:hidden', () => selected && select(null));

    for (const k of KEYS) settings.onChange(k, (v) => apply(k.split('.')[1], v));

    commands.add({
      id: 'heritage.listed',
      title: 'Listed buildings',
      icon: '🏛️',
      hint: 'Show or hide listed buildings, coloured by grade',
      keywords: 'heritage historic england listed grade conservation',
      run: () => {
        settings.set('heritage.listed', !settings.get('heritage.listed'));
        if (settings.get('heritage.listed')) sec.reveal();
      },
    });
    commands.add({
      id: 'heritage.conservation',
      title: 'Conservation areas',
      icon: '🏛️',
      hint: 'Show or hide conservation areas',
      keywords: 'heritage conservation area planning',
      run: () => settings.set('heritage.conservation', !settings.get('heritage.conservation')),
    });
    commands.add({
      id: 'heritage.brownfield',
      title: 'Brownfield land',
      icon: '🏗️',
      hint: 'Show or hide brownfield land register sites',
      keywords: 'brownfield land register development planning housing',
      run: () => settings.set('heritage.brownfield', !settings.get('heritage.brownfield')),
    });

    ctx.heritage = {
      load,
      data: () => data,
      async show(kind, entity) {
        await load();
        const item = data[kind]?.find((x) => x.entity === +entity);
        if (!item) return false;
        card(item);
        if (item.lon != null) flyTo(ctx, item.lon, item.lat, item.h, 400);
        return true;
      },
      shown: () => ({ listed: layers.listed?.count || 0, brownfield: layers.brownfield?.count || 0, conservation: !!layers.conservation }),
    };

    for (const k of KEYS) if (settings.get(k)) apply(k.split('.')[1], true);
  },
};
