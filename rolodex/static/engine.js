// Importing this module only exposes metadata and controls. Workers and weights are created by loadEngine.
const root = new URL('./', import.meta.url);
const dbName = `rolodex-weights-v1:${root.pathname}`;
async function catalog(signal) {
  const response = await fetch(new URL('models.json', root), {signal, cache:'no-cache'});
  if (!response.ok) throw new Error(`Model inventory: HTTP ${response.status}`);
  return response.json();
}
function db() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('weights');
    req.onsuccess = () => { req.result.onversionchange = () => req.result.close(); resolve(req.result); };
    req.onerror = () => reject(req.error);
  });
}
function store(database, mode, operation) {
  return new Promise((resolve, reject) => {
    const tx = database.transaction('weights', mode);
    const req = operation(tx.objectStore('weights'));
    tx.oncomplete = () => resolve(req.result);
    tx.onabort = () => reject(tx.error || new Error('Model cache operation aborted'));
    tx.onerror = () => reject(tx.error || req.error);
  });
}
export async function getModels() {
  const models = await catalog();
  // getKey, not get: inspecting the panel never deserializes model blobs.
  const database = await db().catch(() => null);
  try {
    return await Promise.all(models.map(async ({id, label, files}) => {
      const keys = database ? await Promise.all(files.map(f => store(database, 'readonly', s => s.getKey(f.sha256)))) : [];
      const bytes = files.reduce((n,f) => n+f.bytes, 0);
      const cachedBytes = files.reduce((n,f,i) => n + (keys[i] ? f.bytes : 0), 0);
      return {id, label, bytes, cachedBytes, cached:cachedBytes === bytes};
    }));
  } finally { database?.close(); }
}
export async function clearModels() {
  const database = await db();
  try { await store(database, 'readwrite', s => s.clear()); } finally { database.close(); }
}
function hashVerifier(signal) {
  const worker = new Worker(new URL('antfly-runtime/runtime/extraction-hash-worker.js', root), {type:'module'});
  let seq = 0;
  const pending = new Map();
  worker.onmessage = ({data}) => {
    const req = pending.get(data.id);
    if (!req) return;
    pending.delete(data.id);
    if (data.error) req.reject(new Error(data.error)); else req.resolve(data.hash);
  };
  function stop(error) {
    worker.terminate();
    for (const req of pending.values()) req.reject(error);
    pending.clear();
  }
  worker.onerror = event => stop(new Error(event.message || 'Weight verification worker failed'));
  const abort = () => stop(signal.reason);
  signal.addEventListener('abort', abort, {once:true});
  return {
    hash(file) { signal.throwIfAborted(); return new Promise((resolve, reject) => { pending.set(++seq, {resolve, reject}); worker.postMessage({id:seq,file}); }); },
    close() { signal.removeEventListener('abort', abort); stop(new Error('Verifier stopped')); },
  };
}
async function download(file, signal, progress) {
  // Do not keep a second copy in the HTTP cache. The verified blob is the persistent copy.
  const response = await fetch(new URL(file.url, root), {signal, cache:'no-store', mode:'same-origin', redirect:'error'});
  if (!response.ok || !response.body) throw new Error(`${file.url}: HTTP ${response.status}`);
  let bytes = 0;
  const body = response.body.pipeThrough(new TransformStream({transform(chunk, controller) {
    bytes += chunk.byteLength;
    if (bytes > file.bytes) throw new Error(`${file.url}: received more than the expected ${file.bytes} bytes.`);
    progress(bytes);
    controller.enqueue(chunk);
  }}));
  // Blob, not arrayBuffer: the browser can spill large artifacts to its blob store.
  const blob = await new Response(body).blob();
  if (blob.size !== file.bytes) throw new Error(`Incomplete download: ${file.url} (${blob.size} of ${file.bytes} bytes).`);
  return blob;
}
/** `rolodex` is the already-open Antfly store (see store.js); it outlives the models. */
export async function loadEngine({rolodex, signal = new AbortController().signal, onProgress = () => {}} = {}) {
  signal.throwIfAborted();
  const database = await db().catch(() => null);
  let verifier, asr, textModels;
  try {
    const models = await catalog(signal);
    // Drop cached weights no current model uses (an earlier build's Whisper, for example).
    if (database) {
      const wanted = new Set(models.flatMap(model => model.files.map(file => file.sha256)));
      for (const key of await store(database, 'readonly', s => s.getAllKeys())) {
        if (!wanted.has(key)) await store(database, 'readwrite', s => s.delete(key));
      }
    }
    const filesFor = async id => {
      const model = models.find(m => m.id === id);
      if (!model) throw new Error(`Model missing from inventory: ${id}`);
      const total = model.files.reduce((n,f) => n + f.bytes, 0);
      const files = new Map();
      let done = 0, last = -Infinity;
      const emit = (stage, loaded) => onProgress({label:model.label,stage,loaded,total});
      for (const file of model.files) {
        signal.throwIfAborted();
        let blob = database && await store(database, 'readonly', s => s.get(file.sha256));
        if (blob?.size !== file.bytes) {
          emit('Downloading', done);
          blob = await download(file, signal, n => {
            const now = performance.now();
            if (now - last >= 100 || n === file.bytes) { last = now; emit('Downloading', done+n); }
          });
          emit('Verifying', done+file.bytes);
          verifier ??= hashVerifier(signal);
          if (await verifier.hash(blob) !== file.sha256) throw new Error(`SHA-256 mismatch: ${model.label}/${file.path}`);
          signal.throwIfAborted();
          if (database) {
            try { await store(database, 'readwrite', s => s.put(blob, file.sha256)); }
            catch (error) { if (error.name !== 'QuotaExceededError') throw error; emit('Storage full; loading for this session', done+file.bytes); }
          }
        }
        done += file.bytes;
        files.set(file.path, blob);
      }
      signal.throwIfAborted(); emit('Loading into memory', total);
      return files;
    };
    const [{createASR}, {createTextModels}] = await Promise.all([import('./asr.js'), import('./text-models.js')]);
    // Load sequentially to limit high-water memory on laptops.
    asr = await createASR(filesFor, {signal});
    signal.throwIfAborted();
    textModels = await createTextModels(filesFor, {signal});
    signal.throwIfAborted();
    // Capture arrives in three-second pieces. Each window Whisper hears is two
    // pieces long and starts one piece after the last, so every moment is heard
    // twice: a name cut in half by one window ("…and Solveig | Halvorsen might…")
    // is whole in the next, and a card appears within about three seconds.
    // Each piece's end is moved to the quietest moment in its last second.
    // Whisper describes silence and noise in brackets: "[Music]", "(beeping)".
    const spoken = (text) => text.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
    const RATE = 16000, FRAME = RATE / 10;
    function quietest(audio) {
      let cut = audio.length, least = Infinity;
      for (let at = Math.max(0, audio.length - RATE); at + FRAME <= audio.length; at += FRAME / 2) {
        let energy = 0;
        for (let i = at; i < at + FRAME; i++) energy += audio[i] * audio[i];
        if (energy < least) { least = energy; cut = at + FRAME / 2; }
      }
      return cut;
    }
    const join = (a, b) => { const out = new Int16Array(a.length + b.length); out.set(a); out.set(b, a.length); return out; };
    let samples = 0, seq = 0, pieces = 0, previous = '', carried = new Int16Array(0), earlier = new Int16Array(0);
    const active = new Set();
    let lately = new Set(); // entries matched in the window before this one, which shares half its audio
    // Every name in the rolodex biases Whisper's choice of tokens.
    // Open the page with ?dictionary=off to hear Whisper without it.
    const names = new URLSearchParams(location.search).get('dictionary') === 'off' ? [] : rolodex.names;
    // What is running now and since when, so a stall can say where it is stuck.
    let stage = null;
    const during = async (name, work) => { stage = {name, since: performance.now()}; try { return await work(); } finally { stage = null; } };
    return {
      get stage() { return stage && {name: stage.name, seconds: (performance.now() - stage.since) / 1000}; },
      get recognitionModel() { return textModels.recognitionModel; },
      get speechBackend() { return asr.backend; },
      get speechRestarts() { return asr.restarts; },
      reset() { samples = 0; seq = 0; pieces = 0; previous = ''; carried = new Int16Array(0); earlier = new Int16Array(0); active.clear(); lately = new Set(); },
      // Called once per captured piece, in capture order; `final` flushes what was carried.
      async recognize(pcm, final = false) {
        const t0 = performance.now();
        const audio = join(carried, pcm);
        const cut = final ? audio.length : quietest(audio);
        carried = audio.slice(cut);
        const piece = audio.slice(0, cut);
        // Windows alternate. One completes a pair of pieces: its text is the transcript.
        // The one between straddles two pairs and is used for cards only.
        const first = pieces++ % 2 === 0;
        const bridge = first && !final;
        const heard = first && final ? piece : join(earlier, piece);
        earlier = piece;
        const text = heard.length ? spoken(await during('Whisper', () => asr.transcribe(heard, names))) : '';
        const t1 = performance.now();
        const mentions = text ? await during('GLiNER', () => textModels.mentions(text)) : [];
        return {text, mentions, bridge, length: cut, span: heard.length, ms:{asr:Math.round(t1-t0), ner:Math.round(performance.now()-t1)}};
      },
      // Lookups run in capture order so the previous window can disambiguate a first name.
      async decide({text, mentions, bridge, length, span, ms}) {
        const before = performance.now();
        // A window can open mid-name ("…ellanos at Brindlewood"). The window before heard that
        // name whole, so a first-name guess from this window's opening word is not trusted.
        const opening = text.split(' ')[0];
        const matches = (text ? rolodex.match({text, mentions, context: previous, active}) : [])
          .filter((match) => match.via === 'name' || seq === 0 || !match.heard.startsWith(opening));
        for (const match of matches) active.add(match.entry.id);
        // A name in the shared half was already shown by the window before.
        const fresh = matches.filter((match) => !lately.has(match.entry.id));
        lately = new Set(matches.map((match) => match.entry.id));
        if (text && !bridge) previous = text;
        samples += length;
        return {matches, fresh, text, mentions, bridge, length, start:(samples - span) / RATE, end:samples / RATE, seq:++seq,
          ms:{...ms, lookup:Math.round(performance.now()-before)}};
      },
      dispose() { try { asr.dispose(); } finally { textModels.dispose(); } },
    };
  } catch (error) { try { asr?.dispose(); } finally { textModels?.dispose(); } throw error; }
  finally { verifier?.close(); database?.close(); }
}
