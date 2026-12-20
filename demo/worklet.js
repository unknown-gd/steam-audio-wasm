// AudioWorklet renderer: effects-only Steam Audio world (no scene / ray tracing here).
// Parameters arrive from sim-worker.js over a MessagePort; gain ramps
// and mixing all happen on the audio thread, so main-thread jank no longer causes dropouts.
//
// Worklets cannot fetch or use dynamic import(), so the factory is imported statically and
// the compiled WebAssembly.Module comes from the main thread via processorOptions.
import createSteamAudioModule from '../dist/steam_audio.js';
import { createDemoWorld } from './audio.js';
import { instantiateSteamAudio } from '../js/steam-audio.js';

const RAMP_SECONDS = 0.06; // doorway fade

class SteamAudioRenderer extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = options.processorOptions;
    this.numSources = opts.numSources;
    this.frameSize = opts.frameSize;
    this.world = null;
    this.fadingOut = new Uint8Array(this.numSources);
    this.gain = new Float32Array(this.numSources); // current
    this.target = new Float32Array(this.numSources);
    this.rampStep = this.frameSize / (RAMP_SECONDS * sampleRate);
    this.pendingParams = null;
    this.warnedSize = false;

    this.port.onmessage = (ev) => this.onMessage(ev.data);

    instantiateSteamAudio(createSteamAudioModule, { wasmModule: opts.wasmModule })
      .then((Module) => {
        const world = createDemoWorld(Module, {
          sampleRate,
          frameSize: this.frameSize,
          maxSources: this.numSources,
          enableSimulation: false,
          reflectionDuration: opts.reflectionDuration,
          tuning: opts.tuning,
        });
        for (let i = 0; i < this.numSources; i++) world.addSource(0, 0, 0);
        // Prime the native gain ramps at silence before the first samples.
        for (let i = 0; i < this.numSources; i++) world.setSourceGain(i, 0);
        world.render();
        for (let i = 0; i < this.numSources; i++) world.setSourceActive(i, false);
        this.world = world;
        this.port.postMessage({ type: 'ready', version: world.version });
      })
      .catch((e) => this.port.postMessage({ type: 'error', message: String(e?.message ?? e) }));
  }

  onMessage(msg) {
    switch (msg.type) {
      case 'paramsPort':
        msg.port.onmessage = (ev) => {
          this.pendingParams = ev.data;
        };
        break;
      case 'levels':
        this.target.set(msg.gains);
        break;
      case 'tuning':
        this.world?.setTuning(msg.tuning);
        break;
    }
  }

  process(inputs, outputs) {
    const out = outputs[0];
    const outL = out[0];
    const outR = out[1] ?? out[0];
    outL.fill(0);
    outR.fill(0);
    const world = this.world;
    if (!world) return true;
    if (this.pendingParams) {
      world.importParams(this.pendingParams);
      this.pendingParams = null;
      this.hasPose = true;
    }
    if (!this.hasPose) return true;
    if (outL.length !== this.frameSize) {
      if (!this.warnedSize) {
        this.warnedSize = true;
        this.port.postMessage({ type: 'error', message: `render quantum ${outL.length} ≠ ${this.frameSize}` });
      }
      return true;
    }

    for (let s = 0; s < this.numSources; s++) {
      const from = this.gain[s];
      const to = this.target[s];
      if (from === 0 && to === 0) continue;
      if (from === 0) {
        // Resuming after a mute: drop stale tails and smoothing state first.
        world.resetSource(s);
        world.setSourceActive(s, true);
      }
      const next = to > from ? Math.min(to, from + this.rampStep) : Math.max(to, from - this.rampStep);
      this.gain[s] = next;
      this.fadingOut[s] = next === 0;

      const input = inputs[s][0];
      const dst = world.sourceInput(s);
      if (input) dst.set(input);
      else dst.fill(0);
      world.setSourceGain(s, next);
    }

    const [left, right] = world.render();
    for (let s = 0; s < this.numSources; s++) {
      if (this.fadingOut[s]) {
        world.setSourceActive(s, false);
        this.fadingOut[s] = false;
      }
    }

    // Gentle soft clip for summed sources.
    for (let i = 0; i < outL.length; i++) {
      outL[i] = Math.tanh(left[i] * 1.15);
      outR[i] = Math.tanh(right[i] * 1.15);
    }
    return true;
  }
}

registerProcessor('steam-audio-renderer', SteamAudioRenderer);
