/* Streaming mono 16 kHz signed PCM. AudioWorklet output is intentionally silent. */
const CHUNK = 16000 * 3; // samples per posted chunk: three seconds
class RolodexPCMProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new ArrayBuffer(CHUNK * 2);
    this.view = new DataView(this.buffer);
    this.used = 0;
    this.integral = 0;
    this.windowFilled = 0;
    this.energy = 0;
    this.levelSamples = 0;
    this.capturing = true;
    this.port.onmessage = ({data}) => {
      if (data.type === 'stop') {
        this.capturing = false;
        this.flush();
        this.port.postMessage({type: 'flushed'});
      }
    };
  }

  flush(closedAt = currentTime) {
    if (!this.used) return;
    const buffer = this.used === CHUNK ? this.buffer : this.buffer.slice(0, this.used * 2);
    this.port.postMessage({type: 'chunk', buffer, closedAt}, [buffer]);
    if (this.capturing) {
      this.buffer = new ArrayBuffer(CHUNK * 2);
      this.view = new DataView(this.buffer);
    }
    this.used = 0;
  }

  process(inputs) {
    if (!this.capturing) return true;
    const channels = inputs[0];
    if (!channels || !channels.length) return true;
    const frames = channels[0].length;
    const ratio = sampleRate / 16000;
    for (let frame = 0; frame < frames; frame++) {
      let value = 0;
      for (let channel = 0; channel < channels.length; channel++) value += channels[channel][frame];
      value /= channels.length;
      this.energy += value * value;
      this.levelSamples++;
      // Integrate each source sample across output windows. Fractional windows
      // preserve timing at 44.1 kHz; averaging also limits downsampling aliasing.
      let remaining = 1;
      while (remaining > 0) {
        const portion = Math.min(remaining, ratio - this.windowFilled);
        this.integral += value * portion;
        this.windowFilled += portion;
        remaining -= portion;
        if (this.windowFilled >= ratio - 1e-9) {
          const sample = Math.max(-1, Math.min(1, this.integral / ratio));
          this.view.setInt16(this.used++ * 2, Math.round(sample * (sample < 0 ? 32768 : 32767)), true);
          if (this.used === CHUNK) this.flush(currentTime + (frame + 1) / sampleRate);
          this.integral = 0;
          this.windowFilled = 0;
        }
      }
    }
    if (this.levelSamples >= sampleRate / 10) {
      this.port.postMessage({type: 'level', level: Math.sqrt(this.energy / this.levelSamples)});
      this.energy = 0;
      this.levelSamples = 0;
    }
    return true;
  }
}
registerProcessor('rolodex-pcm', RolodexPCMProcessor);
