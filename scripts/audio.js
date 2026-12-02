const DEFAULT_MODULE = 'aerial-pool';
const impacts = {
  cue: { spacing: 0, duration: 0.13, modes: [[180, 0.50, 0.026], [650, 0.32, 0.016], [2200, 0.24, 0.006]], noise: 0.25, noiseDecay: 0.003 },
  ball: { spacing: 28, duration: 0.10, modes: [[900, 0.17, 0.012], [2800, 0.48, 0.011], [4900, 0.35, 0.006], [7500, 0.20, 0.004]], noise: 0.12, noiseDecay: 0.002 },
  rail: { spacing: 65, duration: 0.16, modes: [[96, 0.55, 0.030], [174, 0.34, 0.022], [350, 0.12, 0.016]], noise: 0.16, noiseDecay: 0.026 },
  pocket: { spacing: 45, duration: 0.34, modes: [[122, 0.52, 0.034], [244, 0.32, 0.023], [570, 0.19, 0.016]], noise: 0.21, noiseDecay: 0.018, hits: [[0, 1], [0.095, 0.42], [0.17, 0.22]] },
  chalk: { duration: 0.086, modes: [], noise: 0.78, noiseDecay: 0.016 }
};
const assetPaths = moduleId => Object.fromEntries(['cue', 'ball', 'rail', 'pocket'].map(type => [type, `modules/${moduleId}/sounds/${type}.wav`]));
export const SOUND_ASSETS = Object.freeze(assetPaths(DEFAULT_MODULE));

const TAU = Math.PI * 2;
const finite = (value, fallback) => Number.isFinite(value) ? value : fallback;
const unit = value => Math.max(0, Math.min(1, value));
const clock = () => globalThis.performance?.now?.() ?? Date.now();
const running = context => context && (context.state === 'running' || context.state == null);
const noLoad = Promise.resolve();
const uiNotes = {
  turn: [[523.25, 0, 0.15, 0.22], [659.25, 0.075, 0.18, 0.18]],
  win: [[392, 0, 0.20, 0.23], [493.88, 0.075, 0.19, 0.20], [587.33, 0.15, 0.24, 0.18], [783.99, 0.23, 0.27, 0.14]],
  loss: [[440, 0, 0.17, 0.16], [329.63, 0.09, 0.24, 0.14]],
  test: [[659.25, 0.11, 0.21, 0.15]]
};

function makeImpact(context, type) {
  const { duration, modes, noise, noiseDecay, hits = [[0, 1]] } = impacts[type];
  const rate = finite(context.sampleRate, 44100);
  const buffer = context.createBuffer(1, Math.ceil(duration * rate), rate);
  const data = buffer.getChannelData(0);
  let seed = 0x851adc;
  for (const [offset, level] of hits) {
    const first = Math.round(offset * rate);
    let low = 0;
    for (let index = first; index < data.length; index++) {
      const time = (index - first) / rate;
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const white = seed / 0x80000000 - 1;
      low += (white - low) * (type === 'rail' || type === 'chalk' ? 0.18 : 0.36);
      const brush = type === 'ball' ? white - low : low;
      let sample = noise * brush * Math.exp(-time / noiseDecay);
      for (const [frequency, amplitude, decay] of modes) {
        sample += amplitude * Math.sin(TAU * frequency * time) * Math.exp(-time / decay);
      }
      const attack = Math.sin(Math.PI * 0.5 * unit(time / (type === 'chalk' ? 0.006 : 0.00055))) ** 2;
      data[index] += sample * level * attack * 0.60;
    }
  }
  for (let index = 0; index < data.length; index++) {
    data[index] *= Math.sin(Math.PI * 0.5 * unit((data.length - 1 - index) / (rate * 0.018))) ** 2;
  }
  return buffer;
}

export class PoolAudio {
  #context = null;
  #resuming = null;
  #contextUnavailable = false;
  #loading = null;
  #buffers = new Map();
  #procedural = new Map();
  #last = new Map();
  #assets;

