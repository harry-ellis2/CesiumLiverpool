// A small WebM writer: one video track, frames already encoded by WebCodecs.
// MediaRecorder stamps frames with the time they arrive, so a video made slowly
// would play slowly; here each frame carries its own timestamp. Pure bytes, no
// browser APIs (tests/tours.test.mjs).
//
//   const w = createWebm({ width, height, codec: 'V_VP9', fps });
//   w.add(bytes, timeMs, isKeyFrame); ...
//   new Blob(w.finish(), { type: 'video/webm' })
//
// WebM is EBML: nested elements of id, size, data.
// https://www.matroska.org/technical/elements.html

const utf8 = new TextEncoder();

/** Big-endian bytes of a whole number, as few as possible. */
export function uint(n) {
  const out = [];
  do {
    out.unshift(n % 256);
    n = Math.floor(n / 256);
  } while (n > 0);
  return Uint8Array.from(out);
}

/** An EBML size: the number of leading zero bits gives the length. */
export function vint(n, length = 0) {
  let len = length || 1;
  if (!length) while (n >= 2 ** (7 * len) - 1) len++;
  const out = new Uint8Array(len);
  for (let i = len - 1; i >= 0; i--) {
    out[i] = n % 256;
    n = Math.floor(n / 256);
  }
  out[0] |= 1 << (8 - len);
  return out;
}

const float64 = (v) => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setFloat64(0, v);
  return b;
};

export function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** One element. data: bytes, a string, or a list of elements. */
function element(id, data, sizeBytes) {
  const body = typeof data === 'string' ? utf8.encode(data) : Array.isArray(data) ? concat(data) : data;
  return concat([uint(id), vint(body.length, sizeBytes), body]);
}

const CLUSTER_MS = 5000;

export function createWebm({ width, height, codec, fps }) {
  const header = element(0x1a45dfa3, [
    element(0x4286, uint(1)), // EBMLVersion
    element(0x42f7, uint(1)), // EBMLReadVersion
    element(0x42f2, uint(4)), // EBMLMaxIDLength
    element(0x42f3, uint(8)), // EBMLMaxSizeLength
    element(0x4282, 'webm'), // DocType
    element(0x4287, uint(4)), // DocTypeVersion
    element(0x4285, uint(2)), // DocTypeReadVersion
  ]);
  const tracks = element(0x1654ae6b, [
    element(0xae, [
      element(0xd7, uint(1)), // TrackNumber
      element(0x73c5, uint(1)), // TrackUID
      element(0x83, uint(1)), // TrackType: video
      element(0x9c, uint(0)), // FlagLacing
      element(0x86, codec),
      element(0x23e383, uint(Math.round(1e9 / fps))), // DefaultDuration (ns)
      element(0xe0, [element(0xb0, uint(width)), element(0xba, uint(height))]),
    ]),
  ]);

  const clusters = []; // { time, blocks: [bytes] }
  let last = 0;

  return {
    add(bytes, timeMs, key) {
      const time = Math.round(timeMs);
      last = Math.max(last, time);
      let c = clusters[clusters.length - 1];
      // Seeking lands on clusters, so start them on key frames. Block times are
      // 16-bit offsets from the cluster's, so never let one run past 32 s.
      if (!c || (key && time - c.time >= CLUSTER_MS) || time - c.time > 30000) clusters.push((c = { time, blocks: [], key }));
      const offset = time - c.time;
      c.blocks.push(element(0xa3, concat([vint(1), Uint8Array.of((offset >> 8) & 255, offset & 255, key ? 0x80 : 0), bytes])));
    },
    /** The file, as a list of byte arrays. */
    finish() {
      const info = element(0x1549a966, [
        element(0x2ad7b1, uint(1000000)), // TimestampScale: 1 ms
        element(0x4489, float64(last + 1000 / fps)), // Duration
        element(0x4d80, 'MetaLiverpool'), // MuxingApp
        element(0x5741, 'MetaLiverpool'), // WritingApp
      ]);
      const data = clusters.map((c) => element(0x1f43b675, [element(0xe7, uint(c.time)), ...c.blocks]));
      // Cues say where each cluster starts, counted from the end of the Segment's
      // own header. They go before the clusters, so their size has to be known
      // first: positions are written with a fixed 8 bytes.
      const fixed = (n) => {
        const b = uint(n);
        return concat([new Uint8Array(8 - b.length), b]);
      };
      const cues = (start) => {
        let at = start;
        return element(0x1c53bb6b, clusters.map((c, i) => {
          const cue = element(0xbb, [element(0xb3, uint(c.time)), element(0xb7, [element(0xf7, uint(1)), element(0xf1, fixed(at))])]);
          at += data[i].length;
          return cue;
        }));
      };
      const before = info.length + tracks.length;
      const size = cues(0).length;
      const index = cues(before + size);
      const total = before + size + data.reduce((n, d) => n + d.length, 0);
      return [header, uint(0x18538067), vint(total, 8), info, tracks, index, ...data];
    },
  };
}
