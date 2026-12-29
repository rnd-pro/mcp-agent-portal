const STATES = ['available', 'selected', 'running', 'waiting', 'failed', 'paused', 'done', 'disabled', 'disconnected'];
const WORDS = {
  available: 'Ready',
  selected: 'Selected',
  running: 'Running',
  waiting: 'Waiting for you',
  failed: 'Failed',
  paused: 'Paused',
  done: 'Done',
  disabled: 'Unavailable',
  disconnected: 'Disconnected',
};
const SIGNS = { available: '○', selected: '◆', running: '▶', waiting: '?', failed: '×', paused: 'Ⅱ', done: '✓', disabled: '–', disconnected: '⌁' };
const ACCEPTS = new Set(['available', 'selected', 'running', 'waiting', 'failed', 'paused', 'done']);

/**
 * The sample drives every part from one state and from invented values. It is the reference for the device-response
 * module; its own look is neutral and its values are its own.
 */
export function activate({ root, themeId, device }) {
  root.setAttribute('data-theme-id', themeId);
  let sample = document.createElement('section');
  sample.setAttribute('data-sample-response', '');
  let controls = document.createElement('div');
  controls.setAttribute('data-sample-controls', '');
  for (let state of STATES) {
    let button = document.createElement('button');
    button.type = 'button';
    button.textContent = state;
    button.setAttribute('data-sample-state', state);
    button.addEventListener('click', () => setState(state));
    controls.append(button);
  }
  let lcd = document.createElement('div');
  lcd.setAttribute('data-sample-lcd', '');
  let glow = document.createElement('div');
  glow.setAttribute('data-sample-emissive', '');
  let key = document.createElement('button');
  key.type = 'button';
  key.setAttribute('data-sample-key', '');
  key.innerHTML = '<span class="cap">Accept</span><span data-sample-key-word aria-hidden="true"></span>';
  let keyWord = key.querySelector('[data-sample-key-word]');
  let led = document.createElement('span');
  led.setAttribute('data-sample-indicator', '');
  let meter = document.createElement('div');
  meter.setAttribute('data-sample-meter', '');
  let needle = document.createElement('i');
  let range = document.createElement('input');
  range.type = 'range';
  range.min = '0';
  range.max = '100';
  range.value = '40';
  range.setAttribute('aria-label', 'Meter value');
  let meterWord = document.createElement('span');
  meterWord.setAttribute('data-sample-meter-word', '');
  meter.append(needle, meterWord);
  sample.append(controls, lcd, glow, key, led, meter, range);
  root.append(sample);

  let state = 'available';
  let accepted = false;
  let count = 0;
  let response = device({ root, response: { latch: 150, indicator: { rise: 30, fall: 80 } } });

  function rowsOf(current) {
    return [`Status: ${WORDS[current]}`, `Task: ${current}`];
  }

  function paintDisplays() {
    response.display(lcd, () => lcd.replaceChildren(...rowsOf(state).map((text) => Object.assign(document.createElement('span'), { textContent: text }))), 'lcd');
    response.display(glow, () => { glow.textContent = `${count} done`; }, 'emissive');
  }

  function paintParts() {
    let open = ACCEPTS.has(state);
    let word = accepted ? '✓ Accepted' : '○ Not accepted';
    keyWord.textContent = open ? word : `${word}, ${WORDS[state].toLowerCase()}`;
    key.setAttribute('aria-pressed', String(accepted));
    key.setAttribute('aria-disabled', String(!open));
    response.part(key, { kind: 'key', state, lit: accepted });
    response.part(led, { kind: 'indicator', state });
    response.part(meter, { kind: 'meter', state, value: Number(range.value) / 100 });
    led.textContent = `${SIGNS[state]} ${WORDS[state]}`;
    meterWord.textContent = `Level ${range.value} %`;
    for (let button of controls.querySelectorAll('[data-sample-state]')) button.setAttribute('aria-pressed', String(button.dataset.sampleState === state));
  }

  function setState(next) {
    state = next;
    paintDisplays();
    paintParts();
  }

  key.addEventListener('click', () => {
    if (!ACCEPTS.has(state)) return;
    accepted = !accepted;
    if (accepted) count += 1;
    paintDisplays();
    paintParts();
  });
  range.addEventListener('input', () => paintParts());
  setState(state);
}

export function deactivate({ root }) {
  root.removeAttribute('data-theme-id');
}
