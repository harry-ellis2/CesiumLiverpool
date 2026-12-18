// Panel-style controls for floating windows. ui.section() builds the same rows,
// but only inside the side panel; these use its CSS classes and bind to
// settings in the same way. off() drops the listeners when the window closes.

export function createControls(ctx) {
  const { ui, settings } = ctx;
  const { el } = ui;
  const offs = [];
  const bind = (key, fn) => {
    fn(settings.get(key));
    offs.push(settings.onChange(key, fn));
  };

  return {
    off: () => offs.splice(0).forEach((f) => f()),
    heading: (text) => el('div', { class: 'row' }, el('div', { class: 'subheading', text })),
    note: (text) => el('div', { class: 'note', text }),
    buttons: (items) =>
      el('div', { class: 'row' }, el('div', { class: 'btn-group' }, items.map((i) => el('button', { type: 'button', class: 'btn small', title: i.hint, text: i.label, onclick: i.onClick })))),
    toggle(label, key, hint) {
      const input = el('input', { type: 'checkbox', onchange: () => settings.set(key, input.checked) });
      bind(key, (v) => (input.checked = !!v));
      return el('div', { class: 'row' }, el('label', { class: 'toggle', title: hint }, input, el('span', { class: 'switch' }), el('span', { class: 'label', text: label })));
    },
    /** Pass `get` / `set` instead of a key for a value that isn't a setting. */
    slider(label, key, { min, max, step, format = String, hint, get, set }) {
      const out = el('span', { class: 'value' });
      const input = el('input', { type: 'range', min, max, step, title: hint, 'aria-label': label });
      const show = (v) => {
        input.value = v;
        out.textContent = format(Number(v));
      };
      input.addEventListener('input', () => {
        const v = Number(input.value);
        out.textContent = format(v);
        if (set) set(v);
        else settings.set(key, v);
      });
      if (get) show(get());
      else bind(key, show);
      const row = el('div', { class: 'row' }, el('div', { class: 'slider' }, el('div', { class: 'slider-head' }, el('span', { class: 'label', text: label }), out), input));
      row.sync = () => show(get ? get() : settings.get(key));
      return row;
    },
    select(label, key, options, hint) {
      const select = el('select', { title: hint, onchange: () => settings.set(key, typeof settings.get(key) === 'number' ? Number(select.value) : select.value) }, options.map((o) => el('option', { value: String(o.value), text: o.label })));
      bind(key, (v) => (select.value = String(v)));
      return el('div', { class: 'row' }, el('label', { class: 'select' }, el('span', { class: 'label', text: label }), select));
    },
  };
}
