// HUD for web-slinging mode: reticle, hand status, speed and height, swing
// chain and "perfect release" pop-ups, the activation title card, speed lines,
// vignette, slow-motion tint, and the pause menu (with its settings).

import { PHYSICS_KEYS, PHYSICS_PRESETS } from './tuning.js';

// How each menu value is shown.
const FORMAT = {
  x: (v) => `×${(+v).toFixed(2)}`,
  deg: (v) => `${v}°`,
  pct: (v) => `${Math.round(v * 100)}%`,
  ms2: (v) => `${(+v).toFixed(1)} m/s²`,
  kmh: (v) => `${Math.round(v * 3.6)} km/h`,
  pctps: (v) => `${(v * 100).toFixed(1)}%/s`,
};

const CSS = `
body.ws-on #app-ui, body.ws-on .cesium-viewer-toolbar, body.ws-on .cesium-viewer-fullscreenContainer,
body.ws-on .nav-overlay, body.ws-on .legend, body.ws-on .info-panel { display: none !important; }
.ws-viewmodel { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; z-index: 2; }
#ws-hud { position: fixed; inset: 0; pointer-events: none; z-index: 2000; font-family: 'Space Grotesk', 'Segoe UI', system-ui, sans-serif;
  color: #f4f3ff; user-select: none; --ws-accent: #0fe580; --ws-primary: #635bff; }
#ws-hud .ws-fx { position: absolute; inset: 0; }
#ws-hud .ws-vignette { background: radial-gradient(ellipse at center, transparent 55%, rgba(8, 6, 20, 0.55) 100%); opacity: 0.6; transition: opacity .2s; }
#ws-hud .ws-speed { inset: -12%; opacity: 0;
  background: repeating-conic-gradient(from 0deg at 50% 50%, rgba(255,255,255,0) 0deg 4.2deg, rgba(235,232,255,.28) 4.2deg 4.6deg, rgba(255,255,255,0) 4.6deg 9deg);
  -webkit-mask-image: radial-gradient(circle at 50% 50%, transparent 30%, #000 80%); mask-image: radial-gradient(circle at 50% 50%, transparent 30%, #000 80%); }
#ws-hud .ws-focus { opacity: 0; background: radial-gradient(ellipse at center, rgba(99,91,255,0) 35%, rgba(40,20,120,.45) 100%);
  backdrop-filter: saturate(0.35) contrast(1.08); -webkit-backdrop-filter: saturate(0.35) contrast(1.08); transition: opacity .25s; }
#ws-hud .ws-flash { background: #fff; opacity: 0; }

#ws-hud .ws-reticle { position: absolute; left: 50%; top: 50%; width: 76px; height: 76px; transform: translate(-50%, -50%); }
#ws-hud .ws-reticle svg { width: 100%; height: 100%; overflow: visible; }
#ws-hud .ws-reticle .tick { stroke: rgba(255,255,255,.55); stroke-width: 2.4; stroke-linecap: round; transition: transform .12s ease-out, stroke .12s; transform-origin: 38px 38px; }
#ws-hud .ws-reticle .dot { fill: #fff; }
#ws-hud .ws-reticle .ring { fill: none; stroke: var(--ws-accent); stroke-width: 1.6; stroke-dasharray: 6 5; opacity: 0; transform-origin: 38px 38px; transition: opacity .12s; }
#ws-hud .ws-reticle.valid .tick { stroke: var(--ws-accent); transform: scale(.72); }
#ws-hud .ws-reticle.valid .ring { opacity: .9; animation: ws-spin 2.2s linear infinite; }
#ws-hud .ws-reticle.invalid .tick { stroke: rgba(255,90,95,.75); transform: scale(1.12); }
#ws-hud .ws-reticle .charge { fill: none; stroke: #fff; stroke-width: 3; stroke-linecap: round; transform: rotate(-90deg); transform-origin: 38px 38px; opacity: .9; }
#ws-hud .ws-reticle.denied { animation: ws-shake .25s; }
#ws-hud .ws-dist { position: absolute; left: 50%; top: calc(50% + 44px); transform: translateX(-50%); font-size: 12px; letter-spacing: 1.5px;
  font-variant-numeric: tabular-nums; text-shadow: 0 1px 3px #000; opacity: .85; white-space: nowrap; }
#ws-hud .ws-hands { position: absolute; left: 50%; top: 50%; width: 150px; transform: translate(-50%, -50%); display: flex; justify-content: space-between; }
#ws-hud .ws-pip { width: 7px; height: 22px; border-radius: 4px; background: rgba(255,255,255,.18); box-shadow: 0 0 0 1px rgba(0,0,0,.35); transition: background .1s, box-shadow .1s; }
#ws-hud .ws-pip.on { background: var(--ws-accent); box-shadow: 0 0 12px var(--ws-accent); }
#ws-hud .ws-pip.fly { background: #c8c2ff; box-shadow: 0 0 10px #8f84ff; }

#ws-hud .ws-meter { position: absolute; left: 50%; bottom: 26px; transform: translateX(-50%); text-align: center; text-shadow: 0 2px 6px rgba(0,0,0,.7); }
#ws-hud .ws-meter .v { font-size: 44px; font-weight: 700; line-height: 1; font-variant-numeric: tabular-nums; letter-spacing: -1px; }
#ws-hud .ws-meter .u { font-size: 12px; letter-spacing: 3px; opacity: .75; margin-left: 4px; }
#ws-hud .ws-meter .alt { font-size: 12px; letter-spacing: 2px; opacity: .75; margin-top: 4px; font-variant-numeric: tabular-nums; }
#ws-hud .ws-meter .bar { width: 220px; height: 4px; margin: 8px auto 0; border-radius: 2px; background: rgba(255,255,255,.15); overflow: hidden; }
#ws-hud .ws-meter .bar i { display: block; height: 100%; width: 0; background: linear-gradient(90deg, var(--ws-primary), var(--ws-accent)); box-shadow: 0 0 10px var(--ws-accent); }

#ws-hud .ws-chain { position: absolute; right: 7%; top: 42%; text-align: right; text-shadow: 0 2px 8px rgba(0,0,0,.6); opacity: 0; transition: opacity .3s; }
#ws-hud .ws-chain .n { font-size: 54px; font-weight: 800; font-style: italic; line-height: 1; background: linear-gradient(180deg, #fff, #b9b2ff);
  -webkit-background-clip: text; background-clip: text; color: transparent; filter: drop-shadow(0 0 10px rgba(99,91,255,.7)); }
#ws-hud .ws-chain .l { font-size: 12px; letter-spacing: 4px; opacity: .85; }
#ws-hud .ws-chain.bump .n { animation: ws-bump .35s ease-out; }
#ws-hud .ws-pop { position: absolute; left: 50%; top: 34%; transform: translateX(-50%); font-size: 34px; font-weight: 800; font-style: italic; letter-spacing: 3px;
  color: #fff; text-shadow: 0 0 18px var(--ws-accent), 0 2px 4px #000; animation: ws-pop 1s ease-out forwards; white-space: nowrap; }
#ws-hud .ws-pop.small { font-size: 20px; text-shadow: 0 0 12px var(--ws-primary), 0 2px 4px #000; }

#ws-hud .ws-title { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; opacity: 0; }
#ws-hud .ws-title.show { animation: ws-title 3.2s ease-out forwards; }
#ws-hud .ws-title .code { font-size: 15px; letter-spacing: 10px; color: var(--ws-accent); text-shadow: 0 0 12px var(--ws-accent); margin-bottom: 14px; }
#ws-hud .ws-title .big { font-size: clamp(48px, 9vw, 128px); font-weight: 800; font-style: italic; letter-spacing: .04em; line-height: .9;
  background: linear-gradient(180deg, #ffffff 0%, #d9d5ff 55%, #7d73ff 100%); -webkit-background-clip: text; background-clip: text; color: transparent;
  filter: drop-shadow(0 0 24px rgba(99,91,255,.8)) drop-shadow(0 6px 0 rgba(0,0,0,.5)); }
#ws-hud .ws-title .sub { margin-top: 16px; font-size: 14px; letter-spacing: 6px; opacity: .9; text-shadow: 0 2px 6px #000; }
#ws-hud .ws-title svg { position: absolute; width: min(90vmin, 900px); height: min(90vmin, 900px); opacity: .55; }
#ws-hud .ws-title svg path, #ws-hud .ws-title svg line { stroke: #fff; fill: none; stroke-width: 1.2; stroke-dasharray: 1200; stroke-dashoffset: 1200; animation: ws-draw 1.1s ease-out .15s forwards; }

#ws-hud .ws-msg { position: absolute; left: 50%; top: 62%; transform: translateX(-50%); font-size: 14px; letter-spacing: 2px; padding: 8px 16px;
  background: rgba(20,18,30,.65); border-radius: 6px; opacity: 0; transition: opacity .3s; white-space: nowrap; }
#ws-hud .ws-msg.show { opacity: 1; }

#ws-hud .ws-help { position: absolute; left: 18px; bottom: 52px; padding: 12px 14px; border-radius: 8px; background: rgba(20,18,30,.62);
  font-family: 'Inter', 'Segoe UI', system-ui, sans-serif; font-size: 12px; line-height: 1.75; transition: opacity .5s; max-width: 330px; }
#ws-hud .ws-help b { color: var(--ws-accent); font-weight: 600; }
#ws-hud .ws-help kbd { display: inline-block; min-width: 16px; padding: 0 5px; margin-right: 2px; border-radius: 3px; background: rgba(255,255,255,.14);
  border-bottom: 2px solid rgba(255,255,255,.12); font: 600 11px/17px 'Inter', system-ui, sans-serif; text-align: center; }
#ws-hud .ws-help.hidden { opacity: 0; }

#ws-hud .ws-pause { position: absolute; inset: 0; display: none; align-items: center; justify-content: center; background: rgba(10,8,22,.55);
  backdrop-filter: blur(3px); -webkit-backdrop-filter: blur(3px); pointer-events: auto; }
#ws-hud .ws-pause.show { display: flex; }
#ws-hud .ws-card { width: min(460px, 92vw); max-height: 90vh; overflow-y: auto; padding: 24px 26px; border-radius: 12px; background: rgba(37,35,45,.96); box-shadow: 0 20px 60px rgba(0,0,0,.5);
  font-family: 'Inter', 'Segoe UI', system-ui, sans-serif; font-size: 13px; }
#ws-hud .ws-card h2 { margin: 0 0 4px; font: italic 800 30px/1 'Space Grotesk', system-ui, sans-serif; letter-spacing: 1px; }
#ws-hud .ws-card .hint { color: #a9a6bd; margin-bottom: 16px; }
#ws-hud .ws-card label { display: flex; align-items: center; gap: 10px; margin: 10px 0; }
#ws-hud .ws-card label span { flex: 0 0 130px; }
#ws-hud .ws-card h3 { margin: 18px 0 6px; font: 700 11px/1 'Inter', system-ui, sans-serif; letter-spacing: 1.5px; color: #a9a6bd; text-transform: uppercase; }
#ws-hud .ws-card .presets { display: flex; gap: 8px; margin: 8px 0 4px; }
#ws-hud .ws-card .presets button { padding: 8px 0; font-size: 13px; }
#ws-hud .ws-card .presets button.on { background: var(--ws-primary); }
#ws-hud .ws-card .preset-hint { color: #a9a6bd; font-size: 12px; min-height: 16px; }
#ws-hud .ws-card label output { flex: 0 0 64px; text-align: right; color: var(--ws-accent); font-variant-numeric: tabular-nums; }
#ws-hud .ws-card input[type=range] { flex: 1; accent-color: var(--ws-primary); }
#ws-hud .ws-card .btns { display: flex; gap: 10px; margin-top: 18px; }
#ws-hud .ws-card button { flex: 1; padding: 11px 0; border: 0; border-radius: 8px; font: 600 14px 'Inter', system-ui, sans-serif; cursor: pointer; color: #fff; background: #3a3648; }
#ws-hud .ws-card button.go { background: var(--ws-primary); }
#ws-hud .ws-card button:hover { filter: brightness(1.15); }

@keyframes ws-spin { to { transform: rotate(360deg); } }
@keyframes ws-shake { 0%,100% { transform: translate(-50%,-50%); } 25% { transform: translate(calc(-50% - 5px),-50%); } 75% { transform: translate(calc(-50% + 5px),-50%); } }
@keyframes ws-bump { 0% { transform: scale(1.5); } 100% { transform: scale(1); } }
@keyframes ws-pop { 0% { opacity: 0; transform: translate(-50%, 12px) scale(.7); } 15% { opacity: 1; transform: translate(-50%, 0) scale(1.08); }
  70% { opacity: 1; transform: translate(-50%, -8px) scale(1); } 100% { opacity: 0; transform: translate(-50%, -24px) scale(1); } }
@keyframes ws-title { 0% { opacity: 0; transform: scale(1.25); filter: blur(8px); } 10% { opacity: 1; transform: scale(1); filter: blur(0); }
  78% { opacity: 1; transform: scale(1.02); } 100% { opacity: 0; transform: scale(1.08); } }
@keyframes ws-draw { to { stroke-dashoffset: 0; } }
`;

