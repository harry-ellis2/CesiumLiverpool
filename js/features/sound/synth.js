// The ambient sounds, made in the browser with Web Audio: no sound files.
//
//   wind     brown noise through a low-pass filter whose cut-off and level drift
//            slowly, like gusts
//   rain     white noise, band-limited to a hiss, with a slow wobble
//   water    deep brown noise that swells and falls like waves on a wall
//   traffic  a low rumble, plus single cars passing from one side to the other
//   gulls    short "kee-ow" calls: a falling, buzzy tone, two to four at a time
//
// createSynth() needs a user gesture to have happened (browsers start audio
// only after one). close() stops every timer and closes the AudioContext.

import { LAYERS, nextGap } from './mix.js';

export function createSynth(ac = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'playback' })) {
  // (Tests pass an OfflineAudioContext to render the sounds without speakers.)
  const master = ac.createGain();
  master.gain.value = 0;
  // A gentle limiter in case several one-off sounds land together.
  const comp = ac.createDynamicsCompressor();
  comp.threshold.value = -6;
  comp.ratio.value = 4;
  master.connect(comp).connect(ac.destination);

  const level = {}; // layer -> GainNode set from the mix
  const current = {}; // layer -> last level (0..1) asked for, for the one-off sounds
  for (const k of LAYERS) {
    level[k] = ac.createGain();
    level[k].gain.value = 0;
    level[k].connect(master);
    current[k] = 0;
  }
  const timers = new Set();
  const sources = [];

  // ---- noise ----
  function noiseBuffer(kind, seconds = 4) {
    const n = Math.round(ac.sampleRate * seconds);
    const buf = ac.createBuffer(1, n, ac.sampleRate);
    const d = buf.getChannelData(0);
    let last = 0;
    for (let i = 0; i < n; i++) {
      const w = Math.random() * 2 - 1;
      if (kind === 'brown') {
        last = (last + 0.02 * w) / 1.02;
        d[i] = last * 3.5;
      } else d[i] = w;
    }
    // Fade the ends together so the loop doesn't click.
    const f = Math.min(2000, n >> 4);
    for (let i = 0; i < f; i++) {
      const a = i / f;
      d[i] = d[i] * a + d[n - f + i] * (1 - a);
    }
    return buf;
  }
  const white = noiseBuffer('white');
  const brown = noiseBuffer('brown');

  function loop(buf) {
    const s = ac.createBufferSource();
    s.buffer = buf;
    s.loop = true;
    s.loopEnd = buf.duration - 0.05;
    s.start(0, Math.random() * buf.duration * 0.5);
    sources.push(s);
    return s;
  }
  function lfo(freq, depth, target) {
    const o = ac.createOscillator();
    o.frequency.value = freq;
    const g = ac.createGain();
    g.gain.value = depth;
    o.connect(g).connect(target);
    o.start();
    sources.push(o);
  }
  function filter(type, freq, q = 0.7) {
    const f = ac.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    f.Q.value = q;
    return f;
  }

  // ---- steady layers ----
  {
    const lp = filter('lowpass', 420);
    const gust = ac.createGain();
    gust.gain.value = 0.75;
    loop(brown).connect(lp).connect(gust).connect(level.wind);
    lfo(0.07, 260, lp.frequency);
    lfo(0.11, 0.25, gust.gain);
  }
  {
    const hp = filter('highpass', 900);
    const lp = filter('lowpass', 7000);
    const wob = ac.createGain();
    wob.gain.value = 0.8;
    loop(white).connect(hp).connect(lp).connect(wob).connect(level.rain);
    lfo(0.23, 0.12, wob.gain);
  }
  {
    const lp = filter('lowpass', 520);
    const swell = ac.createGain();
    swell.gain.value = 0.6;
    loop(brown).connect(lp).connect(swell).connect(level.water);
    lfo(0.16, 0.4, swell.gain);
    lfo(0.05, 120, lp.frequency);
  }
  {
    const lp = filter('lowpass', 220);
    const g = ac.createGain();
    g.gain.value = 0.55;
    loop(brown).connect(lp).connect(g).connect(level.traffic);
  }

  // ---- one-off sounds ----
  function car() {
    const t = ac.currentTime + 0.05;
    const dur = 2.2 + Math.random() * 1.8;
    const src = ac.createBufferSource();
    src.buffer = brown;
    const bp = filter('bandpass', 260, 0.9);
    const g = ac.createGain();
    const pan = ac.createStereoPanner();
    const dir = Math.random() < 0.5 ? -1 : 1;
    pan.pan.setValueAtTime(-0.9 * dir, t);
    pan.pan.linearRampToValueAtTime(0.9 * dir, t + dur);
    // Doppler-ish: a little higher coming in, lower going away.
    bp.frequency.setValueAtTime(320, t);
    bp.frequency.linearRampToValueAtTime(520, t + dur * 0.5);
    bp.frequency.linearRampToValueAtTime(240, t + dur);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.9, t + dur * 0.5);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(bp).connect(g).connect(pan).connect(level.traffic);
    src.start(t, Math.random() * 2);
    src.stop(t + dur + 0.05);
    src.onended = () => src.disconnect();
  }

  function gull() {
    const calls = 2 + Math.floor(Math.random() * 3);
    const pan = ac.createStereoPanner();
    pan.pan.value = Math.random() * 1.6 - 0.8;
    pan.connect(level.gulls);
    const pitch = 0.85 + Math.random() * 0.3; // each bird a little different
    let t = ac.currentTime + 0.05;
    let end = t;
    for (let i = 0; i < calls; i++) {
      const long = i === 0 ? 0.42 : 0.22 + Math.random() * 0.1; // "keee-ow", then "kyow kyow"
      const o = ac.createOscillator();
      o.type = 'sawtooth';
      const bp = filter('bandpass', 1800 * pitch, 2);
      const g = ac.createGain();
      o.frequency.setValueAtTime(1150 * pitch, t);
      o.frequency.exponentialRampToValueAtTime(1900 * pitch, t + 0.06);
      o.frequency.exponentialRampToValueAtTime(950 * pitch, t + long);
      bp.frequency.setValueAtTime(2200 * pitch, t);
      bp.frequency.exponentialRampToValueAtTime(1300 * pitch, t + long);
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(5, t + 0.03); // loud: little of a narrow-band sawtooth gets through
      g.gain.exponentialRampToValueAtTime(0.0001, t + long);
      o.connect(bp).connect(g).connect(pan);
      o.start(t);
      o.stop(t + long + 0.02);
      o.onended = () => o.disconnect();
      end = t + long;
      t += long + 0.08 + Math.random() * 0.12;
    }
    const tm = setTimeout(() => (timers.delete(tm), pan.disconnect()), (end - ac.currentTime + 0.5) * 1000);
    timers.add(tm);
  }

  /** Keep a one-off sound coming at a rate set by its layer's level. */
  function every(layer, play, opts) {
    let tm = null;
    const schedule = () => {
      const gap = nextGap(current[layer], Math.random(), opts);
      // While a layer is silent, look again in a few seconds.
      tm = setTimeout(
        () => {
          timers.delete(tm);
          if (ac.state === 'closed') return;
          if (current[layer] > 0.02 && ac.state === 'running') play();
          schedule();
        },
        (Number.isFinite(gap) ? gap : 3) * 1000,
      );
      timers.add(tm);
    };
    schedule();
  }
  every('gulls', gull, { busiest: 2.5, minGap: 1.2 });
  every('traffic', car, { busiest: 2, minGap: 0.8 });

  return {
    ac,
    /** gains: { layer: gain } (already including the volume); levels: { layer: 0..1 } */
    set(gains, levels) {
      const t = ac.currentTime;
      master.gain.setTargetAtTime(1, t, 0.3);
      for (const k of LAYERS) {
        level[k].gain.setTargetAtTime(gains[k] || 0, t, 0.8); // smooth: no steps as the view moves
        current[k] = levels[k] || 0;
      }
    },
    state: () => ac.state,
    /** Play one gull call or passing car now (tests, and nothing else). */
    trigger: { gulls: gull, traffic: car },
    /** For tests: what the graph is set to right now. */
    snapshot: () => ({
      state: ac.state,
      sampleRate: ac.sampleRate,
      master: master.gain.value,
      layers: Object.fromEntries(LAYERS.map((k) => [k, +level[k].gain.value.toFixed(4)])),
      sources: sources.length,
      timers: timers.size,
    }),
    async close() {
      for (const tm of timers) clearTimeout(tm);
      timers.clear();
      for (const s of sources) {
        try {
          s.stop();
        } catch {
          /* already stopped */
        }
      }
      sources.length = 0;
      if (ac.state !== 'closed' && ac.close) await ac.close();
    },
  };
}
