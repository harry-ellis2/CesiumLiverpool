// Procedural sound for web-slinging mode. Everything is synthesised with the
// Web Audio API (no sound files): web shots, impacts, wind that rises with
// speed, landings and the activation sting.
//
// createAudio() must be called from a user gesture (the Konami key press) so
// the browser lets the AudioContext start.

export function createAudio() {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return silentAudio();
  const ac = new AC();

  // master -> focus low-pass (slow-motion muffles the world) -> compressor -> out
  const master = ac.createGain();
  master.gain.value = 0.8;
  const focusLp = ac.createBiquadFilter();
  focusLp.type = 'lowpass';
  focusLp.frequency.value = 20000;
  focusLp.Q.value = 0.9;
  const comp = ac.createDynamicsCompressor();
  comp.threshold.value = -14;
  comp.knee.value = 10;
  comp.ratio.value = 4;
  comp.attack.value = 0.003;
  comp.release.value = 0.2;
  master.connect(focusLp).connect(comp).connect(ac.destination);

  // Two seconds of white noise, reused by every noisy sound.
  const noise = ac.createBuffer(1, ac.sampleRate * 2, ac.sampleRate);
  {
    const d = noise.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  }

  const now = () => ac.currentTime;

  function noiseSrc(loop = false) {
    const s = ac.createBufferSource();
    s.buffer = noise;
    s.loop = loop;
    // Start somewhere random so repeated sounds don't sound identical.
    return s;
  }

  function env(gainNode, t, attack, peak, decay) {
    const g = gainNode.gain;
    g.cancelScheduledValues(t);
    g.setValueAtTime(0.0001, t);
    g.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + attack);
    g.exponentialRampToValueAtTime(0.0001, t + attack + decay);
  }

  function panner(pan) {
    if (ac.createStereoPanner) {
      const p = ac.createStereoPanner();
      p.pan.value = pan;
      p.connect(master);
      return p;
    }
    return master;
  }

  // Filtered noise burst with a frequency sweep.
  function sweep({ type = 'bandpass', f0, f1, q = 1, dur, peak, attack = 0.004, pan = 0, delay = 0 }) {
    const t = now() + delay;
    const src = noiseSrc();
    const f = ac.createBiquadFilter();
    f.type = type;
    f.Q.value = q;
    f.frequency.setValueAtTime(f0, t);
    f.frequency.exponentialRampToValueAtTime(f1, t + dur);
    const g = ac.createGain();
    env(g, t, attack, peak, dur);
    src.connect(f).connect(g).connect(panner(pan));
    src.start(t, Math.random() * 1.5);
    src.stop(t + attack + dur + 0.05);
  }

  // Oscillator blip with a pitch glide.
  function tone({ type = 'sine', f0, f1, dur, peak, attack = 0.003, pan = 0, delay = 0 }) {
    const t = now() + delay;
    const o = ac.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(Math.max(1, f1), t + dur);
    const g = ac.createGain();
    env(g, t, attack, peak, dur);
    o.connect(g).connect(panner(pan));
    o.start(t);
    o.stop(t + attack + dur + 0.05);
  }

  // ---- wind: looped noise through a band-pass whose level and pitch follow speed ----
  const wind = noiseSrc(true);
  const windBp = ac.createBiquadFilter();
  windBp.type = 'bandpass';
  windBp.Q.value = 0.6;
  windBp.frequency.value = 400;
  const windLp = ac.createBiquadFilter();
  windLp.type = 'lowpass';
  windLp.frequency.value = 2400;
  const windGain = ac.createGain();
  windGain.gain.value = 0;
  wind.connect(windBp).connect(windLp).connect(windGain).connect(master);
  wind.start();
  // A low rumble layer for real speed.
  const rumble = noiseSrc(true);
  const rumbleLp = ac.createBiquadFilter();
  rumbleLp.type = 'lowpass';
  rumbleLp.frequency.value = 160;
  const rumbleGain = ac.createGain();
  rumbleGain.gain.value = 0;
  rumble.connect(rumbleLp).connect(rumbleGain).connect(master);
  rumble.start(0, 0.7);

  // ---- rope tension: a quiet detuned hum while hanging on a taut web ----
  const humA = ac.createOscillator();
  const humB = ac.createOscillator();
  humA.type = 'sawtooth';
  humB.type = 'sawtooth';
  humA.frequency.value = 72;
  humB.frequency.value = 72.7;
  const humLp = ac.createBiquadFilter();
  humLp.type = 'lowpass';
  humLp.frequency.value = 300;
  const humGain = ac.createGain();
  humGain.gain.value = 0;
  humA.connect(humLp);
  humB.connect(humLp);
  humLp.connect(humGain).connect(master);
  humA.start();
  humB.start();

  let heartbeat = null;
  let closed = false;

  return {
    ctx: ac,
    resume() {
      if (ac.state === 'suspended') ac.resume().catch(() => {});
    },
    setVolume(v) {
      master.gain.setTargetAtTime(Math.max(0, v), now(), 0.05);
    },

    /** Web leaves the launcher. pan: -1 left hand .. 1 right hand. */
    thwip(pan = 0) {
      sweep({ f0: 1400, f1: 6200, q: 2.2, dur: 0.11, peak: 0.55, pan });
      sweep({ type: 'highpass', f0: 3000, f1: 9000, q: 0.7, dur: 0.07, peak: 0.25, pan });
      tone({ type: 'triangle', f0: 1800, f1: 3400, dur: 0.05, peak: 0.08, pan });
      // Pneumatic kick of the launcher.
      tone({ f0: 160, f1: 60, dur: 0.07, peak: 0.35, pan });
    },

    /** Web sticks. dist (m) makes far hits a bit softer and duller. */
    attach(dist = 30, pan = 0) {
      const k = Math.max(0.35, 1 - dist / 260);
      sweep({ type: 'lowpass', f0: 1800 * k + 300, f1: 200, q: 0.8, dur: 0.12, peak: 0.45 * k, pan: pan * 0.5 });
      // Twang as the line goes taut.
      tone({ type: 'triangle', f0: 240, f1: 150, dur: 0.45, peak: 0.16, attack: 0.01, delay: 0.03 });
      tone({ type: 'sine', f0: 480, f1: 300, dur: 0.3, peak: 0.06, attack: 0.01, delay: 0.03 });
      tone({ f0: 95, f1: 48, dur: 0.22, peak: 0.5 });
    },

    miss() {
      sweep({ f0: 2600, f1: 500, q: 1.2, dur: 0.32, peak: 0.18 });
    },

    /** Let go of a web. perfect = timed release bonus. */
    release(perfect = false, speed = 0) {
      sweep({ f0: 300, f1: 1700, q: 0.8, dur: 0.35, peak: 0.12 + Math.min(0.25, speed / 220), attack: 0.05 });
      if (perfect) {
        tone({ type: 'sine', f0: 880, f1: 880, dur: 0.7, peak: 0.12, attack: 0.005 });
        tone({ type: 'sine', f0: 1320, f1: 1320, dur: 0.6, peak: 0.09, attack: 0.005, delay: 0.06 });
        tone({ type: 'sine', f0: 1760, f1: 1760, dur: 0.5, peak: 0.07, attack: 0.005, delay: 0.12 });
      }
    },

    zip() {
      tone({ type: 'sawtooth', f0: 200, f1: 900, dur: 0.35, peak: 0.08, attack: 0.02 });
      sweep({ f0: 500, f1: 3000, q: 1.5, dur: 0.4, peak: 0.2, attack: 0.03 });
    },

    jump(power = 0) {
      sweep({ f0: 250, f1: 900 + power * 1200, q: 0.9, dur: 0.22 + power * 0.2, peak: 0.12 + power * 0.2, attack: 0.01 });
      if (power > 0.3) tone({ f0: 70, f1: 40, dur: 0.3, peak: 0.4 * power });
    },

    /** Hitting the ground. strength 0..1 (1 = superhero landing). */
    land(strength = 0.5) {
      const s = Math.min(1, Math.max(0.05, strength));
      tone({ f0: 90, f1: 34, dur: 0.18 + s * 0.35, peak: 0.25 + s * 0.6 });
      sweep({ type: 'lowpass', f0: 900 + s * 1600, f1: 120, q: 0.7, dur: 0.12 + s * 0.3, peak: 0.15 + s * 0.4 });
      if (s > 0.6) sweep({ type: 'bandpass', f0: 2400, f1: 700, q: 0.6, dur: 0.6, peak: 0.12, delay: 0.04 }); // debris
    },

    wallHit(strength = 0.5) {
      const s = Math.min(1, Math.max(0.05, strength));
      tone({ f0: 130, f1: 55, dur: 0.15, peak: 0.2 + s * 0.4 });
      sweep({ type: 'lowpass', f0: 2200, f1: 200, q: 0.9, dur: 0.12, peak: 0.12 + s * 0.3 });
    },

    chargeTick(level) {
      tone({ type: 'square', f0: 300 + level * 500, f1: 320 + level * 520, dur: 0.03, peak: 0.03 });
    },

    /** The Konami code was accepted: riser + impact. */
    sting() {
      const t = now();
      const o = ac.createOscillator();
      o.type = 'sawtooth';
      o.frequency.setValueAtTime(70, t);
      o.frequency.exponentialRampToValueAtTime(420, t + 0.7);
      const f = ac.createBiquadFilter();
      f.type = 'lowpass';
      f.Q.value = 8;
      f.frequency.setValueAtTime(200, t);
      f.frequency.exponentialRampToValueAtTime(5000, t + 0.7);
      const g = ac.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.18, t + 0.6);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.75);
      o.connect(f).connect(g).connect(master);
      o.start(t);
      o.stop(t + 0.8);
      sweep({ f0: 300, f1: 7000, q: 1, dur: 0.7, peak: 0.12, attack: 0.6 });
      // impact
      tone({ f0: 110, f1: 28, dur: 1.4, peak: 0.9, delay: 0.72 });
      sweep({ type: 'lowpass', f0: 6000, f1: 150, q: 0.5, dur: 1.2, peak: 0.45, delay: 0.72 });
      tone({ type: 'triangle', f0: 660, f1: 660, dur: 1.2, peak: 0.07, delay: 0.74 });
      tone({ type: 'triangle', f0: 990, f1: 990, dur: 1.0, peak: 0.05, delay: 0.74 });
    },

    exitSound() {
      sweep({ f0: 4000, f1: 200, q: 0.8, dur: 0.6, peak: 0.15, attack: 0.02 });
      tone({ f0: 300, f1: 60, dur: 0.5, peak: 0.15 });
    },

    /** Every frame: speed in m/s, tension 0..1 while hanging on a web. */
    update(speed, tension = 0) {
      const t = now();
      const k = Math.min(1, Math.max(0, (speed - 4) / 55));
      windGain.gain.setTargetAtTime(Math.pow(k, 1.4) * 0.55, t, 0.08);
      windBp.frequency.setTargetAtTime(280 + speed * 22, t, 0.1);
      windLp.frequency.setTargetAtTime(1500 + speed * 60, t, 0.1);
      rumbleGain.gain.setTargetAtTime(Math.pow(k, 2) * 0.5, t, 0.1);
      humGain.gain.setTargetAtTime(tension * 0.035, t, 0.06);
      const f = 60 + tension * 40 + speed * 0.4;
      humA.frequency.setTargetAtTime(f, t, 0.1);
      humB.frequency.setTargetAtTime(f * 1.011, t, 0.1);
    },

    /** Slow-motion focus: muffle everything and add a heartbeat. */
    setFocus(on) {
      focusLp.frequency.setTargetAtTime(on ? 700 : 20000, now(), on ? 0.06 : 0.15);
      if (on && !heartbeat) {
        const beat = () => {
          tone({ f0: 60, f1: 40, dur: 0.12, peak: 0.5 });
          tone({ f0: 55, f1: 38, dur: 0.12, peak: 0.35, delay: 0.18 });
        };
        beat();
        heartbeat = setInterval(beat, 850);
      } else if (!on && heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
    },

    silence() {
      const t = now();
      windGain.gain.setTargetAtTime(0, t, 0.05);
      rumbleGain.gain.setTargetAtTime(0, t, 0.05);
      humGain.gain.setTargetAtTime(0, t, 0.05);
      this.setFocus(false);
    },

    close() {
      if (closed) return;
      closed = true;
      this.silence();
      // Let the exit sound finish first.
      setTimeout(() => ac.close().catch(() => {}), 900);
    },
  };
}

function silentAudio() {
  const noop = () => {};
  return new Proxy({}, { get: (_, k) => (k === 'ctx' ? null : noop) });
}