function el(tag, cls, html) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html !== undefined) e.innerHTML = html;
  return e;
}

// Radial web for the title card.
function titleWebSvg() {
  const spokes = 14;
  let s = '';
  for (let i = 0; i < spokes; i++) {
    const a = (i / spokes) * Math.PI * 2;
    s += `<line x1="500" y1="500" x2="${500 + Math.cos(a) * 520}" y2="${500 + Math.sin(a) * 520}"/>`;
  }
  for (const r of [90, 170, 260, 360, 470]) {
    let d = '';
    for (let i = 0; i <= spokes; i++) {
      const a = (i / spokes) * Math.PI * 2;
      const x = 500 + Math.cos(a) * r;
      const y = 500 + Math.sin(a) * r;
      if (i === 0) d += `M${x},${y}`;
      else {
        const am = ((i - 0.5) / spokes) * Math.PI * 2;
        d += ` Q${500 + Math.cos(am) * r * 0.84},${500 + Math.sin(am) * r * 0.84} ${x},${y}`;
      }
    }
    s += `<path d="${d}"/>`;
  }
  return `<svg viewBox="0 0 1000 1000">${s}</svg>`;
}

export function createHud({ settings, onResume, onExit }) {
  let style = document.getElementById('ws-style');
  if (!style) {
    style = el('style');
    style.id = 'ws-style';
    style.textContent = CSS;
    document.head.append(style);
  }
  const root = el('div');
  root.id = 'ws-hud';
  const vignette = el('div', 'ws-fx ws-vignette');
  const speedFx = el('div', 'ws-fx ws-speed');
  const focusFx = el('div', 'ws-fx ws-focus');
  const flash = el('div', 'ws-fx ws-flash');
  const reticle = el(
    'div',
    'ws-reticle',
    `<svg viewBox="0 0 76 76">
      <circle class="ring" cx="38" cy="38" r="20"/>
      <circle class="charge" cx="38" cy="38" r="27" stroke-dasharray="0 170"/>
      <line class="tick" x1="38" y1="13" x2="38" y2="24"/><line class="tick" x1="38" y1="52" x2="38" y2="63"/>
      <line class="tick" x1="13" y1="38" x2="24" y2="38"/><line class="tick" x1="52" y1="38" x2="63" y2="38"/>
      <circle class="dot" cx="38" cy="38" r="2"/>
    </svg>`,
  );
  const chargeArc = reticle.querySelector('.charge');
  const dist = el('div', 'ws-dist');
  const hands = el('div', 'ws-hands', '<div class="ws-pip"></div><div class="ws-pip"></div>');
  const pips = hands.querySelectorAll('.ws-pip');
  const meter = el('div', 'ws-meter', '<div><span class="v">0</span><span class="u">KM/H</span></div><div class="bar"><i></i></div><div class="alt"></div>');
  const speedV = meter.querySelector('.v');
  const speedBar = meter.querySelector('.bar i');
  const alt = meter.querySelector('.alt');
  const chain = el('div', 'ws-chain', '<div class="n">×0</div><div class="l">SWING CHAIN</div>');
  const chainN = chain.querySelector('.n');
  const title = el(
    'div',
    'ws-title',
    `${titleWebSvg()}<div class="code">↑ ↑ ↓ ↓ ← → ← → B A</div><div class="big">WEB MODE</div><div class="sub">LIVERPOOL IS YOUR PLAYGROUND</div>`,
  );
  const msg = el('div', 'ws-msg');
  const help = el(
    'div',
    'ws-help',
    `<b>WEB-SLINGING</b><br>
    <kbd>LMB</kbd>/<kbd>RMB</kbd> hold: web from left / right hand, release to fling<br>
    The web sticks exactly where the reticle is (green = in range)<br>
    <kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd> run · pump the swing · steer in the air<br>
    <kbd>Space</kbd> jump (hold to charge) · hold on a web to reel in<br>
    <kbd>Shift</kbd> sprint · let out web &nbsp; <kbd>E</kbd> web-zip to the reticle<br>
    <kbd>C</kbd> dive &nbsp; <kbd>Q</kbd> hold: slow-motion focus &nbsp; <kbd>R</kbd> respawn<br>
    <kbd>H</kbd> hide help &nbsp; <kbd>Esc</kbd> menu &amp; settings &nbsp; Konami code again to exit`,
  );
  const pause = el('div', 'ws-pause');
  const presetButtons = Object.entries(PHYSICS_PRESETS)
    .map(([id, p]) => `<button data-preset="${id}">${p.label}</button>`)
    .join('');
  const card = el(
    'div',
    'ws-card',
    `<h2>PAUSED</h2><div class="hint">Click Resume (or anywhere on the city) to keep swinging.</div>
     <h3>Controls</h3>
     <label><span>Mouse sensitivity</span><input type="range" min="0.2" max="3" step="0.05" data-k="webswing.sensitivity" data-f="x"><output></output></label>
     <label><span>Field of view</span><input type="range" min="65" max="110" step="1" data-k="webswing.fov" data-f="deg"><output></output></label>
     <label><span>Volume</span><input type="range" min="0" max="1" step="0.05" data-k="webswing.volume" data-f="pct"><output></output></label>
     <label><span>Invert mouse Y</span><input type="checkbox" data-k="webswing.invertY"></label>
     <h3>Swing physics</h3>
     <div class="presets">${presetButtons}</div>
     <div class="preset-hint"></div>
     <label title="Pulls you down; stronger gravity means faster swings. Jump heights stay the same."><span>Gravity</span><input type="range" min="8" max="30" step="0.5" data-k="webswing.physics.gravity" data-f="ms2"><output></output></label>
     <label title="How hard W/A/S/D pump the swing, the swing assist and the yank when a web catches"><span>Swing power</span><input type="range" min="0" max="1.5" step="0.05" data-k="webswing.physics.power" data-f="pct"><output></output></label>
     <label title="Speed and lift gained when you let go of a web (0% = no speed gained)"><span>Release boost</span><input type="range" min="0" max="1.5" step="0.05" data-k="webswing.physics.boost" data-f="pct"><output></output></label>
     <label title="Speed lost every second while swinging"><span>Momentum loss</span><input type="range" min="0" max="0.08" step="0.002" data-k="webswing.physics.drag" data-f="pctps"><output></output></label>
     <label title="Hard speed limit (also sets the web-zip speed)"><span>Top speed</span><input type="range" min="20" max="100" step="1" data-k="webswing.physics.topSpeed" data-f="kmh"><output></output></label>
     <h3>Web</h3>
     <label title="Hold Space while hanging from a web to pull yourself up it. The pull starts gently and builds up."><span>Hold Space to reel in</span><input type="checkbox" data-k="webswing.reel"></label>
     <label title="How fast reeling pulls you in at full pull"><span>Reel speed</span><input type="range" min="5" max="40" step="1" data-k="webswing.reelSpeed" data-f="kmh"><output></output></label>
     <div class="btns"><button class="go" data-a="resume">Resume</button><button data-a="exit">Exit web mode</button></div>`,
  );
  pause.append(card);
  const presetHint = card.querySelector('.preset-hint');
  const syncs = [];
  function syncPresets() {
    const id = settings.get('webswing.physics.preset');
    for (const b of card.querySelectorAll('[data-preset]')) b.classList.toggle('on', b.dataset.preset === id);
    presetHint.textContent = PHYSICS_PRESETS[id]?.hint || 'Custom: your own mix of the sliders below.';
  }
  function syncAll() {
    for (const f of syncs) f();
    syncPresets();
  }
  for (const input of card.querySelectorAll('input')) {
    const k = input.dataset.k;
    const out = input.parentElement.querySelector('output');
    const fmt = FORMAT[input.dataset.f] || String;
    const sync = () => {
      const v = settings.get(k);
      if (input.type === 'checkbox') input.checked = !!v;
      else {
        input.value = v;
        if (out) out.textContent = fmt(v);
      }
    };
    syncs.push(sync);
    input.addEventListener(input.type === 'checkbox' ? 'change' : 'input', () => {
      settings.set(k, input.type === 'checkbox' ? input.checked : +input.value);
      if (PHYSICS_KEYS.includes(k)) settings.set('webswing.physics.preset', 'custom');
      sync();
      syncPresets();
    });
  }
  for (const b of card.querySelectorAll('[data-preset]')) {
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      const p = PHYSICS_PRESETS[b.dataset.preset];
      for (const [k, v] of Object.entries(p.values)) settings.set(`webswing.physics.${k}`, v);
      settings.set('webswing.physics.preset', b.dataset.preset);
      syncAll();
    });
  }
  syncAll();
  card.querySelector('[data-a=resume]').addEventListener('click', (e) => {
    e.stopPropagation();
    onResume();
  });
  card.querySelector('[data-a=exit]').addEventListener('click', (e) => {
    e.stopPropagation();
    onExit();
  });
  pause.addEventListener('click', (e) => {
    if (e.target === pause) onResume();
  });

  root.append(vignette, speedFx, focusFx, flash, title, reticle, hands, dist, meter, chain, msg, help, pause);
  document.body.append(root);
  document.body.classList.add('ws-on');

  let flashA = 0;
  let msgTimer = null;
  let helpTimer = setTimeout(() => help.classList.add('hidden'), 14000);
  let lastChain = 0;
  let lastReticle = '';

  return {
    title() {
      title.classList.remove('show');
      void title.offsetWidth; // restart the animation
      title.classList.add('show');
    },
    flash(a = 0.6) {
      flashA = Math.max(flashA, a);
    },
    message(text, ms = 2500) {
      msg.textContent = text;
      msg.classList.toggle('show', !!text);
      clearTimeout(msgTimer);
      if (text && ms) msgTimer = setTimeout(() => msg.classList.remove('show'), ms);
    },
    pop(text, small = false) {
      const p = el('div', `ws-pop${small ? ' small' : ''}`);
      p.textContent = text;
      root.append(p);
      setTimeout(() => p.remove(), 1100);
    },
    denied() {
      reticle.classList.remove('denied');
      void reticle.offsetWidth;
      reticle.classList.add('denied');
    },
    toggleHelp() {
      clearTimeout(helpTimer);
      help.classList.toggle('hidden');
    },
    setPaused(p) {
      if (p) syncAll();
      pause.classList.toggle('show', p);
    },
    /**
     * Per-frame update.
     * s: { aim: 'valid'|'invalid'|'none', aimDist, range, hands: ['off'|'fly'|'on', x2], speed (m/s),
     *      height (m above ground or null), chain, charge 0..1, focus 0..1, dt }
     */
    update(s) {
      const r = s.aim === 'valid' ? 'ws-reticle valid' : s.aim === 'invalid' ? 'ws-reticle invalid' : 'ws-reticle';
      if (r !== lastReticle && !reticle.classList.contains('denied')) reticle.className = r;
      else if (reticle.classList.contains('denied') && r !== lastReticle) {
        reticle.className = `${r} denied`;
      }
      lastReticle = r;
      dist.textContent =
        s.aim === 'valid' ? `${Math.round(s.aimDist)} M` : s.aim === 'invalid' ? (s.aimDist ? `${Math.round(s.aimDist)} M · OUT OF RANGE` : 'NOTHING TO WEB') : '';
      for (let i = 0; i < 2; i++) pips[i].className = `ws-pip${s.hands[i] === 'on' ? ' on' : s.hands[i] === 'fly' ? ' fly' : ''}`;
      const kmh = s.speed * 3.6;
      speedV.textContent = Math.round(kmh);
      speedBar.style.width = `${Math.min(100, (kmh / 300) * 100).toFixed(1)}%`;
      alt.textContent = s.height === null ? '' : `${Math.max(0, Math.round(s.height))} M UP`;
      const fast = Math.min(1, Math.max(0, (s.speed - 18) / 40));
      speedFx.style.opacity = fast.toFixed(3);
      if (fast > 0) speedFx.style.transform = `rotate(${(Math.random() * 9).toFixed(2)}deg) scale(${(1 + Math.random() * 0.04).toFixed(3)})`;
      vignette.style.opacity = (0.45 + fast * 0.55).toFixed(3);
      focusFx.style.opacity = s.focus.toFixed(3);
      chargeArc.setAttribute('stroke-dasharray', `${(s.charge * 170).toFixed(1)} 170`);
      if (s.chain !== lastChain) {
        chain.style.opacity = s.chain >= 2 ? '1' : '0';
        if (s.chain >= 2) {
          chainN.textContent = `×${s.chain}`;
          chain.classList.remove('bump');
          void chain.offsetWidth;
          chain.classList.add('bump');
        }
        lastChain = s.chain;
      }
      flashA *= Math.exp(-s.dt * 9);
      flash.style.opacity = flashA.toFixed(3);
    },
    destroy() {
      clearTimeout(helpTimer);
      clearTimeout(msgTimer);
      root.remove();
      document.body.classList.remove('ws-on');
    },
  };
}
