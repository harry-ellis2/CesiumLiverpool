// The panel shows every feature's section as a greyed-out placeholder before
// the feature modules load (js/main.js), using the metadata in
// js/features/index.js. These tests read each feature's source and check that
// metadata still matches its ui.section(...) calls, so the two can't drift.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FEATURES, featureLabel } from '../js/features/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const JS = path.join(ROOT, 'js');

// The panel's group ids, read from js/core/ui.js (which needs a browser to import).
const GROUPS_ORDER = (() => {
  const block = readFileSync(path.join(JS, 'core', 'ui.js'), 'utf8').match(/export const GROUPS = \[([\s\S]*?)\];/);
  assert.ok(block, 'GROUPS not found in js/core/ui.js');
  return [...block[1].matchAll(/id:\s*'(\w+)'/g)].map((m) => m[1]);
})();

/** A JS string literal's value ('…' or "…"; no template literals). */
const STR = String.raw`'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"`;
const unquote = (m, i) => (m[i] ?? m[i + 1] ?? '').replace(/\\(.)/g, '$1');

/** `const NAME = '…'` constants in a file, so ui.section(ID, TITLE, …) can be resolved. */
function constants(src) {
  const out = {};
  for (const m of src.matchAll(new RegExp(String.raw`\bconst\s+([A-Z_][A-Z0-9_]*)\s*=\s*(?:${STR})\s*;`, 'g'))) out[m[1]] = unquote(m, 2);
  return out;
}

/** Every ui.section(id, title, { … }) call in a feature's file and its helper folder. */
function declaredSections(featurePath) {
  const files = [featurePath];
  const dir = featurePath.replace(/\.js$/, '');
  const walk = (d) => {
    for (const f of readdirSync(d)) {
      const p = path.join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.m?js$/.test(f)) files.push(p);
    }
  };
  if (existsSync(dir) && statSync(dir).isDirectory()) walk(dir);

  const found = [];
  const arg = String.raw`\s*(?:${STR}|([A-Z_][A-Z0-9_]*))\s*`;
  const call = new RegExp(String.raw`\bui\.section\(${arg},${arg},\s*\{([^}]*)\}\s*\)`, 'g');
  for (const file of files) {
    const src = readFileSync(file, 'utf8');
    const consts = constants(src);
    for (const m of src.matchAll(call)) {
      const id = m[3] ? consts[m[3]] : unquote(m, 1);
      const title = m[6] ? consts[m[6]] : unquote(m, 4);
      assert.ok(id !== undefined && title !== undefined, `${path.relative(ROOT, file)}: can't resolve ${m[0]}`);
      const opts = {};
      for (const o of m[7].matchAll(new RegExp(String.raw`(\w+)\s*:\s*(?:${STR}|(-?\d+(?:\.\d+)?)|(true|false))`, 'g'))) {
        opts[o[1]] = o[4] !== undefined ? Number(o[4]) : o[5] !== undefined ? o[5] === 'true' : unquote(o, 2);
      }
      found.push({ file: path.relative(ROOT, file), id, title, icon: opts.icon ?? '', group: opts.group ?? 'system', order: opts.order ?? 100 });
    }
  }
  return found;
}

const fileOf = (f) => path.join(JS, f.path);
/** The id and title at the top of a feature's default export (literals or consts). */
function exported(f) {
  const src = readFileSync(fileOf(f), 'utf8');
  const consts = constants(src);
  const val = String.raw`\s*(?:${STR}|([A-Z_][A-Z0-9_]*))\s*`;
  const m = src.match(new RegExp(String.raw`export default \{\s*id:${val},\s*title:${val},`));
  if (!m) return null;
  return { id: m[3] ? consts[m[3]] : unquote(m, 1), title: m[6] ? consts[m[6]] : unquote(m, 4) };
}
const pick = ({ id, title, icon, group, order }) => ({ id, title, icon, group, order });

test('every feature file exists and its default export has the listed id', () => {
  const ids = new Set();
  for (const f of FEATURES) {
    assert.ok(!ids.has(f.id), `duplicate feature id ${f.id}`);
    ids.add(f.id);
    assert.ok(existsSync(fileOf(f)), `${f.path} is missing`);
    const m = exported(f);
    assert.ok(m, `${f.path}: no default export { id, title, … }`);
    assert.equal(m.id, f.id, `${f.path} should export id '${f.id}'`);
    assert.ok(Array.isArray(f.sections), `${f.id}: sections should be an array (empty if it has none)`);
  }
});

test("each feature's section metadata matches its ui.section(...) calls", () => {
  const owner = new Map(); // section id -> metadata, from the first feature that lists it
  for (const f of FEATURES) {
    const declared = declaredSections(fileOf(f));
    // Every section listed for the feature is one it really creates, with the same title, icon, group and order.
    for (const s of f.sections) {
      const d = declared.find((x) => x.id === s.id);
      assert.ok(d, `${f.id}: index.js lists section '${s.id}' but ${f.path} never calls ui.section('${s.id}', …)`);
      assert.deepEqual(pick(s), pick(d), `${f.id}: index.js metadata for section '${s.id}' differs from ${d.file}`);
      assert.ok(!owner.has(s.id), `section '${s.id}' is listed under two features`);
      owner.set(s.id, s);
    }
    // Every section the feature creates is listed, either under it or under an
    // earlier feature that creates it first (tilesets adds rows to performance's).
    for (const d of declared) {
      const s = owner.get(d.id);
      assert.ok(s, `${f.id}: ${d.file} creates section '${d.id}', which index.js doesn't list (add it to ${f.id}'s sections)`);
      assert.deepEqual(pick(d), pick(s), `${f.id}: ${d.file} calls ui.section('${d.id}', …) with different metadata from index.js`);
    }
  }
});

test('section metadata uses known groups and unique orders', () => {
  const seen = new Map();
  for (const f of FEATURES) {
    for (const s of f.sections) {
      assert.ok(GROUPS_ORDER.includes(s.group), `${s.id}: unknown group '${s.group}'`);
      assert.equal(typeof s.order, 'number', `${s.id}: order should be a number`);
      assert.ok(s.title && s.icon, `${s.id}: needs a title and an icon`);
      const key = `${s.group}:${s.order}`;
      assert.ok(!seen.has(key), `${s.id} and ${seen.get(key)} share order ${s.order} in ${s.group}, so their order would depend on load order`);
      seen.set(key, s.id);
    }
  }
});

test('features without a section have a label that matches their default export title', () => {
  for (const f of FEATURES) {
    const label = featureLabel(f);
    assert.ok(label, `${f.id}: no label for the loading bar`);
    if (f.sections.length) continue;
    assert.equal(f.title, exported(f).title, `${f.id}: index.js title differs from the module's`);
  }
});
