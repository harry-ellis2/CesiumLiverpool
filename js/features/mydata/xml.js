// A small XML reader for KML and GPX that also works in a worker and in Node,
// where there is no DOMParser. It is not a validating parser on purpose: a
// DOCTYPE is skipped, so no entity can be declared, expanded or fetched, and
// only the five built-in entities and character codes are decoded.
//
// parseXml(text) -> { name, prefix, attrs, children, text }: names lose their
// namespace prefix (kml:Placemark -> Placemark); text is the element's own text.

import { ImportError, LIMITS } from './base.js';

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
export const decodeEntities = (s) =>
  s.includes('&')
    ? s.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|(amp|lt|gt|quot|apos));/gi, (m, d, x, n) => {
        if (n) return ENT[n.toLowerCase()];
        const c = d ? Number(d) : parseInt(x, 16);
        return c > 0 && c <= 0x10ffff ? String.fromCodePoint(c) : '';
      })
    : s;

const split = (q) => {
  const i = q.indexOf(':');
  return i < 0 ? ['', q] : [q.slice(0, i), q.slice(i + 1)];
};

export function parseXml(src) {
  const lineAt = (i) => {
    let n = 1;
    for (let k = src.indexOf('\n'); k >= 0 && k < i; k = src.indexOf('\n', k + 1)) n++;
    return n;
  };
  const fail = (i, msg) => {
    throw new ImportError(`Line ${lineAt(i)}: ${msg}`);
  };
  const root = { name: '', prefix: '', attrs: new Map(), children: [], text: '' };
  const stack = [root];
  const attrRe = /([^\s=/<>"']+)\s*=\s*("[^"]*"|'[^']*')/g;
  let i = 0;
  const end = src.length;
  const skipTo = (mark, from, what) => {
    const k = src.indexOf(mark, from);
    if (k < 0) fail(from, `${what} is never closed. The file may be cut short.`);
    return k + mark.length;
  };
  while (i < end) {
    const top = stack[stack.length - 1];
    if (src.charCodeAt(i) !== 60) {
      let k = src.indexOf('<', i);
      if (k < 0) k = end;
      if (stack.length > 1) top.text += decodeEntities(src.slice(i, k));
      i = k;
      continue;
    }
    if (src.startsWith('<!--', i)) i = skipTo('-->', i + 4, 'a comment');
    else if (src.startsWith('<![CDATA[', i)) {
      const k = skipTo(']]>', i + 9, 'a CDATA block');
      top.text += src.slice(i + 9, k - 3);
      i = k;
    } else if (src.startsWith('<?', i)) i = skipTo('?>', i + 2, 'a processing instruction');
    else if (src.startsWith('<!', i)) {
      // <!DOCTYPE ...[ ... ]>: step over the whole thing, declarations included
      let k = i + 2, depth = 0, quote = '';
      for (; k < end; k++) {
        const c = src[k];
        if (quote) quote = c === quote ? '' : quote;
        else if (c === '"' || c === "'") quote = c;
        else if (c === '[') depth++;
        else if (c === ']') depth--;
        else if (c === '>' && depth <= 0) break;
      }
      if (k >= end) fail(i, 'the document type is never closed');
      i = k + 1;
    } else if (src[i + 1] === '/') {
      const k = skipTo('>', i + 2, 'a closing tag');
      const name = src.slice(i + 2, k - 1).trim();
      if (stack.length < 2 || split(name)[1] !== top.name) fail(i, `found </${name.slice(0, 40)}> where ${top.name ? `</${top.name}>` : 'the first element'} was expected.`);
      stack.pop();
      i = k;
    } else {
      let k = i + 1, quote = '';
      for (; k < end; k++) {
        const c = src[k];
        if (quote) quote = c === quote ? '' : quote;
        else if (c === '"' || c === "'") quote = c;
        else if (c === '>') break;
      }
      if (k >= end) fail(i, 'a tag is never closed. The file may be cut short.');
      const self = src[k - 1] === '/';
      const tag = src.slice(i + 1, self ? k - 1 : k);
      const m = /^[^\s/<>"'=]+/.exec(tag);
      if (!m) fail(i, 'this is not valid XML.');
      const [prefix, name] = split(m[0]);
      const node = { name, prefix, attrs: new Map(), children: [], text: '' };
      if (tag.length > m[0].length) {
        attrRe.lastIndex = m[0].length;
        for (let a; (a = attrRe.exec(tag)); ) node.attrs.set(split(a[1])[1], decodeEntities(a[2].slice(1, -1)));
      }
      top.children.push(node);
      if (!self) {
        if (stack.length > LIMITS.depth) fail(i, 'the elements are nested too deeply.');
        stack.push(node);
      }
      i = k + 1;
    }
  }
  if (stack.length > 1) fail(end, `<${stack[stack.length - 1].name}> is never closed. The file may be cut short.`);
  if (!root.children.length) throw new ImportError('This is not an XML file.');
  return root.children[0];
}

export const child = (node, name) => node.children.find((c) => c.name === name);
export const childText = (node, name) => child(node, name)?.text.trim() || '';

/** Readable text from the HTML that KML descriptions carry. The result is still only ever shown as text. */
export function htmlToText(s) {
  if (!/[<&]/.test(s)) return s.trim();
  const t = s
    .replace(/<(script|style|head)\b[\s\S]*?(<\/\1\s*>|$)/gi, '')
    .replace(/<!--[\s\S]*?(-->|$)/g, '')
    .replace(/<\/t[dh]\s*>/gi, ' ')
    .replace(/<(br|\/p|\/div|\/tr|\/li|\/h\d)\b[^>]*>/gi, '\n')
    .replace(/<\/?[a-z][^>]*>/gi, '');
  return decodeEntities(t.replace(/&nbsp;/gi, ' '))
    .replace(/[ \t]+/g, ' ')
    .replace(/ ?\n[\s]*/g, '\n')
    .trim();
}
