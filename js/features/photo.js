// Photo mode: high-resolution stills with framing guides, a choice of lens,
// depth of field, a "miniature" look and simple colour controls.
//
// This file only declares the settings, the panel section and the command.
// Everything else (./photo/) is loaded when photo mode is opened and taken away
// when it's closed: no listeners, no post-processing stage and no downloads
// until then.
//
// For tests and the console: await app.photo.open(), app.photo.mode.capture({ download: false }),
// app.photo.close().

import { LOOKS } from './photo/looks.js';

export default {
  id: 'photo',
  title: 'Photo mode',

  async init(ctx) {
    const { settings, ui, commands } = ctx;
    settings.define('photo.aspect', 'screen');
    settings.define('photo.thirds', true);
    settings.define('photo.size', '2x');
    settings.define('photo.width', 3840);
    settings.define('photo.height', 2160);
    settings.define('photo.format', 'png');
    settings.define('photo.strip', false);
    for (const [k, v] of Object.entries(LOOKS)) settings.define(k, v);

    let opening = null;
    const api = {
      mode: null,
      async open() {
        if (api.mode) return api.mode;
        opening ??= import('./photo/mode.js')
          .then((m) => m.openPhotoMode(ctx, { onClose: () => (api.mode = null) }))
          .then((mode) => (api.mode = mode))
          .catch((err) => {
            console.error('[photo] could not open', err);
            ui.toast('Photo mode could not be opened.', { kind: 'error' });
            return null;
          })
          .finally(() => (opening = null));
        return opening;
      },
      close: () => api.mode?.close(),
    };
    ctx.photo = api;

    const sec = ui.section('photo', 'Photo mode', { group: 'explore', icon: '📷', order: 23 });
    sec.button('Open photo mode', () => api.open(), { hint: 'Shift+F' });
    sec.note('Frame a shot, choose a lens and a look, and save it at up to 4K, A3 or larger. Nothing runs while photo mode is closed.');

    commands.add({
      id: 'photo.toggle',
      title: 'Photo mode',
      icon: '📷',
      hint: 'High-resolution photos with framing, lens and looks',
      keywords: 'screenshot picture camera image depth of field tilt shift miniature black white print',
      keys: 'Shift+F',
      when: () => !ctx.webswing?.game,
      run: () => (api.mode ? api.close() : api.open()),
    });
  },
};
