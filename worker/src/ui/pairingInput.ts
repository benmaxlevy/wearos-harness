/** Enhances the ordinary pairing-code field with eight individually editable character slots. */
export const PAIRING_INPUT_SCRIPT = String.raw`
(() => {
  const original = document.querySelector('[data-pairing-code]');
  if (!original) return;

  const group = document.createElement('div');
  group.className = 'pairing-code';
  const slots = [];
  const clean = (value) => value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const sync = () => {
    const chars = slots.map((slot) => slot.value);
    original.value = chars.slice(0, 4).join('') + '-' + chars.slice(4).join('');
  };
  const focus = (index) => {
    const slot = slots[Math.max(0, Math.min(index, slots.length - 1))];
    slot.focus();
    slot.select();
  };
  const fill = (index, value) => {
    const chars = clean(value).slice(0, 8);
    if (!chars) return;
    const start = chars.length === 8 ? 0 : index;
    chars.slice(0, 8 - start).split('').forEach((char, offset) => {
      slots[start + offset].value = char;
    });
    sync();
    focus(start + chars.length);
  };

  for (let index = 0; index < 8; index++) {
    if (index === 4) {
      const separator = document.createElement('span');
      separator.className = 'pairing-separator';
      separator.textContent = '-';
      separator.setAttribute('aria-hidden', 'true');
      group.append(separator);
    }
    const slot = document.createElement('input');
    slot.type = 'text';
    slot.className = 'pairing-character';
    slot.setAttribute('aria-label', 'Pairing code character ' + (index + 1) + ' of 8');
    slot.setAttribute('autocapitalize', 'characters');
    slot.autocomplete = 'off';
    slot.spellcheck = false;
    slot.required = true;
    slot.pattern = '[A-Z0-9]';
    slot.value = clean(original.value)[index] || '';
    slot.addEventListener('focus', () => slot.select());
    slot.addEventListener('click', () => slot.select());
    slot.addEventListener('input', () => {
      const value = clean(slot.value);
      slot.value = '';
      if (value) fill(index, value);
      else sync();
    });
    slot.addEventListener('paste', (event) => {
      event.preventDefault();
      fill(index, event.clipboardData.getData('text'));
    });
    slot.addEventListener('keydown', (event) => {
      if (event.key === '-' || event.key === ' ') {
        event.preventDefault();
      } else if (event.key === 'Backspace' && !slot.value && index > 0) {
        event.preventDefault();
        slots[index - 1].value = '';
        sync();
        focus(index - 1);
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        focus(index + (event.key === 'ArrowLeft' ? -1 : 1));
      }
    });
    slots.push(slot);
    group.append(slot);
  }

  original.type = 'hidden';
  original.required = false;
  original.removeAttribute('aria-label');
  original.after(group);
  sync();
})();
`;

/** Content-Security-Policy hash of the static pairing enhancement script. */
export const PAIRING_INPUT_SCRIPT_CSP_HASH = "'sha256-7gAk+I6a6MgQ75R13QxGPUMXMG/jPGvE/8Ej0KgfyyI='";
