// The import window: drop / choose / paste, the column check for tables, postcode
// lookup and the report of what went wrong. Also the page-wide drop overlay.
//
// openImporter(ctx, { onLayer(result), onNotes(result) }) -> { open, files(list), text(str), destroy }

import { ImportError, LIMITS } from './base.js';
import { DELIM_NAMES, postcodesIn, readTable, tableToLayer } from './csv.js';
import { SUPPORTED, finishTable, parseFiles } from './parse.js';

const BIG = 2 * 1024 * 1024; // above this, parse in a worker
const ACCEPT = '.geojson,.json,.geojsonl,.ndjson,.topojson,.kml,.kmz,.gpx,.csv,.tsv,.txt,.wkt,.zip,.shp,.dbf,.prj,.cpg,.shx';

/** Run a parse step here, or in a worker when there is a lot to do. */
function job(message, heavy, transfer = []) {
  if (!heavy) return message.op === 'parse' ? parseFiles(message.files) : Promise.resolve().then(() => finishTable(message.item, message.choice, message.found));
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    w.onmessage = ({ data }) => {
      w.terminate();
      if (data.error) reject(data.known ? new ImportError(data.error) : new Error(data.error));
      else resolve(data.result);
    };
    w.onerror = (e) => {
      w.terminate();
      reject(new Error(e.message || 'the import stopped unexpectedly'));
    };
    w.postMessage(message, transfer);
  });
}

const lookedUp = new Map(); // postcode -> [lon, lat] | null, for this visit

/** Positions from api.postcodes.io, 100 at a time. Only the postcodes are sent. */
async function geocode(codes, onProgress, signal) {
  const todo = codes.filter((c) => !lookedUp.has(c));
  for (let i = 0; i < todo.length; i += 100) {
    onProgress(codes.length - todo.length + i, codes.length);
    const batch = todo.slice(i, i + 100);
    let res;
    for (let tries = 0; ; tries++) {
      try {
        res = await fetch('https://api.postcodes.io/postcodes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ postcodes: batch }),
          referrerPolicy: 'no-referrer',
          signal,
        });
      } catch (err) {
        if (signal.aborted) throw err;
        throw new ImportError('The postcode service could not be reached. Check your connection and try again.');
      }
      if (res.status !== 429 || tries >= 3) break;
      await new Promise((r) => setTimeout(r, 2000 * (tries + 1)));
    }
    if (!res.ok) throw new ImportError(res.status === 429 ? 'The postcode service is busy. Wait a minute and try again.' : `The postcode service answered with an error (${res.status}). Try again later.`);
    const { result } = await res.json();
    for (const c of batch) lookedUp.set(c, null);
    for (const r of result || []) if (r?.result && Number.isFinite(r.result.longitude)) lookedUp.set(r.query, [r.result.longitude, r.result.latitude]);
  }
  return new Map(codes.filter((c) => lookedUp.get(c)).map((c) => [c, lookedUp.get(c)]));
}

/** Fetch a pasted link, refusing to read past the size limit. */
async function fetchFile(url) {
  let res;
  try {
    res = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer' });
  } catch {
    throw new ImportError("That link can't be read from here: the site is unreachable or doesn't let other pages read it. Download the file and drop it here instead.");
  }
  if (!res.ok) throw new ImportError(`That link answered with an error (${res.status}).`);
  const parts = [];
  let size = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > LIMITS.file) {
      reader.cancel().catch(() => {});
      throw new ImportError(`That file is bigger than ${LIMITS.file / 1048576} MB, which is the most this can open.`);
    }
    parts.push(value);
  }
  const name = decodeURIComponent(new URL(url).pathname.split('/').pop() || '') || new URL(url).hostname;
  return { name, bytes: new Uint8Array(await new Blob(parts).arrayBuffer()) };
}