  constructor({ moduleId = DEFAULT_MODULE, enabled = true, sfxVolume = 0.8, uiVolume = 0.7, stereoEnabled = true } = {}) {
    this.#assets = moduleId === DEFAULT_MODULE ? SOUND_ASSETS : assetPaths(moduleId);
    this.configure({ enabled, sfxVolume, uiVolume, stereoEnabled });
  }

  configure({ enabled, sfxVolume, uiVolume, stereoEnabled } = {}) {
    this.enabled = enabled === undefined ? this.enabled ?? true : Boolean(enabled);
    this.sfxVolume = unit(finite(sfxVolume, this.sfxVolume ?? 0.8));
    this.uiVolume = unit(finite(uiVolume, this.uiVolume ?? 0.7));
    this.stereoEnabled = stereoEnabled === undefined ? this.stereoEnabled ?? true : Boolean(stereoEnabled);
  }

  #getContext() {
    if (this.#context || this.#contextUnavailable) return this.#context;
    try {
      const Context = globalThis.AudioContext || globalThis.webkitAudioContext
        || globalThis.window?.AudioContext || globalThis.window?.webkitAudioContext;
      if (typeof Context === 'function') this.#context = new Context();
    } catch {
      this.#contextUnavailable = true;
    }
    return this.#context;
  }

  unlock() {
    const context = this.#getContext();
    if (running(context)) return Promise.resolve(context);
    if (!context || context.state === 'closed' || typeof context.resume !== 'function') return Promise.resolve(null);
    if (!this.#resuming) {
      try {
        this.#resuming = Promise.resolve(context.resume())
          .then(() => running(context) ? context : null, () => null)
          .finally(() => { this.#resuming = null; });
      } catch {
        return Promise.resolve(null);
      }
    }
    return this.#resuming;
  }

  preload() {
    if (this.#loading) return this.#loading;
    const context = this.#getContext();
    if (typeof globalThis.fetch !== 'function' || typeof context?.decodeAudioData !== 'function') return noLoad;
    this.#loading = Promise.all(Object.entries(this.#assets).map(async ([type, src]) => {
      try {
        const response = await globalThis.fetch(src);
        if (response.ok === false) return;
        const buffer = await context.decodeAudioData(await response.arrayBuffer());
        if (buffer) this.#buffers.set(type, buffer);
      } catch {
      }
    })).then(() => undefined);
    return this.#loading;
  }

  resetShotDebounce() {
    this.#last.clear();
  }

