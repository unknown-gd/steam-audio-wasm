// Node smoke test: exercises the built module end-to-end (scene → simulate → render).
//   node test/smoke.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  createSteamAudioWorld,
  instantiateSteamAudio,
  loadSteamAudioWorld,
  Materials,
  paramsOcclusion,
  PARAM_HEADER,
  PARAM_STRIDE,
  ReverbMode,
} from '../js/steam-audio.js';

const FRAME = 256;
const SR = 48000;

function rms(a) {
  let s = 0;
  for (const v of a) s += v * v;
  return Math.sqrt(s / a.length);
}

function allFinite(a) {
  for (const v of a) if (!Number.isFinite(v)) return false;
  return true;
}

function noise(n, seed = 1) {
  const out = new Float32Array(n);
  let x = seed;
  for (let i = 0; i < n; i++) {
    x = (x * 1664525 + 1013904223) >>> 0;
    out[i] = (x / 2 ** 32) * 2 - 1;
  }
  return out;
}

// --- Simulating world ---
const world = await loadSteamAudioWorld({ sampleRate: SR, frameSize: FRAME, maxSources: 2 });
assert.equal(world.version, '4.8.1');
assert.equal(world.frameSize, FRAME);

world.addBox([-6, 0, -4.5], [6, 3.2, 4.5], Materials.plaster, true); // room shell
world.addBox([-0.1, 0, -4.5], [0.1, 3.2, 4.5], Materials.shell, false); // full partition
world.commitScene();
const clear = world.addSource(-3, 1.4, 2); // same side as listener
const hidden = world.addSource(3, 1.4, 0); // behind the partition
world.setListener([-3, 1.6, -2], [0, 0, 1], [0, 1, 0]);
world.simulate(true);

assert.ok(world.getOcclusion(clear) > 0.9, `clear source occlusion ${world.getOcclusion(clear)}`);
assert.ok(world.getOcclusion(hidden) < 0.1, `hidden source occlusion ${world.getOcclusion(hidden)}`);

// maxSources is enforced with a readable error (C++ exception → JS Error)
assert.throws(() => world.addSource(0, 1, 0), /maxSources/);
assert.throws(() => world.getOcclusion(42), /invalid source id/);

// Render: non-silent, finite, reverb tail continues after input stops
let energy = 0;
for (let f = 0; f < 20; f++) {
  const out = world.process(clear, noise(FRAME, f + 1));
  assert.ok(allFinite(out), 'non-finite output');
  energy += rms(out);
}
assert.ok(energy > 0.01, `output too quiet: ${energy}`);
const tail = world.process(clear, new Float32Array(FRAME));
assert.ok(rms(tail) > 0, 'expected a reverb tail');

// Zero-copy path
world.input.set(noise(FRAME, 99));
const [L, R] = world.processPlanar(clear);
assert.equal(L.length, FRAME);
assert.ok(allFinite(L) && allFinite(R));

// Reset drops the reverb tail. Steam Audio's effect resets leave ~2 frames of internal
// (binaural/direct) buffering at around -80 dB, so check the level rather than exact zero.
const beforeReset = rms(world.process(clear, new Float32Array(FRAME)));
world.resetSource(clear);
const afterReset = rms(world.process(clear, new Float32Array(FRAME)));
assert.ok(afterReset < 1e-3 && afterReset < beforeReset, `tail after reset: ${afterReset}`);
// + the allpass decorrelator smearing that leak for a few ms
for (let f = 0; f < 6; f++) world.process(clear, new Float32Array(FRAME));
const settled = rms(world.process(clear, new Float32Array(FRAME)));
assert.ok(settled < 1e-6, `not silent after reset: ${settled}`);

// --- Params handoff to an effects-only world (Worker → AudioWorklet pattern) ---
const packet = world.exportParams();
assert.equal(packet.length, PARAM_HEADER + 2 * PARAM_STRIDE);
assert.ok(paramsOcclusion(packet, hidden) < 0.1);

const wasmModule = await WebAssembly.compile(
  await readFile(new URL('../dist/steam_audio.wasm', import.meta.url)),
);
const { default: factory } = await import('../dist/steam_audio.js');
const Module = await instantiateSteamAudio(factory, { wasmModule });
const renderer = createSteamAudioWorld(Module, {
  sampleRate: SR,
  frameSize: FRAME,
  maxSources: 2,
  enableSimulation: false,
});
assert.equal(renderer.simulationEnabled, false);
renderer.addSource(0, 0, 0);
renderer.addSource(0, 0, 0);
renderer.importParams(packet);
assert.throws(() => renderer.simulate(true), /simulation is disabled/);
const rendered = renderer.process(hidden, noise(FRAME, 7));
assert.ok(allFinite(rendered));

// Tuning round-trip
renderer.setTuning({ distanceFloor: 0.25 });
assert.ok(Math.abs(renderer.getTuning().distanceFloor - 0.25) < 1e-6);

// Errors surface as JS exceptions, removal invalidates ids, slots are reused
assert.throws(() => world.process(1234), /invalid source id 1234/);
assert.throws(() => renderer.addSource(0, 0, 0), /maxSources/); // renderer: 2 of 2
renderer.removeSource(hidden);
assert.throws(() => renderer.process(hidden, new Float32Array(FRAME)), /invalid source id/);
const reused = renderer.addSource(0, 0, 0);
assert.equal(reused & 0xffff, hidden & 0xffff);
assert.notEqual(reused, hidden);

// Listener-centric reverb: sources send, processReverbPlanar() renders the shared tail
const room = await loadSteamAudioWorld({ sampleRate: SR, frameSize: FRAME, maxSources: 2,
  numRays: 256, numBounces: 4, reverbMode: ReverbMode.listener });
assert.equal(room.reverbMode, ReverbMode.listener);
room.addBox([-6, 0, -4.5], [6, 3.2, 4.5], Materials.plaster, true);
room.commitScene();
const talker = room.addSource(-3, 1.4, 2);
room.setSourcePose(talker, [-3, 1.4, 2], [1, 0, 0]);
room.setListener([0, 1.6, 0], [0, 0, -1]);
room.simulate(true);
let wet = 0;
for (let f = 0; f < 30; f++) {
  room.process(talker, f < 8 ? noise(FRAME, f + 50) : new Float32Array(FRAME));
  const [rl, rr] = room.processReverbPlanar();
  if (f >= 8) wet += rms(rl) + rms(rr);
}
assert.ok(wet > 0.01, `shared reverb tail: ${wet}`);
// render(): sources read their own inputs, one call per frame
room.sourceInput(talker).set(noise(FRAME, 77));
const [ml, mr] = room.render();
assert.ok(rms(ml) > 0 && allFinite(mr), 'render mix');
room.setSourceGain(talker, 0.5);
room.simulate(true, 1);
const rec = new Float32Array(12);
rec.set([talker, -2, 1.4, 2, 1, 0, 0, 0, 1, 0, 1, 1]);
assert.equal(room.updateSources(rec), 1);
room.setReverbMode(ReverbMode.off);
room.destroy();

world.destroy();
world.destroy(); // idempotent
renderer.destroy();
console.log('smoke ok');