export function openImporter(ctx, { onLayer, onNotes }) {
  const { ui } = ctx;
  const { el } = ui;
  let win = null;
  let leave = null; // called when the window is closed while something waits for an answer
  let queue = Promise.resolve();
  let waiting = 0;

  function ensureWindow() {
    win ||= ui.window('mydata-import', {
      title: 'Import data',
      width: 460,
      onClose: () => {
        win = null;
        const f = leave;
        leave = null;
        f?.();
      },
    });
    return win;
  }
  const show = (...nodes) => ensureWindow().body.replaceChildren(...nodes.filter(Boolean));

  function open() {
    if (waiting) return ensureWindow();
    const input = el('input', { type: 'file', multiple: true, accept: ACCEPT, hidden: true });
    input.addEventListener('change', () => input.files.length && files([...input.files]));
    const box = el('textarea', { class: 'mydata-paste', rows: 4, spellcheck: 'false', placeholder: 'Paste a link, GeoJSON, KML, WKT or rows copied from a spreadsheet', 'aria-label': 'Paste data or a link' });
    show(
      el('button', { class: 'mydata-drop', type: 'button', onclick: () => input.click() }, el('b', { text: 'Drop a file anywhere, or click to choose' }), el('span', { text: 'GeoJSON, TopoJSON, KML, KMZ, GPX, CSV, TSV, WKT or a shapefile (zipped, or its parts together)' })),
      input,
      el('p', { class: 'muted', text: 'Or paste it:' }),
      box,
      el('button', { class: 'btn', text: 'Import pasted data', onclick: () => (box.value.trim() ? text(box.value) : box.focus()) }),
      el('p', { class: 'note', text: 'Files are read inside this browser and are not uploaded anywhere. Tables with postcodes are the one exception: you are asked first.' }),
    );
    return win;
  }

  const working = (msg) => {
    const line = el('span', { text: msg });
    show(el('div', { class: 'mydata-busy' }, el('span', { class: 'spinner' }), line));
    return (t) => (line.textContent = t);
  };

  /** Take File objects or { name, bytes }, one lot at a time. Resolves to the number of layers added. */
  function files(list) {
    waiting++;
    const p = queue.then(() => take(list)).finally(() => waiting--);
    queue = p.catch(() => {});
    return p;
  }

  async function text(str) {
    const t = str.trim();
    if (/^https?:\/\/\S+$/i.test(t)) {
      working('Downloading…');
      try {
        return await files([await fetchFile(t)]);
      } catch (err) {
        report([{ kind: 'error', name: 'Link', message: err instanceof ImportError ? err.message : 'The link is not valid.' }], 0);
        return 0;
      }
    }
    return files([{ name: 'Pasted data', bytes: new TextEncoder().encode(str) }]);
  }

  async function take(list) {
    working(list.length > 1 ? `Reading ${list.length} files…` : `Reading ${list[0].name}…`);
    const read = [], out = [];
    let added = 0;
    for (const f of list) {
      try {
        if (f.size > LIMITS.file) throw new ImportError(`The file is ${Math.round(f.size / 1048576)} MB. The most this can open is ${LIMITS.file / 1048576} MB.`);
        read.push({ name: f.name, bytes: f instanceof Blob ? new Uint8Array(await f.arrayBuffer()) : f.bytes }); // (a File has a bytes() method of its own)
      } catch (err) {
        out.push({ kind: 'error', name: f.name, message: err instanceof ImportError ? err.message : 'It could not be read. If it is a folder, drop the files inside it instead.' });
      }
    }
    const size = read.reduce((a, f) => a + f.bytes.length, 0);
    let results = [];
    try {
      results = read.length ? await job({ op: 'parse', files: read }, size > BIG, read.map((f) => f.bytes.buffer)) : [];
    } catch (err) {
      console.error('[mydata] import failed', err);
      out.push({ kind: 'error', name: list[0].name, message: `The file could not be read (${err.message}).` });
    }
    for (const r of results) {
      if (r.kind === 'table') {
        const done = await confirmTable(r, size > BIG);
        if (!done) continue;
        await onLayer(done);
        out.push(done);
        added++;
      } else if (r.kind === 'layer') {
        await onLayer(r);
        out.push(r);
        added++;
      } else if (r.kind === 'notes') {
        r.count = onNotes(r);
        out.push(r);
      } else out.push(r);
    }
    report(out, added);
    return added;
  }

  /** Say what happened. Closes by itself when there was nothing worth reading. */
  function report(out, added) {
    const bad = out.filter((r) => r.kind === 'error' || r.skipped || r.notes?.length);
    if (!bad.length) {
      win?.close();
      return;
    }
    const n = (v) => v.toLocaleString('en-GB');
    show(
      ...out.map((r) => {
        if (r.kind === 'error') return el('div', { class: 'mydata-report bad' }, el('b', { text: r.name }), el('p', { text: r.message }));
        if (r.kind === 'notes') return el('div', { class: 'mydata-report' }, el('b', { text: r.name }), el('p', { text: `Added ${r.count} notes.` }));
        return el(
          'div',
          { class: `mydata-report${r.skipped ? ' warn' : ''}` },
          el('b', { text: r.name }),
          el('p', { text: `Added ${n(r.layer.geoms.length)} feature${r.layer.geoms.length === 1 ? '' : 's'}${r.skipped ? `; left out ${n(r.skipped)}:` : '.'}` }),
          r.skipped ? el('ul', {}, r.examples.map((t) => el('li', { text: t })), r.skipped > r.examples.length ? el('li', { text: `and ${n(r.skipped - r.examples.length)} more` }) : null) : null,
          r.notes.map((t) => el('p', { class: 'muted', text: t })),
        );
      }),
      el('div', { class: 'btn-group' }, el('button', { class: 'btn small', text: 'Import something else', onclick: open }), el('button', { class: 'btn small', text: added ? 'Done' : 'Close', onclick: () => win?.close() })),
    );
  }

  /** Show the first rows and let the user correct which columns hold the position. Resolves to a layer result, or null if they cancel. */
  function confirmTable(item, big) {
    return new Promise((resolve) => {
      let table = item.table;
      let choice = { ...table.guess };
      const abort = new AbortController();
      const finish = (v) => {
        leave = null;
        resolve(v);
      };
      leave = () => {
        abort.abort();
        resolve(null);
      };

      const select = (label, options, value, onChange) => {
        const s = el('select', { 'aria-label': label });
        for (const [v, t] of options) s.append(el('option', { value: v, text: t }));
        s.value = String(value);
        s.addEventListener('change', () => onChange(s.value));
        return el('label', { class: 'mydata-field' }, el('span', { text: label }), s);
      };
      const reread = (opts) => {
        try {
          table = readTable(item.text, { delimiter: table.delimiter, header: table.header, ...opts });
          choice = { ...table.guess };
          draw();
        } catch (err) {
          draw(err.message);
        }
      };

      function draw(problem) {
        const cols = [['-1', 'Choose…'], ...table.names.map((n, i) => [String(i), n.slice(0, 60)])];
        const pick = (label, key) => select(label, cols, choice[key], (v) => ((choice[key] = Number(v)), draw()));
        const fields = {
          lonlat: () => [pick('Longitude', 'x'), pick('Latitude', 'y')],
          osgb: () => [pick('Easting', 'x'), pick('Northing', 'y')],
          postcode: () => [pick('Postcode', 'postcode')],
          wkt: () => [pick('Shape (WKT)', 'wkt')],
          none: () => [],
        }[choice.mode]();
        const codes = choice.mode === 'postcode' && choice.postcode >= 0 ? postcodesIn(table, choice.postcode) : [];
        const unknown = codes.filter((c) => !lookedUp.has(c)).length;

        // Try the first rows with this choice, so a wrong column shows at once
        let verdict = 'Choose how the position is given.', ok = false;
        if (choice.mode !== 'none') {
          const some = { ...table, records: table.records.slice(0, 200), lines: table.lines.slice(0, 200) };
          const n = some.records.length;
          const fake = choice.mode === 'postcode' ? new Map(codes.map((c) => [c, [-2.98, 53.4]])) : null;
          try {
            const r = tableToLayer(some, choice, fake);
            const [w, s] = r.bounds;
            verdict = r.geoms.length === n ? (n === 1 ? 'The row has a position.' : `All of the first ${n} rows have a position.`) : `${r.geoms.length} of the first ${n} rows have a position. ${r.issues.examples[0]}.`;
            if (!fake && !(w > -3.6 && w < -2.4 && s > 53 && s < 53.8)) verdict += ` The south-west corner is ${s.toFixed(3)}, ${w.toFixed(3)}, which is outside Liverpool.`;
            ok = true;
          } catch (err) {
            verdict = err.message;
          }
        }

        const used = new Set({ lonlat: [choice.x, choice.y], osgb: [choice.x, choice.y], postcode: [choice.postcode], wkt: [choice.wkt] }[choice.mode] || []);
        const shown = table.names.slice(0, 30);
        const mark = (i) => (used.has(i) ? 'used' : undefined);
        const add = el('button', { class: 'btn', text: unknown ? `Look up ${unknown.toLocaleString('en-GB')} postcode${unknown > 1 ? 's' : ''} and add` : 'Add to the map', disabled: !ok, onclick: submit });
        show(
          el('p', {}, el('b', { text: item.name }), ` ${table.records.length.toLocaleString('en-GB')} rows, ${table.names.length} columns`),
          el(
            'div',
            { class: 'mydata-fields' },
            select('Separator', Object.entries(DELIM_NAMES), table.delimiter, (v) => reread({ delimiter: v, header: undefined })),
            select('First row', [['1', 'Column names'], ['0', 'Data']], table.header ? '1' : '0', (v) => reread({ header: v === '1' })),
            select(
              'Position from',
              [['none', 'Choose…'], ['lonlat', 'Longitude and latitude'], ['osgb', 'British National Grid'], ['postcode', 'UK postcode'], ['wkt', 'Shape text (WKT)']],
              choice.mode,
              (v) => {
                choice.mode = v;
                draw();
              },
            ),
            fields,
          ),
          el('p', { class: ok && !problem ? 'muted' : 'mydata-bad', role: 'status', text: problem || verdict }),
          el(
            'div',
            { class: 'mydata-preview' },
            el(
              'table',
              {},
              el('tr', {}, shown.map((n, i) => el('th', { class: mark(i), text: n.slice(0, 60) }))),
              table.records.slice(0, 6).map((r) => el('tr', {}, shown.map((_, i) => el('td', { class: mark(i), text: (r[i] ?? '').slice(0, 80) })))),
            ),
          ),
          unknown
            ? el('p', { class: 'note' }, `The ${unknown.toLocaleString('en-GB')} different postcodes in this column will be sent to `, el('a', { href: 'https://postcodes.io', target: '_blank', rel: 'noopener noreferrer', text: 'postcodes.io' }), ' to find their positions. Nothing else from the file is sent.')
            : null,
          el('div', { class: 'mydata-actions' }, add, el('button', { class: 'btn small', text: 'Cancel', onclick: () => win.close() })),
        );
      }

      async function submit() {
        const say = working('Placing the rows…');
        try {
          let found = null;
          if (choice.mode === 'postcode') {
            found = await geocode(postcodesIn(table, choice.postcode), (a, b) => say(`Looking up postcodes: ${a.toLocaleString('en-GB')} of ${b.toLocaleString('en-GB')}`), abort.signal);
            say('Placing the rows…');
          }
          finish(await job({ op: 'table', item: { name: item.name, format: item.format, table }, choice, found }, big));
        } catch (err) {
          if (abort.signal.aborted) return;
          if (!(err instanceof ImportError)) console.error('[mydata] table import failed', err);
          draw(err.message);
        }
      }
      draw();
    });
  }

  // ---- drop anywhere on the page ----
  let overlay = null, depth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  const clear = () => {
    depth = 0;
    overlay?.remove();
    overlay = null;
  };
  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth++;
    if (!overlay) document.getElementById('app-ui').append((overlay = el('div', { class: 'mydata-overlay' }, el('div', {}, el('b', { text: 'Drop to add it to the city' }), el('span', { text: SUPPORTED })))));
  });
  window.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  window.addEventListener('dragleave', (e) => {
    if (hasFiles(e) && --depth <= 0) clear();
  });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    clear();
    const list = [...e.dataTransfer.files];
    if (list.length) files(list);
  });

  return { open, files, text };
}
