import {getModels, loadEngine, clearModels} from './engine.js';
import {startCapture} from './capture.js';
import {openRolodex} from './store.js';

const $ = (id) => document.getElementById(id);
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
const time = (seconds) => { const s = Math.max(0, Math.floor(seconds || 0)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const bytes = (value) => value >= 1048576 ? `${(value / 1048576).toFixed(1)} MiB` : `${value.toLocaleString()} bytes`;
const state = {
  rolodex: null, rolodexError: '',
  models: [], metadataReady: false, modelPhase: 'unloaded', modelTask: null, loadAbort: null,
  modelMessage: 'Models are not loaded.', modelError: '', engine: null,
  file: null, mode: null, capture: null, captureAbort: null, starting: false, stopping: false,
  startTask: null, stopTask: null, resetting: false, recording: false, ended: false,
  elapsed: 0, samples: 0, processed: 0, queue: [], processing: null, sessionFailed: false,
  events: [], cards: new Map(), unfolded: new Set(), stamp: 0, epoch: 0, sessionError: '',
};

function setLevel(value) {
  const level = clamp(value * 7, 0, 1);
  $('mic-level').classList.toggle('active', level > 0);
  for (let index = 0; index < $('mic-level').children.length; index++) {
    $('mic-level').children[index].style.height = `${3 + level * (8 + ((index * 7) % 12))}px`;
  }
}

const backendLabel = (model) => model?.backend === 'webgpu' ? 'WebGPU' : model?.backend === 'wasm' ? 'CPU (WASM)' : 'unavailable';

function updateControls() {
  const phase = state.modelPhase;
  const loading = phase === 'loading';
  const modelBusy = Boolean(state.modelTask) || ['loading', 'unloading'].includes(phase);
  const audioBusy = state.starting || state.stopping || state.resetting;
  const ready = phase === 'ready' && Boolean(state.engine) && !modelBusy;
  const canStart = ready && !audioBusy && !state.recording && !state.processing;
  $('models-panel').dataset.state = phase;
  $('load-models').hidden = loading;
  $('load-models').disabled = !window.isSecureContext || !state.metadataReady || !state.models.length || !state.rolodex || modelBusy || Boolean(state.engine);
  $('load-models').textContent = state.models.length && state.models.every((model) => model.cached) ? 'Load models from cache' : 'Download & load models';
  $('cancel-load').hidden = !loading;
  $('cancel-load').disabled = !state.loadAbort || state.loadAbort.signal.aborted;
  $('unload-models').disabled = !state.engine || modelBusy;
  $('delete-model-cache').disabled = !state.metadataReady || modelBusy || !state.models.some(m => m.cachedBytes);
  if (phase === 'ready') {
    const recognizer = state.engine.recognitionModel;
    $('model-status').textContent = `Whisper: ${state.engine.speechBackend} · GLiNER: ${backendLabel(recognizer)}${recognizer?.fallbackReason ? ` · ${recognizer.fallbackReason}` : ''}`;
  } else $('model-status').textContent = state.modelMessage;
  $('model-error').hidden = !state.modelError;
  $('model-error').textContent = state.modelError;
  $('audio-file').disabled = state.recording || audioBusy || modelBusy || Boolean(state.processing);
  $('start-file').disabled = !canStart || !state.file;
  $('start-mic').disabled = !canStart;
  $('stop-capture').disabled = !(state.recording || state.starting) || state.stopping;
  $('new-session').disabled = audioBusy || modelBusy;
  $('live-indicator').hidden = !state.recording;
  $('capture-time').textContent = time(state.capture ? state.capture.elapsed : state.elapsed);
  const queued = state.queue.length;
  let message;
  if (state.stopping) message = 'Flushing final audio and finishing captured windows…';
  else if (state.starting) message = state.mode === 'mic' ? 'Requesting microphone and starting capture…' : 'Starting local file playback…';
  else if (state.resetting) message = 'Clearing the session after captured audio finishes…';
  else if (state.sessionFailed) message = 'This session stopped with an error. Start a new session to continue.';
  else if (state.recording) message = `Live capture${state.processing ? ` · processing${queued ? ` · ${queued} window${queued === 1 ? '' : 's'} queued` : ''}` : ''}`;
  else if (state.processing) message = `Input stopped · finishing captured audio${queued ? ` · ${queued} windows queued` : ''}`;
  else if (!ready) message = 'Load models to enable audio capture.';
  else if (state.samples) message = `${state.ended ? 'File ended' : 'Stopped'} · all audio processed`;
  else message = 'Ready for input';
  $('capture-status').textContent = message;
  $('status-title').textContent = state.sessionFailed ? 'Capture error' : state.recording ? 'Listening' : state.processing || state.stopping ? 'Processing' : ready ? 'Ready' : loading ? 'Loading models' : phase === 'unloading' ? 'Unloading models' : 'Models unloaded';
  $('status-detail').textContent = state.processed ? `${time(state.processed)} processed` : '';
  $('status-dot').className = `status-dot${state.sessionFailed ? ' error' : ready ? ' ready' : ''}`;
  const banner = state.sessionError || state.rolodexError;
  $('connection-banner').hidden = !banner;
  $('connection-banner').textContent = banner;
}

async function refreshModels() {
  state.models = await getModels();
  state.metadataReady = true;
  if (!window.isSecureContext) state.modelError = 'Open this site on HTTPS or localhost to use browser audio and local model storage.';
  const list = $('model-list');
  list.replaceChildren();
  let total = 0, cached = 0;
  for (const model of state.models) {
    total += model.bytes; cached += model.cachedBytes;
    const item = document.createElement('li');
    const name = document.createElement('strong'); name.className = 'model-name'; name.textContent = model.label;
    const size = document.createElement('span'); size.className = 'model-size'; size.textContent = `${bytes(model.bytes)} · ${model.cached ? 'cached on disk' : 'not fully cached'}`;
    item.append(name, size); list.appendChild(item);
  }
  $('model-download-size').textContent = total === cached ? 'All model files are cached in this browser.' : `Download remaining: ${bytes(total - cached)}.`;
}

function loadModels() {
  if (state.modelTask || state.engine || !state.metadataReady || !state.rolodex) return;
  state.modelPhase = 'loading'; state.modelError = '';
  state.modelMessage = 'Loading the local models…';
  state.loadAbort = new AbortController();
  const controller = state.loadAbort;
  $('model-progress').hidden = false;
  $('model-progress').removeAttribute('value');
  state.modelTask = (async () => {
    try {
      const engine = await loadEngine({rolodex: state.rolodex, signal: controller.signal, onProgress: ({label, stage, loaded, total}) => {
        if (controller.signal.aborted) return;
        state.modelMessage = `${label} · ${stage}${Number.isFinite(loaded) && total > 0 ? ` · ${bytes(loaded)} / ${bytes(total)}` : ''}`;
        if (total > 0 && Number.isFinite(loaded)) { $('model-progress').max = total; $('model-progress').value = loaded; }
        else $('model-progress').removeAttribute('value');
        updateControls();
      }});
      if (controller.signal.aborted) { await engine.dispose(); throw controller.signal.reason; }
      state.engine = engine; state.modelPhase = 'ready';
      // Make room for the transcript; the header button brings the panel back.
      $('models-panel').hidden = true; $('models-button').setAttribute('aria-expanded', 'false');
    } catch (error) {
      state.modelPhase = 'unloaded';
      state.modelMessage = controller.signal.aborted ? 'Model loading cancelled. Completed cached files remain on disk.' : 'Models could not load.';
      if (!controller.signal.aborted) state.modelError = error.message;
    } finally {
      $('model-progress').hidden = true;
      state.loadAbort = null;
      try { await refreshModels(); } catch (error) { state.modelError = `Cache status could not be read: ${error.message}`; }
      state.modelTask = null;
      updateControls();
    }
  })();
  updateControls();
}

function unloadModels(deleteCache = false) {
  if (state.modelTask) return;
  state.modelPhase = 'unloading'; state.modelError = '';
  state.modelMessage = deleteCache ? 'Stopping audio, unloading RAM and deleting cached model files…' : 'Stopping audio and releasing inference resources…';
  state.modelTask = (async () => {
    try {
      await stopSession();
      if (state.engine) { await state.engine.dispose(); state.engine = null; }
      state.modelPhase = 'unloaded';
      if (deleteCache) await clearModels();
      state.modelMessage = deleteCache ? 'Models unloaded. Cached model files deleted.' : 'Models unloaded from RAM. Cached files remain on disk.';
      await refreshModels();
    } catch (error) {
      state.modelPhase = state.engine ? 'error' : 'unloaded';
      state.modelError = error.message;
      state.modelMessage = 'Resource cleanup did not complete.';
    } finally { state.modelTask = null; updateControls(); }
  })();
  updateControls();
}

// One card per entry; the most recently mentioned is first.
function showMatches(matches, at) {
  for (const match of matches) {
    const previous = state.cards.get(match.entry.id);
    state.cards.set(match.entry.id, {entry: match.entry, heard: match.heard, via: match.via, at,
      count: (previous?.count ?? 0) + 1, stamp: ++state.stamp, fresh: true});
  }
  if (matches.length) renderCards();
}

// Catfly's own records for a company or contact: who we talk to there, and what is open.
// Dates in the data are day offsets, so the sample never goes stale.
const day = (offset) => new Date(Date.now() + offset * 86400000).toLocaleDateString('en-US', {month: 'short', day: 'numeric'});
const WHEN = {task: 'due', event: 'on', deal: 'target close', note: 'noted'};
// A name on a card that opens the card for that entry.
function link(name, from) {
  const target = state.rolodex.named(name);
  if (!target) return name;
  const button = document.createElement('button'); button.type = 'button'; button.className = 'entry-link'; button.textContent = name;
  button.addEventListener('click', () => showMatches([{entry: target, heard: from.name, via: 'link'}], null));
  return button;
}
function accountRecords(entry) {
  const section = document.createElement('section'); section.className = 'records';
  const heading = document.createElement('h3'); heading.textContent = entry.kind === 'person' ? 'Catfly records with this contact' : entry.kind === 'company' ? 'Catfly account records' : 'Catfly records';
  section.appendChild(heading);
  const list = document.createElement('ul');
  for (const contact of entry.contacts) {
    const row = document.createElement('li');
    const type = document.createElement('span'); type.className = 'record-type'; type.dataset.type = 'contact'; type.textContent = 'contact';
    const title = document.createElement('span'); title.className = 'record-title'; title.append(link(contact.name, entry), `, ${contact.role}`);
    row.append(type, title); list.appendChild(row);
  }
  // Soonest first; notes, which are in the past, last. A long list ("December") starts folded.
  const records = [...entry.items].sort((a, b) => (a.days < 0) - (b.days < 0) || Math.abs(a.days) - Math.abs(b.days));
  const folded = records.length > 10 && !state.unfolded.has(entry.id);
  for (const record of folded ? records.slice(0, 8) : records) {
    const row = document.createElement('li');
    const type = document.createElement('span'); type.className = 'record-type'; type.dataset.type = record.type; type.textContent = record.type;
    const title = document.createElement('span'); title.className = 'record-title'; title.textContent = record.title;
    const meta = document.createElement('span'); meta.className = 'record-meta';
    meta.textContent = [`${WHEN[record.type] ?? ''} ${day(record.days)}`.trim(), record.owner, record.type === 'note' ? '' : record.status].filter(Boolean).join(' · ');
    // Everything else this record belongs to; each name opens that entry's card.
    for (const name of [record.company, record.contact, ...(record.links ?? [])]) {
      if (name && name !== entry.name && !(entry.kind === 'person' && name === entry.detail)) meta.append(' · ', link(name, entry));
    }
    row.append(type, title, meta); list.appendChild(row);
  }
  section.appendChild(list);
  if (folded) {
    const more = document.createElement('button'); more.type = 'button'; more.className = 'entry-link records-more'; more.textContent = `Show all ${records.length}`;
    more.addEventListener('click', () => { state.unfolded.add(entry.id); renderCards(); });
    section.appendChild(more);
  }
  return section;
}

function renderCards() {
  const cards = [...state.cards.values()].sort((a, b) => b.stamp - a.stamp);
  const fragment = document.createDocumentFragment();
  for (const card of cards) {
    const {entry} = card;
    const item = document.createElement('li'); item.className = `card${card.fresh ? ' is-fresh' : ''}`;
    item.dataset.kind = entry.kind; item.dataset.id = entry.id;
    card.fresh = false;
    const top = document.createElement('div'); top.className = 'card-top';
    const name = document.createElement('h2'); name.className = 'card-name'; name.textContent = entry.name;
    const kind = document.createElement('span'); kind.className = 'kind'; kind.textContent = entry.kind === 'person' ? 'contact · ' : ''; kind.append(entry.kind === 'person' ? link(entry.detail, entry) : entry.detail);
    top.append(name, kind); item.appendChild(top);
    const description = document.createElement('p'); description.className = 'card-description'; description.textContent = entry.description;
    item.appendChild(description);
    if (entry.contacts.length || entry.items.length) item.appendChild(accountRecords(entry));
    const foot = document.createElement('div'); foot.className = 'card-foot';
    const heard = document.createElement('span'); heard.className = 'heard';
    heard.textContent = card.via === 'search' ? `searched “${card.heard}”` : card.via === 'link' ? `opened from ${card.heard}` : `heard “${card.heard}”${card.at == null ? '' : ` at ${time(card.at)}`}`;
    foot.appendChild(heard);
    if (card.via === 'context') { const note = document.createElement('span'); note.textContent = 'first name · picked from context'; foot.appendChild(note); }
    if (card.count > 1) { const count = document.createElement('span'); count.textContent = `${card.count} mentions`; foot.appendChild(count); }
    item.appendChild(foot);
    fragment.appendChild(item);
  }
  $('card-list').replaceChildren(fragment);
  $('cards-empty').hidden = cards.length > 0;
  $('card-list').parentElement.scrollTop = 0;
}

// Highlight what was heard: matched names strongly, other recognized names faintly.
function appendTranscript(node, event) {
  const spans = [];
  const lower = event.text.toLocaleLowerCase('en');
  const add = (needle, matched) => {
    const key = needle.toLocaleLowerCase('en');
    for (let from = 0; key && (from = lower.indexOf(key, from)) >= 0; from += key.length) spans.push({from, to: from + key.length, matched});
  };
  for (const match of event.matches) add(match.heard, true);
  for (const mention of event.mentions) add(mention.text, false);
  spans.sort((a, b) => a.from - b.from || Number(b.matched) - Number(a.matched) || b.to - a.to);
  let cursor = 0;
  for (const span of spans) {
    if (span.from < cursor) continue;
    node.append(event.text.slice(cursor, span.from));
    const mark = document.createElement('mark'); if (!span.matched) mark.className = 'unmatched';
    mark.textContent = event.text.slice(span.from, span.to); node.append(mark);
    cursor = span.to;
  }
  node.append(event.text.slice(cursor));
}

function renderNotes() {
  const scroll = $('notes-scroll');
  const atBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 75;
  const fragment = document.createDocumentFragment();
  for (const event of state.events) {
    if (!event.text || event.bridge) continue; // silence, or a window between two transcript windows
    const item = document.createElement('li'); item.className = 'event'; item.dataset.seq = event.seq;
    const top = document.createElement('div'); top.className = 'event-top';
    const stamp = document.createElement('span'); stamp.textContent = time(event.end);
    const action = document.createElement('span');
    action.textContent = event.matches.length ? `→ ${event.matches.map(m => m.entry.name).join(', ')}` : '';
    top.append(stamp, action); item.appendChild(top);
    const text = document.createElement('p');
    appendTranscript(text, event);
    item.appendChild(text);
    if (Number.isFinite(event.captureLatency)) {
      const latency = document.createElement('p'); latency.className = 'event-latency';
      latency.textContent = `window closed → shown ${(event.captureLatency / 1000).toFixed(2)} s · Whisper ${event.ms.asr} ms · GLiNER ${event.ms.ner} ms · Antfly ${event.ms.lookup} ms`;
      item.appendChild(latency);
    }
    fragment.appendChild(item);
  }
  $('event-count').textContent = fragment.childElementCount;
  $('empty-copy').hidden = fragment.childElementCount > 0;
  $('event-list').replaceChildren(fragment);
  if (atBottom) scroll.scrollTop = scroll.scrollHeight;
}

function clearSessionView() {
  state.epoch++; state.events = []; state.cards.clear(); state.samples = 0; state.processed = 0;
  state.queue.length = 0;
  state.elapsed = 0; state.sessionError = ''; state.sessionFailed = false; state.ended = false;
  renderCards(); renderNotes(); setLevel(0);
}

// Transcribe the next captured window while the previous lookup runs.
// Prepare only the queue head; results and errors still publish in sample order.
function prepareHead() {
  const head = state.queue[0];
  if (head && !head.recognized) head.recognized = state.engine.recognize(head.pcm, head.final)
    .then(value => ({value}), error => ({error}));
}

function drainQueue() {
  prepareHead();
  if (state.processing) return state.processing;
  if (!state.queue.length || state.sessionFailed) return Promise.resolve();
  const epoch = state.epoch;
  state.processing = (async () => {
    try {
      while (state.queue.length && !state.sessionFailed) {
        const chunk = state.queue.shift();
        prepareHead();
        const prepared = await chunk.recognized;
        if (prepared.error) throw prepared.error;
        const event = await state.engine.decide(prepared.value);
        if (epoch !== state.epoch) return;
        state.processed = event.end;
        if (!event.length && !event.text) continue; // nothing was left to flush
        event.captureLatency = Math.max(0, performance.now() - chunk.closedAt);
        state.events.push(event); showMatches(event.fresh, event.end); renderNotes(); updateControls();
      }
    } catch (error) {
      state.sessionFailed = true; state.queue.length = 0;
      state.sessionError = `Local inference stopped: ${error.message}. Unprocessed audio was discarded; start a new session to continue.`;
      void stopSession();
    } finally { state.processing = null; updateControls(); }
  })();
  updateControls();
  return state.processing;
}

// Evidence for a stall: what is running, how recent windows went, and whether the tab was hidden.
const visibility = [];
document.addEventListener('visibilitychange', () => { visibility.push({state: document.visibilityState, at: performance.now()}); if (visibility.length > 20) visibility.shift(); });
function stallReport() {
  const stage = state.engine?.stage, now = performance.now();
  const recent = state.events.slice(-6).map(event => `${event.ms.asr}+${event.ms.ner}`).join(', ');
  const changes = visibility.filter(change => now - change.at < 300000).map(change => `${change.state} ${Math.round((now - change.at) / 1000)} s ago`).join(', ');
  return `[${stage ? `${stage.name} has been running for ${stage.seconds.toFixed(0)} s` : 'no model call in flight'}; `
    + `last windows Whisper+GLiNER ms: ${recent || 'none'}; tab ${document.visibilityState}${changes ? `, changes: ${changes}` : ', no visibility change in 5 min'}; `
    + `Whisper on ${state.engine?.speechBackend}, reloaded ${state.engine?.speechRestarts ?? 0} times]`;
}

function captureError(error) {
  if (error.name === 'NotAllowedError' || error.name === 'PermissionDeniedError') return 'Microphone permission was denied. Allow access in browser site settings, then click Start microphone again.';
  if (error.name === 'NotFoundError') return 'No microphone was found. Connect an input device and try again.';
  if (error.name === 'NotReadableError') return 'The microphone is unavailable or in use by another application.';
  return error.message;
}

function startSession(mode) {
  if (!state.engine || state.modelPhase !== 'ready' || state.starting || state.recording || state.stopping || state.processing || state.resetting) return;
  state.starting = true; state.mode = mode; state.captureAbort = new AbortController();
  const controller = state.captureAbort;
  state.startTask = (async () => {
    try {
      await state.engine.reset();
      controller.signal.throwIfAborted();
      clearSessionView();
      const epoch = state.epoch;
      $('source-title').textContent = mode === 'file' ? state.file.name : 'Microphone input';
      $('source-detail').textContent = mode === 'file' ? 'Audible local file · live capture · 1×' : 'Microphone · local live capture';
      state.capture = await startCapture({file: mode === 'file' ? state.file : null, signal: controller.signal,
        onChunk: (pcm, closedAt) => {
          if (epoch !== state.epoch || state.sessionFailed) return;
          state.samples += pcm.length; state.queue.push({pcm, closedAt});
          void drainQueue();
          if (state.queue.length >= 12 && !state.stopping) {
            state.sessionError = `Local inference cannot keep up. Input stopped to preserve captured windows in order; wait for processing to finish. ${stallReport()}`;
            console.warn(state.sessionError);
            void stopSession();
          }
          updateControls();
        },
        onLevel: setLevel,
        onEnded: (error) => {
          state.ended = !error;
          if (error) state.sessionError = captureError(error);
          void stopSession();
        },
      });
      state.recording = true;
    } catch (error) {
      state.recording = false;
      if (!controller.signal.aborted) state.sessionError = captureError(error);
    } finally { state.starting = false; state.startTask = null; updateControls(); }
  })();
  updateControls();
}

function stopSession() {
  if (state.stopTask) return state.stopTask;
  state.stopping = true; state.recording = false;
  if (state.starting) state.captureAbort.abort(new DOMException('Audio start cancelled.', 'AbortError'));
  state.stopTask = (async () => {
    let flushFailed = false;
    try {
      if (state.startTask) await state.startTask;
      if (state.capture) {
        state.elapsed = state.capture.elapsed;
        try { await state.capture.stop(); }
        catch (error) { state.sessionError = error.message; flushFailed = true; }
        finally { state.capture = null; }
      }
      // The engine holds back the tail of each window; ask for it now.
      if (state.engine && state.samples && !state.sessionFailed) state.queue.push({pcm: new Int16Array(0), closedAt: performance.now(), final: true});
      await drainQueue();
      if (flushFailed) state.sessionFailed = true;
    } finally { state.captureAbort = null; state.stopping = false; state.stopTask = null; setLevel(0); updateControls(); }
  })();
  updateControls();
  return state.stopTask;
}

async function newSession() {
  if (state.resetting || state.modelTask) return;
  state.resetting = true; updateControls();
  try {
    await stopSession();
    if (state.engine) await state.engine.reset();
    clearSessionView();
    $('source-title').textContent = state.file ? state.file.name : 'No audio source';
    $('source-detail').textContent = 'Microphone or local file · live capture · 1×';
  } catch (error) { state.sessionError = `Session reset failed: ${error.message}`; }
  finally { state.resetting = false; updateControls(); }
}

$('models-button').addEventListener('click', () => {
  $('models-panel').hidden = !$('models-panel').hidden;
  $('models-button').setAttribute('aria-expanded', String(!$('models-panel').hidden));
});
$('close-models').addEventListener('click', () => { $('models-panel').hidden = true; $('models-button').setAttribute('aria-expanded', 'false'); $('models-button').focus(); });
$('load-models').addEventListener('click', loadModels);
$('cancel-load').addEventListener('click', () => {
  state.loadAbort?.abort(new DOMException('Model loading cancelled.', 'AbortError'));
  state.modelMessage = 'Cancelling loading and releasing partial inference resources…'; updateControls();
});
$('unload-models').addEventListener('click', () => unloadModels());
$('delete-model-cache').addEventListener('click', () => unloadModels(true));
$('audio-file').addEventListener('change', () => {
  state.file = $('audio-file').files[0] || null;
  $('source-title').textContent = state.file ? state.file.name : 'No audio source';
  $('source-detail').textContent = state.file ? 'Selected locally · press Play file live to begin' : 'Microphone or local file · live capture · 1×';
  updateControls();
});
$('start-file').addEventListener('click', () => startSession('file'));
$('start-mic').addEventListener('click', () => startSession('mic'));
$('stop-capture').addEventListener('click', () => { void stopSession(); });
$('new-session').addEventListener('click', () => { void newSession(); });
// Typed lookups use the same Antfly store as speech, with no models loaded.
$('search-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const query = $('search-input').value.trim();
  if (!query || !state.rolodex) return;
  const entry = state.rolodex.search(query)[0];
  $('search-input').setCustomValidity(entry ? '' : 'No rolodex entry matches.');
  $('search-input').reportValidity();
  if (entry) { showMatches([{entry, heard: query, via: 'search'}], null); $('search-input').select(); }
});
$('search-input').addEventListener('input', () => $('search-input').setCustomValidity(''));
window.addEventListener('pagehide', () => {
  state.epoch++;
  state.loadAbort?.abort(new DOMException('Page closed.', 'AbortError'));
  state.captureAbort?.abort(new DOMException('Page closed.', 'AbortError'));
  if (state.capture) void state.capture.abort();
  state.queue.length = 0;
  if (state.engine) void Promise.resolve(state.processing).then(() => state.engine.dispose());
});
setInterval(() => { if (state.recording) updateControls(); }, 200);
refreshModels().catch((error) => { state.modelError = `Model metadata could not be read: ${error.message}. Reload the page to retry.`; }).finally(updateControls);
openRolodex().then((rolodex) => {
  state.rolodex = rolodex;
  $('db-status').textContent = `Antfly · ${rolodex.count} entries · loaded in ${rolodex.loadMs} ms`;
  $('search-input').disabled = false;
  window.rolodex = rolodex; window.rolodexSession = state; // for poking at the store and session from the console
}, (error) => {
  state.rolodexError = `The rolodex database could not open: ${error.message}`;
  $('db-status').textContent = 'Antfly unavailable'; $('db-status').dataset.state = 'error';
}).finally(updateControls);
updateControls();
