// Which shortcut a key press means, and when shortcuts must keep quiet.

import { keyName, isTyping } from '../../core/commands.js';

const FLY = /^(?:Shift\+)?[WASDQE]$/; // the fly camera (Shift = faster)

/**
 * The shortcut name ("Shift+S", "/") to look up for a keydown event, or null.
 * state: { blocked, sketching, tool, flying }
 *   blocked    another mode owns the keyboard (web-slinging, driving...)
 *   sketching  points are being clicked on the map
 *   tool       some tool has the mouse (measuring, placing...): only / and ? work
 *   flying     the WASD camera is on: its keys, with or without Shift, are taken
 */
export function shortcutFor(e, { blocked, sketching, tool, flying } = {}) {
  if (blocked || sketching || e.defaultPrevented || e.repeat || e.isComposing || isTyping(e)) return null;
  const key = keyName(e);
  if (!key) return null;
  if (tool && key !== '/' && key !== '?') return null;
  if (flying && FLY.test(key)) return null;
  return key;
}

/** Ctrl+K, or Cmd+K on a Mac. */
export const isPaletteKey = (e) => (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.code === 'KeyK' || e.key?.toLowerCase() === 'k');
