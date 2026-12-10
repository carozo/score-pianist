// Microphone listener: loudness (dBFS) + YIN pitch/clarity, one frame per call to read().

export class VoiceListener {
  constructor(ctx) {
    this.ctx = ctx;
    this.stream = null;
    this.buf = null;
  }

  async start({ deviceId, echoCancellation = true } = {}) {
    this.stop();
    // Auto-gain and noise suppression would flatten the very dynamics we want to measure.
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: deviceId ? { exact: deviceId } : undefined,
        echoCancellation, autoGainControl: false, noiseSuppression: false, channelCount: 1,
      },
    });
    this.src = this.ctx.createMediaStreamSource(this.stream);
    this.hp = this.ctx.createBiquadFilter(); // remove rumble / handling noise
    this.hp.type = "highpass"; this.hp.frequency.value = 80;
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.src.connect(this.hp).connect(this.analyser);
    this.buf = new Float32Array(this.analyser.fftSize);
    // pitch at half the sample rate: 4× less work on the main thread, still exact for the singing range
    this.decim = this.ctx.sampleRate > 32000 ? 2 : 1;
    this.small = new Float32Array(this.analyser.fftSize / this.decim);
    this.yin = new Yin(this.ctx.sampleRate / this.decim);
  }

  stop() {
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    this.src?.disconnect();
    this.stream = null; this.analyser = null;
  }

  get active() { return !!this.analyser; }

  read() {
    if (!this.analyser) return null;
    this.analyser.getFloatTimeDomainData(this.buf);
    let sum = 0;
    for (let i = 0; i < this.buf.length; i++) sum += this.buf[i] * this.buf[i];
    const rms = Math.sqrt(sum / this.buf.length);
    const db = 20 * Math.log10(rms + 1e-9);
    let x = this.buf;
    if (this.decim === 2) {
      const s = this.small, b = this.buf;
      for (let i = 0; i < s.length; i++) s[i] = 0.5 * (b[2 * i] + b[2 * i + 1]);
      x = s;
    }
    const { freq, clarity } = db > -65 ? this.yin.detect(x) : { freq: 0, clarity: 0 };
    return { db, freq, clarity };
  }

  static async devices() {
    try { return (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audioinput"); }
    catch { return []; }
  }
}

// YIN (de Cheveigné & Kawahara 2002), restricted to the singing range.
export class Yin {
  constructor(sampleRate, { minHz = 65, maxHz = 1200, threshold = 0.15 } = {}) {
    this.sr = sampleRate;
    this.tauMin = Math.floor(sampleRate / maxHz);
    this.tauMax = Math.ceil(sampleRate / minHz);
    this.threshold = threshold;
    this.d = new Float32Array(this.tauMax + 1);
  }

  detect(x) {
    const W = Math.min(x.length - this.tauMax - 1, 512);
    if (W < 64) return { freq: 0, clarity: 0 };
    const d = this.d;
    d[0] = 1;
    let running = 0;
    for (let tau = 1; tau <= this.tauMax; tau++) {
      let s = 0;
      for (let i = 0; i < W; i++) { const v = x[i] - x[i + tau]; s += v * v; }
      running += s;
      d[tau] = running > 0 ? (s * tau) / running : 1; // cumulative mean normalized difference
    }
    let tau = -1;
    for (let t = this.tauMin; t <= this.tauMax; t++) {
      if (d[t] < this.threshold) {
        while (t + 1 <= this.tauMax && d[t + 1] < d[t]) t++;
        tau = t; break;
      }
    }
    if (tau < 0) { // no dip under threshold: take global min, but report low clarity
      let best = this.tauMin;
      for (let t = this.tauMin; t <= this.tauMax; t++) if (d[t] < d[best]) best = t;
      tau = best;
    }
    const a = d[tau - 1] ?? d[tau], b = d[tau], c = d[tau + 1] ?? d[tau];
    const shift = (a - c) / (2 * (a - 2 * b + c) || 1);
    const refined = tau + (Math.abs(shift) < 1 ? shift : 0);
    return { freq: this.sr / refined, clarity: Math.max(0, Math.min(1, 1 - b)) };
  }
}
