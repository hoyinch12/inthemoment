/*shared audio controls and responsive drawing bounds*/

window.playerHud = (() => {

/*creates matching file, button, and status rows for both sources*/
function createSection(p, id, title){
  let dock = document.getElementById('player-dock');

  if (!dock){
    dock = document.createElement('section');
    dock.id = 'player-dock';
    dock.setAttribute('aria-label', 'sound controls');
    document.body.appendChild(dock);
  }

  let root = p.createDiv();
  root.id(id);
  root.class('audio-section');
  root.parent(dock);

  let heading = p.createElement('h2', title);
  heading.parent(root);

  let file = p.createDiv();
  file.class('audio-file');
  file.parent(root);

  let buttons = p.createDiv();
  buttons.class('audio-buttons');
  buttons.parent(root);

  let status = p.createP('');
  status.class('audio-status');
  status.parent(root);
  status.attribute('role', 'status');

  if (dock.querySelectorAll('.audio-section').length === 2) frequencyEditor.mount();
  return { root, file, buttons, status };
}

/*reserves a bottom strip for controls so neither visualizer is covered*/
function getBounds(width, height){
  let padding = Math.max(20, Math.min(40, width * .025));
  document.documentElement.style.setProperty('--hud-padding', padding + 'px');

  let dock = document.getElementById('player-dock');
  let panelTop = dock ? dock.getBoundingClientRect().top : height - 240;
  let top = padding + (width < 700 ? 76 : 60);
  let bottom = Math.max(top + 40, panelTop - 24);

  return {
    padding,
    left: padding,
    right: width - padding,
    top,
    bottom,
    /*reserve separate space for spectrum bars and their labels*/
    plotBottom: Math.max(top + 20, bottom - Math.max(65, (bottom - top) * .12 + 40))
  };
}

/*one transport action controls both audio sources*/
let sources = {};
let playing = false;
let busy = false;
let selecting = false;
let selectionVersion = 0;
let timeline;
let timelineTime;
let restartButton;
let skipButtons = [];
let scrubbing = false;
let resumeAfterScrub = false;
let wheelTimer;

function formatTime(seconds){
  seconds = Math.max(0, Math.floor(seconds || 0));
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}

function mountTimeline(slider, label, restart, skips = []){
  skipButtons = skips;
  timeline = slider;
  timelineTime = label;
  restartButton = restart;
  slider.elt.addEventListener('input', () => scrubTo(Number(slider.elt.value)));
  slider.elt.addEventListener('change', finishScrub);
  slider.elt.addEventListener('blur', finishScrub);
  slider.elt.addEventListener('wheel', event => {
    if (slider.elt.disabled || !event.deltaY) return;
    event.preventDefault();
    scrubTo(Tone.Transport.seconds + Math.sign(event.deltaY));
    clearTimeout(wheelTimer);
    wheelTimer = setTimeout(finishScrub, 150);
  }, { passive: false });
}

function scrubTo(seconds){
  if (busy || selecting || !sources.piano?.ready() || !sources.noise?.ready()) return;
  if (!scrubbing){
    let resume = playing;
    pauseAll();
    resumeAfterScrub = resume;
    scrubbing = true;
  }
  let position = Math.max(0, Math.min(sources.piano.duration(), seconds));
  for (let source of Object.values(sources)) source.seek(position);
  refreshControls();
}

async function skip(seconds){
  if (busy || selecting || !sources.piano?.ready() || !sources.noise?.ready()) return;
  scrubTo(Tone.Transport.seconds + seconds);
  await finishScrub();
}

async function finishScrub(){
  clearTimeout(wheelTimer);
  if (!scrubbing) return;
  let resume = resumeAfterScrub;
  scrubbing = false;
  resumeAfterScrub = false;
  if (resume) await toggle();
}

function registerSource(name, source){
  sources[name] = source;
}

function pauseAll(){
  clearTimeout(wheelTimer);
  scrubbing = false;
  resumeAfterScrub = false;
  selectionVersion++;
  selecting = false;
  for (let source of Object.values(sources)) source.pause();
  playing = false;
  refreshControls();
}

function restartAll(){
  if (busy) return;
  pauseAll();
  for (let source of Object.values(sources)) source.restart();
  window.noiseVisualLevel = 0;
  refreshControls();
}

function refreshControls(){
  let ready = Object.keys(sources).length === 2 &&
    Object.values(sources).every(source => source.ready());
  if (timeline){
    let duration = sources.piano?.duration() || 0;
    let position = typeof Tone === 'undefined' ? 0 : Math.min(duration, Tone.Transport.seconds);
    timeline.elt.max = String(Math.max(duration, .01));
    timeline.elt.value = String(position);
    timeline.elt.disabled = !ready || busy || selecting;
    timeline.elt.setAttribute('aria-valuetext', formatTime(position) + ' of ' + formatTime(duration));
    timelineTime.html(formatTime(position) + ' / ' + formatTime(duration));
    restartButton.elt.disabled = !ready || busy || selecting;
    for (let button of skipButtons) button.elt.disabled = !ready || busy || selecting;
  }
  for (let source of Object.values(sources)){
    if (!source.button) continue;
    source.button.html(busy ? 'starting...' : playing ? 'pause' : 'play');
    if (ready && !busy && !selecting) source.button.removeAttribute('disabled');
    else source.button.attribute('disabled', '');
  }
}

async function toggle(){
  if (busy || selecting) return;
  if (playing){ pauseAll(); return; }
  if (Object.keys(sources).length !== 2 ||
      !Object.values(sources).every(source => source.ready())) return;

  busy = true;
  refreshControls();
  try {
    await Tone.start();
    /*restart both when the piano has reached the end*/
    if (sources.piano.finished()){
      for (let source of Object.values(sources)) source.restart();
      window.noiseVisualLevel = 0;
    }
    let offset = Tone.Transport.seconds;
    let results = await Promise.allSettled(
      Object.values(sources).map(source => source.play(offset))
    );
    let failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    playing = true;
  } catch (error){
    pauseAll();
    for (let source of Object.values(sources)){
      source.status.elt.textContent = 'could not start both sources: ' + error.message;
    }
  } finally {
    busy = false;
    refreshControls();
  }
}

/*load a paired score and ambiance before resuming either source*/
async function selectPerformance(index, resume = playing){
  if (busy) return;
  pauseAll();
  frequencyEditor.resetEQ();
  let version = selectionVersion;
  selecting = true;
  refreshControls();
  try {
    let results = await Promise.all([
      sources.piano.select(index),
      sources.noise.select(index)
    ]);
    if (version !== selectionVersion) return;
    selecting = false;
    refreshControls();
    if (resume && results.every(Boolean)) await toggle();
  } catch (error){
    if (version === selectionVersion){
      sources.piano.status.elt.textContent = 'could not switch performance: ' + error.message;
    }
  } finally {
    if (version === selectionVersion) selecting = false;
    refreshControls();
  }
}

async function selectAmbiance(index){
  if (busy || selecting) return;
  let resume = playing;
  pauseAll();
  let version = selectionVersion;
  selecting = true;
  try {
    let ready = await sources.noise.select(index);
    if (version !== selectionVersion) return;
    selecting = false;
    if (resume && ready) await toggle();
  } finally {
    if (version === selectionVersion) selecting = false;
    refreshControls();
  }
}

return {
  createSection,
  getBounds,
  registerSource,
  mountTimeline,
  scrubTo,
  finishScrub,
  skip,
  toggle,
  pauseAll,
  restartAll,
  refreshControls,
  selectPerformance,
  selectAmbiance,
  nextPerformance: () => sources.piano.next(),
  isPlaying: () => playing
};

})();
