// Web-mode physics presets and the settings behind the in-game menu.
//
// The menu exposes five physics sliders plus the reel option. Each slider
// drives several values in game.js's tuning table T, scaled from the original
// ("Arcade") tuning so that Arcade at 100% reproduces it exactly:
//
//   gravity   m/s². Also scales dive gravity and terminal speeds, and jump and
//             zip-launch strengths (by √, so jump heights stay the same).
//   power     0..1.5: pumping with WASD, the swing assist and the yank.
//   boost     0..1.5: speed gained and upward pop when letting go.
//             0 = no speed gained (half the pop), 1 = original.
//   drag      fraction of speed lost per second while swinging.
//   topSpeed  m/s hard cap. Also scales the web-zip speed.

/** Defaults for every web-mode physics setting (= the Arcade preset). */
export const PHYSICS_DEFAULTS = {
  'webswing.physics.preset': 'arcade', // 'arcade' | 'balanced' | 'realistic' | 'custom'
  'webswing.physics.gravity': 24,
  'webswing.physics.power': 1,
  'webswing.physics.boost': 1,
  'webswing.physics.drag': 0.012,
  'webswing.physics.topSpeed': 95,
  'webswing.reel': true, // hold Space on a web to reel in
  'webswing.reelSpeed': 20, // m/s at full pull
};

export const PHYSICS_KEYS = ['gravity', 'power', 'boost', 'drag', 'topSpeed'].map((k) => `webswing.physics.${k}`);

export const PHYSICS_PRESETS = {
  arcade: {
    label: 'Arcade',
    hint: 'The original tuning: big releases build speed swing after swing.',
    values: { gravity: 24, power: 1, boost: 1, drag: 0.012, topSpeed: 95 },
  },
  balanced: {
    label: 'Balanced',
    hint: 'Still lively, but speed builds slowly and fades if you swing badly.',
    values: { gravity: 20, power: 0.6, boost: 0.4, drag: 0.02, topSpeed: 70 },
  },
  realistic: {
    label: 'Realistic',
    hint: 'A swing mostly turns height into speed; letting go adds none.',
    values: { gravity: 15, power: 1 / 3, boost: 0, drag: 0.04, topSpeed: 45 },
  },
};

/** Values for game.js's tuning table T from the current settings. */
export function physicsFromSettings(settings) {
  const get = (k) => {
    const v = Number(settings.get(`webswing.physics.${k}`));
    return Number.isFinite(v) ? v : PHYSICS_DEFAULTS[`webswing.physics.${k}`];
  };
  const g = Math.max(5, get('gravity'));
  const power = Math.max(0, get('power'));
  const boost = Math.max(0, get('boost'));
  const top = Math.max(15, get('topSpeed'));
  const gs = g / 24; // relative to the original gravity
  const js = Math.sqrt(gs); // keeps jump heights (v² / 2g) unchanged
  return {
    gravity: g,
    diveGravity: 42 * gs,
    terminal: 80 * gs,
    diveTerminal: 105 * gs,
    jump: 9.5 * js,
    superJump: 28 * js,
    zipLaunchUp: 14 * js,
    pump: 15 * power,
    maxPump: 25 + 25 * power,
    swingAssist: 6 * power,
    yankRate: 10 + 10 * power,
    swingDrag: Math.max(0, get('drag')),
    releaseBoost: boost,
    releasePopScale: 0.5 + 0.5 * Math.min(boost, 1),
    maxSpeed: top,
    zipSpeed: Math.max(25, (55 * top) / 95),
    reelOn: settings.get('webswing.reel') !== false,
    reelSpeed: Math.max(1, Number(settings.get('webswing.reelSpeed')) || PHYSICS_DEFAULTS['webswing.reelSpeed']),
  };
}
