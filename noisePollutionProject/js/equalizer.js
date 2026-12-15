/*shared frequency settings for the piano and environmental audio*/

window.frequencyEditor = (() => {

const bands = [
  { name: 'bass', range: '20–250 hz', type: 'lowshelf', frequency: 250, q: 1 },
  { name: 'low mids', range: '250–500 hz', type: 'peaking', frequency: 354, q: 1.4 },
  { name: 'mids', range: '500–2k hz', type: 'peaking', frequency: 1000, q: .67 },
  { name: 'high mids', range: '2k–6k hz', type: 'peaking', frequency: 3464, q: .87 },
  { name: 'treble', range: '6k–20k hz', type: 'highshelf', frequency: 6000, q: 1 }
];

const maximumCut = -30;
const maximumBoost = 30;
/*starting balance: bass, low mids, mids, high mids, treble*/
const defaultDecibels = [0, 0, 0, 0, 0];
const pianoEqStrength = .8;
const defaultLevels = defaultDecibels.map(db =>
  db <= 0 ? .5 * (1 - db / maximumCut) : .5 + .5 * db / maximumBoost
);
let levels = [...defaultLevels];

/*the center is neutral; left cuts and right boosts*/
function bandDecibels(value){
  return value <= .5
    ? (1 - value * 2) * maximumCut
    : (value * 2 - 1) * maximumBoost;
}
let selectedBand = 0;
let masterLevel = .75;
let context;
let master;
let channels = {};
/*post-eq noise must stay quiet briefly before the piano comes forward*/
const revealThreshold = .006;
const concealThreshold = .010;
const revealHold = .6;
const revealedNoiseGain = .65; // keep ambiance present: about -3.7 db
const revealedPianoGain = 1.25; // gentle reveal: about +1.9 db
const balanceFadeTime = .45;
const pianoSuppressionStart = .012;
const pianoSilenceThreshold = .030; // strong filtered ambiance silences the piano
let pianoBalance;
let pianoAnalyser;
let pianoSpectrum;
let noiseBalance;
let filteredNoiseLevel = 0;
let quietTime = 0;
let pianoRevealed = false;

function updateBalance(rms, hasAmbiance, delta = 1 / 60){
  let seconds = Math.max(0, Math.min(.1, delta));
  let blend = 1 - Math.exp(-seconds / .35);
  filteredNoiseLevel += (Math.max(0, rms) - filteredNoiseLevel) * blend;
  /*require deliberate eq cuts so a natural pause alone does not unlock the piano*/
  let averageCut = levels.reduce((sum, value) => sum + Math.max(0, -bandDecibels(value)), 0) / levels.length;
  if (!hasAmbiance || isMuted() || averageCut < 3){
    pianoRevealed = false;
    quietTime = 0;
    if (!hasAmbiance) filteredNoiseLevel = 0;
  } else if (pianoRevealed){
    if (filteredNoiseLevel > concealThreshold) pianoRevealed = false;
    quietTime = 0;
  } else {
    quietTime = filteredNoiseLevel < revealThreshold ? quietTime + seconds : 0;
    if (quietTime >= revealHold) pianoRevealed = true;
  }
  /*noise masks the performance in sound as well as in the drawing*/
  let obstruction = hasAmbiance
    ? Math.max(0, Math.min(1, (filteredNoiseLevel - pianoSuppressionStart) /
      (pianoSilenceThreshold - pianoSuppressionStart)))
    : 0;
  obstruction = obstruction * obstruction * (3 - 2 * obstruction);
  let pianoTarget = (pianoRevealed ? revealedPianoGain : 1) * (1 - obstruction);
  if (pianoBalance) pianoBalance.gain.setTargetAtTime(pianoTarget, context.currentTime, balanceFadeTime);
  if (noiseBalance) noiseBalance.gain.setTargetAtTime(pianoRevealed ? revealedNoiseGain : 1, context.currentTime, balanceFadeTime);
}

function resetBalance(){
  filteredNoiseLevel = concealThreshold;
  quietTime = 0;
  pianoRevealed = false;
  if (pianoBalance) pianoBalance.gain.setTargetAtTime(1, context.currentTime, balanceFadeTime);
  if (noiseBalance) noiseBalance.gain.setTargetAtTime(1, context.currentTime, balanceFadeTime);
}

let sliders = [];
let outputs = [];
let selectors = [];
let hardwareStatus;
let serialButton;
let port;
let reader;
let reading;
let connected = false;
let connecting = false;
/*left/right changes bands; up/down changes gain while held*/
const joystickDeadZone = .25;
const joystickSelectZone = .55;
const joystickGainSpeed = 12; // db per second at full deflection
const joystickRepeatDelay = 450;
const joystickRepeatInterval = 220;
let joystickArmed = false;
let horizontalDirection = 0;
let horizontalRepeatAt = 0;
let verticalDirection = 0;
let lastJoystickTime;
let joystickButton = null;
let buttonCandidate = null;
let buttonChangedAt = 0;

/*shared bands filter the ambiance fully and the piano more gently*/
function prepareAudio(){
  if (context) return;
  context = Tone.getContext().rawContext;
  master = context.createGain();
  master.gain.value = isMuted() ? 0 : masterLevel;
  master.connect(context.destination);
}

/*all bands at minimum silence both sources regardless of master volume*/
function isMuted(){
  return levels.every(value => value <= .001);
}

function updateOutput(){
  if (master) master.gain.setTargetAtTime(isMuted() ? 0 : masterLevel, context.currentTime, .03);
}

function createChannel(name){
  prepareAudio();
  if (channels[name]) return channels[name];

  let input = context.createGain();
  let previous = input;
  let filters = bands.map((band, index) => {
    let filter = context.createBiquadFilter();
    filter.type = band.type;
    filter.frequency.value = Math.min(band.frequency, context.sampleRate * .45);
    filter.Q.value = band.q;
    filter.gain.value = bandDecibels(levels[index]) * (name === 'piano' ? pianoEqStrength : 1);
    previous.connect(filter);
    previous = filter;
    return filter;
  });

  channels[name] = { input, output: previous, filters, strength: name === 'piano' ? pianoEqStrength : 1 };
  return channels[name];
}

function connectPiano(piano){
  let channel = createChannel('piano');
  piano.disconnect();
  piano.connect(channel.input);
  pianoBalance = context.createGain();
  pianoBalance.gain.value = 1;
  channel.output.connect(pianoBalance);
  /*a guide to the filtered piano, before environmental masking*/
  pianoAnalyser = context.createAnalyser();
  pianoAnalyser.fftSize = 4096;
  pianoAnalyser.smoothingTimeConstant = .75;
  channel.output.connect(pianoAnalyser);
  pianoSpectrum = {
    data: new Float32Array(pianoAnalyser.frequencyBinCount),
    fftSize: pianoAnalyser.fftSize,
    sampleRate: context.sampleRate
  };
  pianoBalance.connect(master);
}

function readPianoSpectrum(){
  if (!pianoAnalyser) return null;
  pianoAnalyser.getFloatFrequencyData(pianoSpectrum.data);
  if (isMuted()) pianoSpectrum.data.fill(-Infinity);
  return pianoSpectrum;
}

function connectNoise(source, analyser){
  let channel = createChannel('noise');
  source.connect(channel.input);
  channel.output.connect(analyser);
  /*analyse before master volume: listening volume does not change the artwork*/
  /*detector stays before this fade to prevent self-triggering feedback*/
  noiseBalance = context.createGain();
  noiseBalance.gain.value = 1;
  analyser.connect(noiseBalance);
  noiseBalance.connect(master);
}

function setBand(index, value){
  if (!Number.isInteger(index) || index < 0 || index >= bands.length || !Number.isFinite(value)) return;
  levels[index] = Math.max(0, Math.min(1, value));
  let db = bandDecibels(levels[index]);

  for (let channel of Object.values(channels)){
    channel.filters[index].gain.setTargetAtTime(db * channel.strength, context.currentTime, .06);
  }

  updateOutput();
  if (sliders[index]) sliders[index].value = levels[index];
  if (outputs[index]) outputs[index].textContent = (db > 0 ? '+' : '') + Math.round(db) + ' db';
}

/*each performance starts with the same neutral frequencies*/
function resetEQ(){
  defaultLevels.forEach((value, index) => setBand(index, value));
  resetBalance();
  resetJoystick();
}

function selectBand(index){
  if (!Number.isInteger(index) || index < 0 || index >= bands.length) return;
  selectedBand = index;
  selectors.forEach((button, i) => button.setAttribute('aria-pressed', String(i === index)));
  if (hardwareStatus){
    hardwareStatus.textContent = connected
      ? 'joystick: ' + bands[index].name + ' - left/right select, up/down adjust'
      : 'joystick: left/right select, up/down adjust';
  }
}

/*the piano notes reflect attenuation at their fundamental frequencies*/
let frequency = new Float32Array(1);
let magnitude = new Float32Array(1);
let phase = new Float32Array(1);
function noteGain(midi){
  if (!channels.piano) return 1;
  frequency[0] = 440 * Math.pow(2, (midi - 69) / 12);
  let gain = 1;
  for (let filter of channels.piano.filters){
    filter.getFrequencyResponse(frequency, magnitude, phase);
    gain *= magnitude[0];
  }
  return Math.max(0, Math.min(1, gain));
}

/*estimated piano audibility, not a new audio gain stage*/
function noteAudibility(midi, velocity = .7){
  if (isMuted()) return 0;
  let loudness = noteGain(midi) * (pianoBalance ? pianoBalance.gain.value : 1) * masterLevel * Math.max(0, Math.min(1, velocity));
  /*fade out continuously near the all-minimum setting*/
  let nearMinimum = Math.max(0, Math.min(1, (Math.max(...levels) - .001) / .079));
  nearMinimum = nearMinimum * nearMinimum * (3 - 2 * nearMinimum);
  return Math.sqrt(Math.max(0, Math.min(1, loudness))) * nearMinimum;
}

/*a centered stick never changes the selected band or its gain*/
function resetJoystick(resetButton = false){
  if (resetButton){
    joystickButton = null;
    buttonCandidate = null;
    buttonChangedAt = 0;
  }
  joystickArmed = false;
  horizontalDirection = 0;
  horizontalRepeatAt = 0;
  verticalDirection = 0;
  lastJoystickTime = undefined;
}

/*reads x,y,button; a debounced press resets all frequency bands*/
function receiveJoystick(line){
  if (!connected) return;
  let match = /^(\d{1,4}),(\d{1,4}),([01])$/.exec(line.trim());
  if (!match) return;
  let x = Number(match[1]);
  let y = Number(match[2]);
  if (x > 1023 || y > 1023) return;

  /*orientation: left=0, right=1023, down=0, up=1023*/
  let horizontal = Math.max(-1, Math.min(1, (x - 512) / 511));
  let vertical = Math.max(-1, Math.min(1, (y - 512) / 511));
  let now = performance.now();
  let button = Number(match[3]);
  if (button !== buttonCandidate){
    buttonCandidate = button;
    buttonChangedAt = now;
  }
  if (now - buttonChangedAt >= 50 && joystickButton !== button){
    let previous = joystickButton;
    joystickButton = button;
    /*button reports 1 pressed, 0 released; require a release first*/
    if (button === 1 && previous === 0){
      resetEQ();
      hardwareStatus.textContent = 'frequencies reset - release joystick to center';
    }
  }
  /*pressing the stick cannot also move a band or change its gain*/
  if (button === 1 || joystickButton !== 0){
    lastJoystickTime = now;
    return;
  }

  let delta = lastJoystickTime === undefined
    ? 0 : Math.max(0, Math.min(.1, (now - lastJoystickTime) / 1000));
  lastJoystickTime = now;

  /*require center after connecting or resetting to avoid accidental changes*/
  if (!joystickArmed){
    if (Math.abs(horizontal) <= joystickDeadZone && Math.abs(vertical) <= joystickDeadZone){
      joystickArmed = true;
      selectBand(selectedBand);
    } else {
      hardwareStatus.textContent = 'release joystick to center to begin';
    }
    return;
  }

  /*favor one axis at a time so diagonal movement cannot change both*/
  let selectionZone = horizontalDirection === Math.sign(horizontal)
    ? joystickDeadZone : joystickSelectZone;
  let direction = Math.abs(horizontal) >= selectionZone &&
    Math.abs(horizontal) >= Math.abs(vertical) ? Math.sign(horizontal) : 0;
  if (direction){
    verticalDirection = 0;
    if (direction !== horizontalDirection || now >= horizontalRepeatAt){
      selectBand(Math.max(0, Math.min(bands.length - 1, selectedBand - direction)));
      horizontalRepeatAt = now + (direction !== horizontalDirection
        ? joystickRepeatDelay : joystickRepeatInterval);
    }
    horizontalDirection = direction;
    return;
  }
  horizontalDirection = 0;

  direction = Math.abs(vertical) > joystickDeadZone &&
    Math.abs(vertical) > Math.abs(horizontal) ? Math.sign(vertical) : 0;
  if (direction){
    let amount = direction !== verticalDirection ? 1 :
      joystickGainSpeed * delta * (Math.abs(vertical) - joystickDeadZone) / (1 - joystickDeadZone);
    let db = Math.max(maximumCut, Math.min(maximumBoost,
      bandDecibels(levels[selectedBand]) + direction * amount));
    let value = db <= 0
      ? .5 * (1 - db / maximumCut) : .5 + .5 * db / maximumBoost;
    setBand(selectedBand, value);
    hardwareStatus.textContent = 'joystick: ' + bands[selectedBand].name + ' ' +
      (db > 0 ? '+' : '') + Math.round(db) + ' db';
  }
  verticalDirection = direction;
}

async function readSerial(){
  let buffer = '';
  let decoder = new TextDecoder();
  try {
    reader = port.readable.getReader();
    while (connected){
      let { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let end;
      while ((end = buffer.indexOf('\n')) !== -1){
        receiveJoystick(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
      }
      if (buffer.length > 256) buffer = '';
    }
  } catch (error){
    hardwareStatus.textContent = 'arduino disconnected: ' + error.message;
  } finally {
    connected = false;
    resetJoystick(true);
    if (reader){ reader.releaseLock(); reader = null; }
    if (port){
      try { await port.close(); } catch (error) { /*device may already be unplugged*/ }
      port = null;
    }
    serialButton.textContent = 'connect arduino';
    if (!hardwareStatus.textContent.startsWith('arduino disconnected:')){
      hardwareStatus.textContent = 'arduino disconnected';
    }
  }
}

async function toggleSerial(){
  if (connecting) return;
  connecting = true;
  serialButton.disabled = true;
  try {
    if (connected){
      connected = false;
      if (reader) await reader.cancel();
      await reading;
      hardwareStatus.textContent = 'arduino disconnected';
    } else {
      port = await navigator.serial.requestPort();
      await port.open({ baudRate: 115200 });
      connected = true;
      resetJoystick(true);
      serialButton.textContent = 'disconnect arduino';
      selectBand(selectedBand);
      reading = readSerial();
    }
  } catch (error){
    hardwareStatus.textContent = 'could not connect: ' + error.message;
    if (port && !connected){
      try { await port.close(); } catch (error) {
    }
      port = null;
    }
  } finally {
    connecting = false;
    serialButton.disabled = false;
  }
}

function element(tag, text, parent, className){
  let node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  parent.appendChild(node);
  return node;
}

function mount(){
  let dock = document.getElementById('player-dock');
  if (!dock || document.getElementById('frequency-editor')) return;
  let panel = element('section', '', dock, 'frequency-editor');
  panel.id = 'frequency-editor';
  panel.setAttribute('aria-label', 'shared frequency controls');
  element('h2', 'shared frequencies', panel);
  let grid = element('div', '', panel, 'frequency-grid');

  bands.forEach((band, index) => {
    let column = element('div', '', grid, 'frequency-band');
    let button = element('button', band.name, column, 'band-select');
    button.type = 'button';
    button.addEventListener('click', () => selectBand(index));
    selectors.push(button);
    element('span', band.range, column, 'frequency-range');

    let slider = element('input', '', column);
    slider.type = 'range';
    slider.min = 0;
    slider.max = 1;
    slider.step = .001;
    slider.value = levels[index];
    slider.setAttribute('aria-label', band.name + ' gain');
    slider.addEventListener('focus', () => selectBand(index));
    slider.addEventListener('pointerdown', () => selectBand(index));
    slider.addEventListener('input', () => setBand(index, Number(slider.value)));
    sliders.push(slider);
    let db = defaultDecibels[index];
    outputs.push(element('output', (db > 0 ? '+' : '') + db + ' db', column));
  });

  let footer = element('div', '', panel, 'frequency-footer');
  let masterLabel = element('label', 'master volume', footer, 'master-volume');
  let volume = element('input', '', masterLabel);
  volume.type = 'range';
  volume.min = 0;
  volume.max = 1;
  volume.step = .01;
  volume.value = masterLevel;
  volume.setAttribute('aria-label', 'master volume');
  volume.addEventListener('input', () => {
    masterLevel = Number(volume.value);
    updateOutput();
  });

  let reset = element('button', 'reset eq', footer);
  reset.addEventListener('click', resetEQ);
  serialButton = element('button', 'connect arduino', footer);
  serialButton.addEventListener('click', toggleSerial);
  hardwareStatus = element('p', '', panel, 'hardware-status');
  selectBand(0);
  if (!('serial' in navigator)){
    serialButton.disabled = true;
    hardwareStatus.textContent = 'mouse controls ready; use desktop chrome or edge for arduino';
  }
}

return {
  mount,
  connectPiano,
  connectNoise,
  readPianoSpectrum,
  resetEQ,
  updateBalance,
  resetBalance,
  noteGain,
  noteAudibility,
  setBand,
  selectBand,
  get noiseMixGain(){ return noiseBalance ? noiseBalance.gain.value : 1; },
  get pianoRevealed(){ return pianoRevealed; },
  get isMuted(){ return isMuted(); },
  get levels(){ return [...levels]; }
};

})();
