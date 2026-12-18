// Runs the importers off the page's thread for big files.
//   { op: 'parse', files } -> { result }    { op: 'table', item, choice, found } -> { result }

import { finishTable, parseFiles } from './parse.js';
import { ImportError } from './base.js';

self.onmessage = async ({ data }) => {
  try {
    const result = data.op === 'parse' ? await parseFiles(data.files) : finishTable(data.item, data.choice, data.found);
    self.postMessage({ result });
  } catch (err) {
    self.postMessage({ error: err.message, known: err instanceof ImportError });
  }
};
