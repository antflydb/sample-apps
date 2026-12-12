const abortError = () => new DOMException('Audio capture cancelled.', 'AbortError');

function abortable(promise, signal, releaseLateValue) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason || abortError());
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, {once: true});
    promise.then((value) => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) {
        if (releaseLateValue) releaseLateValue(value);
        return;
      }
      resolve(value);
    }, (error) => {
      signal.removeEventListener('abort', abort);
      reject(error);
    });
  });
}

// Called only by an explicit audio-start click, after model consent.
export async function startCapture({file, signal, onChunk, onLevel, onEnded}) {
  signal.throwIfAborted();
  if (!window.isSecureContext) throw new Error('Audio capture requires localhost or HTTPS.');
  const Context = window.AudioContext || window.webkitAudioContext;
  if (!Context) throw new Error('Web Audio is unavailable in this browser.');
  let context;
  try { context = new Context({sampleRate: 16000}); }
  catch { context = new Context(); }
  let stream = null, source = null, worklet = null, audio = null, objectURL = null;
  let closed = false, started = false, stopping = null, flush = null, began = 0;

  const releaseStream = (value) => { for (const track of value.getTracks()) track.stop(); };
  const release = async () => {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort', abort);
    if (audio) { audio.pause(); audio.removeAttribute('src'); audio.load(); }
    if (stream) releaseStream(stream);
    if (source) source.disconnect();
    if (worklet) { worklet.port.onmessage = null; worklet.disconnect(); worklet.port.close(); }
    if (objectURL) URL.revokeObjectURL(objectURL);
    if (context.state !== 'closed') await context.close();
    onLevel(0);
  };
  const abort = () => { void release(); };
  try {
    // Resume within the initiating user gesture, before permission/module awaits.
    await abortable(context.resume(), signal);
    if (!context.audioWorklet) throw new Error('AudioWorklet is unavailable. Use a current browser on localhost or HTTPS.');
    await abortable(context.audioWorklet.addModule(new URL('./pcm-worklet.js', import.meta.url)), signal);
    signal.throwIfAborted();
    worklet = new AudioWorkletNode(context, 'rolodex-pcm', {numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1]});
    worklet.port.onmessage = ({data}) => {
      if (closed) return;
      if (data.type === 'chunk') onChunk(new Int16Array(data.buffer), performance.now() + (data.closedAt - context.currentTime) * 1000);
      else if (data.type === 'level') onLevel(data.level);
      else if (data.type === 'flushed' && flush) { flush.resolve(); flush = null; }
    };
    worklet.addEventListener('processorerror', () => {
      const error = new Error('The audio capture worklet stopped. The final audio window may be incomplete.');
      if (flush) { flush.reject(error); flush = null; }
      if (started && !closed) onEnded(error);
    });
    if (file) {
      audio = document.createElement('audio');
      audio.id = 'audio';
      audio.preload = 'none';
      audio.setAttribute('aria-label', 'Local audio file playback');
      document.getElementById('audio').replaceWith(audio);
      objectURL = URL.createObjectURL(file);
      audio.src = objectURL;
      audio.defaultPlaybackRate = 1;
      audio.playbackRate = 1;
      audio.addEventListener('ratechange', () => { if (audio.playbackRate !== 1) audio.playbackRate = 1; });
      audio.addEventListener('ended', () => { if (started && !closed) onEnded(); });
      audio.addEventListener('error', () => { if (started && !closed) onEnded(new Error('This local file could not be played. Choose a browser-supported audio format.')); });
      source = context.createMediaElementSource(audio);
      // Audible 1× playback and capture share the same browser audio clock.
      source.connect(context.destination);
    } else {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('Microphone capture is unavailable. Open this page on localhost or HTTPS.');
      stream = await abortable(navigator.mediaDevices.getUserMedia({audio: {channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false}, video: false}), signal, releaseStream);
      signal.throwIfAborted();
      source = context.createMediaStreamSource(stream);
      for (const track of stream.getAudioTracks()) track.addEventListener('ended', () => {
        if (started && !closed && !stopping) onEnded(new Error('Microphone access ended or the input device was disconnected.'));
      });
    }
    source.connect(worklet);
    // The worklet emits silence; the microphone is never sent to speakers.
    worklet.connect(context.destination);
    signal.throwIfAborted();
    began = context.currentTime;
    if (audio) await abortable(audio.play(), signal);
    signal.throwIfAborted();
    started = true;
    signal.addEventListener('abort', abort, {once: true});
    return {
      get elapsed() { return audio ? audio.currentTime : Math.max(0, context.currentTime - began); },
      async stop() {
        if (stopping) return stopping;
        if (closed) return;
        stopping = (async () => {
          if (audio) audio.pause();
          if (stream) releaseStream(stream);
          try {
            await new Promise((resolve, reject) => {
              const timer = setTimeout(() => { flush = null; reject(new Error('Audio capture did not acknowledge its final window. The session may be incomplete.')); }, 3000);
              flush = {resolve: () => { clearTimeout(timer); resolve(); }, reject: (error) => { clearTimeout(timer); reject(error); }};
              worklet.port.postMessage({type: 'stop'});
            });
          } finally { await release(); }
        })();
        return stopping;
      },
      abort: release,
    };
  } catch (error) {
    await release();
    throw error;
  }
}
