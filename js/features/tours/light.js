// Borrow the time of day and the weather for a tour or a camera path, and give
// them back afterwards. What the user had is also kept in localStorage, so
// closing the tab in the middle of a tour doesn't leave them stuck in it.

const KEYS = ['lighting.mode', 'lighting.hour', 'lighting.day', 'lighting.timelapse', 'weather.mode'];
const STORE = 'cesiumLiverpool.tours.light';

export function createLight(ctx) {
  const { settings } = ctx;
  let saved = null;
  // Looked up when needed: the lighting feature may start after this one, or be missing.
  const known = (k) => settings.keys().includes(k);
  const set = (k, v) => v !== undefined && known(k) && settings.get(k) !== v && settings.set(k, v);

  function putBack(v) {
    // Changing the hour or the day while the clock is live switches it to
    // custom, so the mode goes last.
    set('lighting.timelapse', false);
    set('lighting.mode', 'custom');
    set('lighting.hour', v['lighting.hour']);
    set('lighting.day', v['lighting.day']);
    set('lighting.mode', v['lighting.mode']);
    set('lighting.timelapse', v['lighting.timelapse']);
    set('weather.mode', v['weather.mode']);
  }

  return {
    get borrowed() {
      return !!saved;
    },
    /** hour and day are numbers, weather a mode of the weather feature; leave out what shouldn't change. */
    use({ hour, day, weather }) {
      if (!saved) {
        saved = Object.fromEntries(KEYS.filter(known).map((k) => [k, settings.get(k)]));
        try {
          localStorage.setItem(STORE, JSON.stringify(saved));
        } catch {
          /* private browsing: only the safety net is lost */
        }
      }
      if (hour !== undefined || day !== undefined) {
        set('lighting.timelapse', false);
        set('lighting.mode', 'custom');
        set('lighting.day', day);
        set('lighting.hour', hour);
      }
      set('weather.mode', weather);
    },
    giveBack() {
      if (!saved) return;
      const v = saved;
      saved = null;
      putBack(v);
      localStorage.removeItem(STORE);
    },
    /** At start-up: undo what an interrupted tour left behind. */
    recover() {
      let v = null;
      try {
        v = JSON.parse(localStorage.getItem(STORE) || 'null');
        localStorage.removeItem(STORE);
      } catch {
        /* nothing usable stored */
      }
      if (v && typeof v === 'object') putBack(v);
    },
  };
}
