// Command registry: anything a user can "do" that isn't a setting. The command
// palette (Ctrl+K, js/features/palette.js) lists these together with every
// section and switch in the side panel, and keyboard shortcuts run them.
//
//   ctx.commands.add({
//     id: 'routing.start',
//     title: 'Plan a route',
//     icon: '🧭',
//     hint: 'Walking, cycling or driving directions',   // optional second line
//     keywords: 'directions navigate',                  // optional extra search words
//     keys: 'Shift+R',                                  // optional default shortcut
//     when: () => true,                                 // optional: hidden while false
//     run: () => start(),
//   });
//
// Shortcuts are single-letter or Shift+letter combinations that work while no
// text box has focus. Ctrl and Alt combinations belong to the browser. Letters
// W A S D Q E (fly camera) and Escape are taken.

import { events } from './events.js';

const list = new Map();

export const commands = {
  add(cmd) {
    if (!cmd?.id || typeof cmd.run !== 'function') throw new Error('a command needs an id and run()');
    const clash = cmd.keys && [...list.values()].find((c) => c.id !== cmd.id && c.keys === cmd.keys);
    if (clash) console.warn(`[commands] ${cmd.id}: shortcut ${cmd.keys} is already used by ${clash.id}`);
    list.set(cmd.id, clash ? { ...cmd, keys: undefined } : cmd);
    events.emit('commands:changed');
    return () => commands.remove(cmd.id);
  },
  remove(id) {
    if (list.delete(id)) events.emit('commands:changed');
  },
  get: (id) => list.get(id),
  /** Every command that applies right now. */
  all: () => [...list.values()].filter((c) => !c.when || c.when()),
  run(id) {
    const c = list.get(id);
    if (!c || (c.when && !c.when())) return false;
    try {
      Promise.resolve(c.run()).catch((err) => console.error(`Command "${id}" failed:`, err));
    } catch (err) {
      console.error(`Command "${id}" failed:`, err);
    }
    return true;
  },
};

/** True while the user is typing in a text box, so shortcuts must not fire. */
export function isTyping(e) {
  const t = e?.target ?? document.activeElement;
  return !!t && (t.isContentEditable || (t.tagName === 'INPUT' && !/^(checkbox|radio|range|button|color|file)$/i.test(t.type)) || /^(TEXTAREA|SELECT)$/.test(t.tagName));
}

/** 'Shift+R' style name of a key event, or null if it can't be a shortcut. */
export function keyName(e) {
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  const m = /^(?:Key([A-Z])|Digit(\d))$/.exec(e.code);
  const k = m ? m[1] || m[2] : e.key.length === 1 ? e.key : /^F\d+$/.test(e.key) ? e.key : null;
  if (!k) return null;
  return m && e.shiftKey ? `Shift+${k}` : k;
}
