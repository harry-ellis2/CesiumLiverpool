// Tiny publish/subscribe bus so features can react to each other without
// importing each other.
//
// Events used by the core (features may add their own, namespaced "feature:name"):
//   'tileset:added'    (tileset, def)   a Liverpool 3D tileset finished loading
//   'tileset:removed'  (tileset, def)
//   'pick'             (pickedObject, screenPosition, { shift, ctrl })  left click on the scene
//   'info:show'        ({ title, html })  ask the info panel to show something

const handlers = new Map();

export const events = {
  on(name, fn) {
    if (!handlers.has(name)) handlers.set(name, new Set());
    handlers.get(name).add(fn);
    return () => handlers.get(name).delete(fn);
  },
  emit(name, ...args) {
    const set = handlers.get(name);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(...args);
      } catch (err) {
        console.error(`Handler for "${name}" failed:`, err);
      }
    }
  },
};
