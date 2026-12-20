// Exercise the demo's split simulation and DSP with a real WASM module.
import assert from 'node:assert/strict';
import { loadSteamAudioModule, Materials } from '../js/steam-audio.js';
import { createDemoWorld } from '../demo/audio.js';

const wasm = await loadSteamAudioModule();
const config = { sampleRate: 48000, frameSize: 128, maxSources: 2 };
const sim = createDemoWorld(wasm, config);
const dsp = createDemoWorld(wasm, { ...config, enableSimulation: false });
sim.addBox([-5, 0, -5], [5, 4, 5], Materials.plaster, true);
sim.setListener([0, 1.7, 0], [0, 0, -1]);
for (const x of [-2, 2]) {
  sim.addSource(x, 1.5, 0);
  dsp.addSource(0, 0, 0);
}
sim.simulate(true);
assert.equal(dsp.importParams(sim.exportParams()), 2);
for (let frame = 0; frame < 32; frame++) {
  for (const id of [0, 1]) {
    const input = dsp.sourceInput(id);
    for (let i = 0; i < input.length; i++) input[i] = Math.sin(i * (id + 1) * 0.1);
  }
  dsp.render();
}
// Leaving a room silences the emitters but the room should keep ringing.
for (const id of [0, 1]) dsp.setSourceActive(id, false);
const energy = [0, 0];
for (let frame = 0; frame < 50; frame++) {
  dsp.render().forEach((channel, ear) => {
    for (const sample of channel) energy[ear] += sample * sample;
  });
}
assert.ok(energy.every(e => Number.isFinite(e) && e > 0.001), `room tail: ${energy}`);
dsp.destroy();
sim.destroy();
