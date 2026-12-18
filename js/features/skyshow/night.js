// The Sky show's "Night time" button: borrows the clock from Time and
// lighting (its settings; lighting.js does the rest), and gives it back when
// pressed again. Like tours/light.js, what the user had is also kept in
// localStorage, so closing the tab at night doesn't leave the city stuck in
// the dark next time. If the user changes the time themselves in between,
// their choice stands and there is nothing to give back.

const KEYS = ['lighting.mode', 'lighting.hour', 'lighting.timelapse'];
const STORE = 'cesiumLiverpool.skyshow.night';
/** Tried in turn until the sky is dark enough (summer nights come late). */
export const NIGHT_HOURS = [22, 23, 23.75];
/** Sun this far below the horizon counts as dark enough (physics.js darkness() is 0.8 here). */
const DARK_ENOUGH = -10;

export function createNight(ctx, onChange = () => {}) {
  const { settings, env, events } = ctx;
  let saved = null;
  let busy = false; // our own changes, not the user's
  const known = (k) => settings.keys().includes(k);
  const set = (k, v) => v !== undefined && known(k) && settings.get(k) !== v && settings.set(k, v);

  function withOurs(fn) {
    busy = true;
    try {
      fn();
    } finally {
      busy = false;
    }
  }

  function putBack(v) {
    withOurs(() => {
      // changing the hour while the clock is live switches it to custom, so the mode goes last
      set('lighting.timelapse', false);
      set('lighting.mode', 'custom');
      set('lighting.hour', v['lighting.hour']);
      set('lighting.mode', v['lighting.mode']);
      set('lighting.timelapse', v['lighting.timelapse']);
    });
  }

  function forget() {
    saved = null;
    try {
      localStorage.removeItem(STORE);
    } catch {
      /* nothing stored */
    }
  }

  const api = {
    get active() {
      return !!saved;
    },
    /** The clock to go back to, as text ('live' or '13:00'). */
    get previous() {
      if (!saved) return '';
      if (saved['lighting.mode'] === 'live') return 'the live time';
      const h = saved['lighting.hour'];
      return `${String(Math.floor(h)).padStart(2, '0')}:${String(Math.round((h % 1) * 60)).padStart(2, '0')}`;
    },
    /** Whether Time and lighting is there to be set. */
    get available() {
      return known('lighting.hour') && known('lighting.mode');
    },
    on() {
      if (saved || !api.available) return;
      saved = Object.fromEntries(KEYS.filter(known).map((k) => [k, settings.get(k)]));
      try {
        localStorage.setItem(STORE, JSON.stringify(saved));
      } catch {
        /* private browsing: only the safety net is lost */
      }
      withOurs(() => {
        set('lighting.timelapse', false);
        set('lighting.mode', 'custom');
        for (const h of NIGHT_HOURS) {
          set('lighting.hour', h);
          if (!(env.sunElevationDeg > DARK_ENOUGH)) break;
        }
      });
      onChange();
    },
    off() {
      if (!saved) return;
      const v = saved;
      forget();
      putBack(v);
      onChange();
    },
    toggle() {
      if (saved) api.off();
      else api.on();
    },
  };

  // the user setting the time themselves: keep their choice
  for (const k of KEYS) {
    settings.onChange(k, () => {
      if (busy || !saved) return;
      forget();
      onChange();
    });
  }

  // at start-up, undo a night left behind by a closed tab
  events.on('app:ready', () => {
    let v = null;
    try {
      v = JSON.parse(localStorage.getItem(STORE) || 'null');
      localStorage.removeItem(STORE);
    } catch {
      /* nothing usable stored */
    }
    if (v && typeof v === 'object' && !saved) putBack(v);
  });

  return api;
}