  #playAsset(type, volume) {
    try {
      globalThis.foundry?.audio?.AudioHelper?.play?.({
        src: this.#assets[type], autoplay: true, volume, loop: false, channel: 'interface'
      })?.catch?.(() => {});
    } catch {
    }
  }

  #playImpact(context, type, { volume, cutoff, pitch = 1, pan = 0.5, delay = 0 }) {
    let buffer = this.#buffers.get(type) ?? this.#procedural.get(type);
    if (!buffer) {
      buffer = makeImpact(context, type);
      this.#procedural.set(type, buffer);
    }
    const source = context.createBufferSource();
    const filter = context.createBiquadFilter();
    const gain = context.createGain();
    source.buffer = buffer;
    source.playbackRate.value = pitch;
    filter.type = 'lowpass';
    filter.frequency.value = Math.min(cutoff, finite(context.sampleRate, 44100) * 0.48);
    if (filter.Q) filter.Q.value = 0.55;
    gain.gain.value = volume;
    source.connect(filter);
    filter.connect(gain);
    if (this.stereoEnabled && typeof context.createStereoPanner === 'function') {
      const panner = context.createStereoPanner();
      panner.pan.value = (unit(finite(pan, 0.5)) * 2 - 1) * 0.65;
      gain.connect(panner);
      panner.connect(context.destination);
    } else {
      gain.connect(context.destination);
    }
    source.start(finite(context.currentTime, 0) + delay);
  }

  playPhysicsEvent(event) {
    if (!this.enabled || this.sfxVolume <= 0 || !event || !Object.hasOwn(SOUND_ASSETS, event.type)) return;
    const { type, pan } = event;
    const jaw = event.jaw ?? (type === 'rail' && (event.kind === 'jaw' || event.kind === 'knuckle'));
    const ticks = clock();
    const previous = this.#last.get(type);
    const timed = Number.isFinite(event.t);
    const spacing = impacts[type].spacing;
    if (spacing && previous) {
      const elapsed = timed && previous.timed ? event.t - previous.time : ticks - previous.ticks;
      if (elapsed < spacing) return;
    }
    this.#last.set(type, { time: event.t, timed, ticks });

    const strength = unit(finite(event.strength, 1));
    const volume = this.sfxVolume * (0.075 + 0.845 * strength ** 0.75) * (jaw ? 0.76 : 1);
    const context = this.#getContext();
    if (!context || context.state === 'closed') {
      this.#playAsset(type, volume);
      return;
    }
    if (!running(context)) {
      void this.unlock();
      this.#playAsset(type, volume);
      return;
    }
    const cutoff = (950 + 11550 * strength ** 0.8) * (jaw ? 0.72 : 1);
    const pitch = jaw ? 0.95 + 0.055 * Math.random() : 0.95 + 0.10 * Math.random();
    try {
      this.#playImpact(context, type, { volume, cutoff, pitch, pan });
    } catch {
      this.#playAsset(type, volume);
    }
  }

  playUI(kind) {
    if (!this.enabled || (kind !== 'test' && this.uiVolume <= 0)) return;
    if (!Object.hasOwn(uiNotes, kind) && !['foul', 'place', 'chalk'].includes(kind)) return;
    const testLevel = Math.max(this.sfxVolume, 0.25);
    const context = this.#getContext();
    if (!context || context.state === 'closed') {
      if (kind === 'test') this.#playAsset('ball', 0.52 * testLevel);
      return;
    }
    const play = () => {
      if (!this.enabled || (kind !== 'test' && this.uiVolume <= 0)) return;
      const level = this.uiVolume;
      try {
        if (kind === 'test') this.#playImpact(context, 'ball', { volume: 0.52 * testLevel, cutoff: 9500 });
        if (kind === 'place') this.#playImpact(context, 'rail', { volume: 0.25 * level, cutoff: 620, pitch: 0.90 });
        if (kind === 'chalk') this.#playImpact(context, 'chalk', { volume: 0.45 * level, cutoff: 2600 });
        if (kind === 'foul') {
          this.#playImpact(context, 'rail', { volume: 0.35 * level, cutoff: 760, pitch: 0.83 });
          this.#playImpact(context, 'rail', { volume: 0.22 * level, cutoff: 600, pitch: 0.72, delay: 0.09 });
        }
        if (kind !== 'test' || level > 0) {
          for (const [frequency, delay, duration, volume] of uiNotes[kind] ?? []) {
            this.#playTone(context, frequency, delay, duration, level * volume);
          }
        }
      } catch {
      }
    };
    if (running(context)) play();
    else void this.unlock().then(resumed => { if (resumed) play(); });
  }

  #playTone(context, frequency, delay, duration, volume) {
    const from = finite(context.currentTime, 0) + delay;
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = 'sine';
    oscillator.frequency.value = frequency;
    gain.gain.setValueAtTime(0, from);
    gain.gain.linearRampToValueAtTime(volume, from + 0.008);
    gain.gain.exponentialRampToValueAtTime(Math.max(volume * 0.025, 0.000001), from + duration * 0.86);
    gain.gain.linearRampToValueAtTime(0, from + duration);
    oscillator.connect(gain);
    gain.connect(context.destination);
    oscillator.start(from);
    oscillator.stop(from + duration);
  }
}
