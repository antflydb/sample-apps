import { Inference } from './antfly-client/inference.js';

const ASSETS = new URL('./antfly-runtime/', import.meta.url).href;

// Antfly's transcribe() takes an encoded clip; wrap the PCM in a WAV header.
function wav(pcm) {
  const buffer = new ArrayBuffer(44 + pcm.length * 2), view = new DataView(buffer);
  const tag = (at, text) => { for (let i = 0; i < text.length; i++) view.setUint8(at + i, text.charCodeAt(i)); };
  tag(0, 'RIFF'); view.setUint32(4, 36 + pcm.length * 2, true); tag(8, 'WAVEfmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true); view.setUint32(28, 32000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  tag(36, 'data'); view.setUint32(40, pcm.length * 2, true);
  new Int16Array(buffer, 44).set(pcm);
  return buffer;
}

/** Whisper on Antfly's browser runtime. Input is mono signed 16-bit PCM at 16 kHz. Call only after model consent. */
export async function createASR(modelFiles, { signal } = {}) {
  signal?.throwIfAborted();
  let client, model, closed = false, restarts = 0, queue = Promise.resolve();
  const dispose = () => { closed = true; signal?.removeEventListener('abort', dispose); client?.dispose(); };
  signal?.addEventListener('abort', dispose, { once: true });
  // The weights stay in the browser's blob store; holding the handles lets start() run again.
  let files;
  async function start() {
    client = await Inference.create({ assets: ASSETS });
    model = await client.loadModel(files, { backend: 'webgpu', precision: 'fp32', signal });
    // Compile the GPU pipelines now, not during the first spoken window.
    await client.transcribe({ audio: wav(new Int16Array(16000)) });
  }
  try {
    files = await modelFiles('whisper');
    signal?.throwIfAborted();
    await start();
  } catch (error) { dispose(); throw signal?.aborted ? signal.reason : error; }
  const wanted = model.backend;
  // A window normally takes well under a second. A call that outlives this has hung.
  const LIMIT_MS = 15000;
  const transcribe = (audio, dictionary) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no result after ${LIMIT_MS / 1000} s`)), LIMIT_MS);
    client.transcribe(dictionary.length ? { audio, dictionary } : { audio }).then(result => resolve(result.value.text.trim()), reject).finally(() => clearTimeout(timer));
  });
  async function restart() {
    for (let attempt = 1; ; attempt++) {
      try { client.dispose(); } catch { /* already gone */ }
      try {
        await start();
        // A dropped asset request makes the client fall back to CPU without an error; that is too slow to keep.
        if (model.backend === wanted || attempt === 3) return;
      } catch (error) { if (closed || attempt === 3) throw error; }
    }
  }
  return {
    get backend() { return model.backend === 'webgpu' ? 'WebGPU' : `CPU (WASM)${model.fallbackReason ? `: ${model.fallbackReason}` : ''}`; },
    /** How many times the runtime failed mid-session and was reloaded. */
    get restarts() { return restarts; },
    /** `dictionary` is every name Whisper should prefer; it biases the choice of each token and costs almost nothing. */
    transcribe(pcm, dictionary = []) {
      const run = queue.then(async () => {
        if (closed) throw new Error('Whisper has been disposed.');
        if (pcm.length < 1600) return ''; // under 0.1 s: nothing to hear
        const audio = wav(pcm);
        try { return await transcribe(audio.slice(0), dictionary); }
        catch (error) {
          // The WebGPU runtime occasionally fails a pass and invalidates itself, or
          // stops answering (seen every few hundred windows). Reload it and retry
          // this window once.
          if (closed) throw error;
          console.warn(`Whisper runtime failed (${error.message.split('\n')[0]}); reloading.`);
          restarts++;
          await restart();
          return transcribe(audio, dictionary);
        }
      });
      queue = run.catch(() => {});
      return run;
    },
    dispose,
  };
}
