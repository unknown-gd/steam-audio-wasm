// Node smoke test of the GMod build (C ABI, no Emscripten glue):
//   node test/smoke-gmod.mjs [dist/gmod/steam_audio_gmod.wasm]
// Imports are the same stubs a host without WASI has to provide.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const FRAME = 256;
const SR = 48000;
const path = process.argv[2] ?? new URL('../dist/gmod/steam_audio_gmod.wasm', import.meta.url);

const imports = {
  env: { emscripten_notify_memory_growth() {} },
  wasi_snapshot_preview1: {
    clock_time_get: () => 0,
    fd_write: () => 8, // EBADF
    fd_read: () => 8,
    fd_close: () => 8,
    fd_seek: () => 8,
  },
};

const { instance } = await WebAssembly.instantiate(await readFile(path), imports);
const sa = instance.exports;
sa._initialize();

const world = sa.sa_create(SR, FRAME, 2, 1, 1);
assert.ok(world > 0, 'sa_create');
assert.equal(sa.sa_frame_size(world), FRAME);
assert.equal(sa.sa_sample_rate(world), SR);

// room shell + full partition (Materials.plaster / Materials.shell-like values)
assert.equal(sa.sa_add_box(world, -6, 0, -4.5, 6, 3.2, 4.5, 0.1, 0.1, 0.1, 0.05, 0.1, 0.1, 0.1, 1), 0);
assert.equal(sa.sa_add_box(world, -0.1, 0, -4.5, 0.1, 3.2, 4.5, 0.1, 0.1, 0.1, 0.05, 0, 0, 0, 0), 0);
assert.equal(sa.sa_commit_scene(world), 0);

const clear = sa.sa_add_source(world, -3, 1.4, 2);
const hidden = sa.sa_add_source(world, 3, 1.4, 0);
assert.equal(sa.sa_num_sources(world), 2);
assert.equal(sa.sa_set_listener(world, -3, 1.6, -2, 0, 0, 1, 0, 1, 0), 0);
assert.equal(sa.sa_simulate(world, 1), 0);

assert.ok(sa.sa_get_occlusion(world, clear) > 0.9, 'clear source is not occluded');
assert.ok(sa.sa_get_occlusion(world, hidden) < 0.1, 'hidden source is occluded');

const input = new Float32Array(sa.memory.buffer, sa.sa_input(world), FRAME);
for (let i = 0; i < FRAME; i++) input[i] = Math.sin(i / 5);
assert.equal(sa.sa_process(world, clear), 0);

const output = new Float32Array(sa.memory.buffer, sa.sa_output(world), 2 * FRAME);
let energy = 0;
for (const v of output) {
  assert.ok(Number.isFinite(v), 'finite output');
  energy += v * v;
}
assert.ok(energy > 0, 'non-silent output');
const rms = Math.sqrt(energy / output.length); // views detach once memory grows

// Tuning round trip (flat float array, see steam_audio_capi.cpp)
const tuningSize = sa.sa_tuning_size();
assert.equal(tuningSize, 21);
const tuningPtr = sa.malloc(tuningSize * 4);
assert.equal(sa.sa_get_tuning(world, tuningPtr), tuningSize);
const tuning = new Float32Array(sa.memory.buffer, tuningPtr, tuningSize);
assert.equal(tuning[8], 1); // reflectionsGain
assert.equal(tuning[19], 0); // reverbTimeMax
tuning[8] = 0.25;
tuning[17] = 1; // reflectionsFollowOcclusion
tuning[19] = 1.5;
assert.equal(sa.sa_set_tuning(world, tuningPtr, tuningSize), 0);
new Float32Array(sa.memory.buffer, tuningPtr, tuningSize).fill(-1);
sa.sa_get_tuning(world, tuningPtr);
const back = new Float32Array(sa.memory.buffer, tuningPtr, tuningSize);
assert.deepEqual([back[8], back[17], back[19]], [0.25, 1, 1.5]);
assert.equal(sa.sa_process(world, hidden), 0); // occluded source renders with the new tuning
sa.free(tuningPtr);

// normalizeDistance: minDistance becomes a reference distance (full level inside it)
const distWorld = sa.sa_create(SR, FRAME, 1, 1, 0);
const far = sa.sa_add_source(distWorld, 0, 1.6, -4); // 4 m in front
sa.sa_set_listener(distWorld, 0, 1.6, 0, 0, 0, -1, 0, 1, 0);
const level = (normalize, minDistance) => {
  const p = sa.malloc(sa.sa_tuning_size() * 4);
  sa.sa_get_tuning(distWorld, p);
  const t = new Float32Array(sa.memory.buffer, p, sa.sa_tuning_size());
  t[0] = minDistance; t[14] = 0; t[15] = 0; t[20] = normalize; // no smoothing
  sa.sa_set_tuning(distWorld, p, t.length);
  sa.free(p);
  sa.sa_simulate(distWorld, 0);
  sa.sa_reset_source(distWorld, far);
  let e = 0;
  for (let k = 0; k < 4; k++) {
    const inp = new Float32Array(sa.memory.buffer, sa.sa_input(distWorld), FRAME);
    for (let i = 0; i < FRAME; i++) inp[i] = Math.sin(i / 5);
    sa.sa_process(distWorld, far);
    if (k < 2) continue;
    for (const v of new Float32Array(sa.memory.buffer, sa.sa_output(distWorld), 2 * FRAME)) e += v * v;
  }
  return Math.sqrt(e);
};
const plain = level(0, 1), normalized = level(1, 8), capped = level(0, 8);
assert.ok(normalized > plain * 2, `normalized (min 8 m) ${normalized} louder than plain 1/4 m ${plain}`);
assert.ok(capped < plain, `unnormalized minDistance 8 m ${capped} quieter than 1/4 m ${plain}`);
sa.sa_free(distWorld);

sa.sa_free(world);

// Same scene, partition as a triangle mesh (sa_add_mesh) instead of a box
const meshWorld = sa.sa_create(SR, FRAME, 2, 1, 0);
assert.equal(sa.sa_add_box(meshWorld, -6, 0, -4.5, 6, 3.2, 4.5, 0.1, 0.1, 0.1, 0.05, 0.1, 0.1, 0.1, 1), 0);
const quad = new Float32Array([0, 0, -4.5, 0, 3.2, -4.5, 0, 3.2, 4.5, 0, 0, 4.5]);
const tris = new Int32Array([0, 1, 2, 0, 2, 3]);
const matIdx = new Int32Array([0, 0]);
const mats = new Float32Array([0.1, 0.1, 0.1, 0.05, 0, 0, 0]);
const bytes = quad.byteLength + tris.byteLength + matIdx.byteLength + mats.byteLength;
const ptr = sa.malloc(bytes);
let off = ptr;
for (const arr of [quad, tris, matIdx, mats]) {
  new Uint8Array(sa.memory.buffer, off, arr.byteLength).set(new Uint8Array(arr.buffer));
  off += arr.byteLength;
}
assert.equal(sa.sa_add_mesh(meshWorld, ptr, 4, ptr + quad.byteLength, 2,
  ptr + quad.byteLength + tris.byteLength, ptr + quad.byteLength + tris.byteLength + matIdx.byteLength, 1), 0);
sa.free(ptr);
assert.equal(sa.sa_commit_scene(meshWorld), 0);
const meshClear = sa.sa_add_source(meshWorld, -3, 1.4, 2);
const meshHidden = sa.sa_add_source(meshWorld, 3, 1.4, 0);
sa.sa_set_listener(meshWorld, -3, 1.6, -2, 0, 0, 1, 0, 1, 0);
assert.equal(sa.sa_simulate(meshWorld, 0), 0);
assert.ok(sa.sa_get_occlusion(meshWorld, meshClear) > 0.9, 'mesh: clear source is not occluded');
assert.ok(sa.sa_get_occlusion(meshWorld, meshHidden) < 0.1, 'mesh: hidden source is occluded');
sa.sa_free(meshWorld);

// --- ABI 2: errors instead of traps ---
const errorText = () => new TextDecoder().decode(
  new Uint8Array(sa.memory.buffer, sa.sa_last_error(), sa.sa_last_error_length()));
assert.equal(sa.sa_abi_version(), 2);
assert.equal(sa.sa_process(0, 0), -1, 'null world');
assert.match(errorText(), /null world/);

const abi = sa.sa_create(SR, FRAME, 2, 1, 1);
assert.equal(sa.sa_process(abi, 5), -1, 'unknown id');
assert.match(errorText(), /invalid source id 5/);
assert.ok(Number.isNaN(sa.sa_get_occlusion(abi, 9)), 'occlusion of an unknown id');
assert.equal(sa.sa_add_source(abi, NaN, 0, 0), -1, 'NaN position');
assert.equal(sa.sa_set_listener(abi, 0, Infinity, 0, 0, 0, -1, 0, 1, 0), -1, 'infinite listener');
const a = sa.sa_add_source(abi, 1, 1.6, 0);
const b = sa.sa_add_source(abi, -1, 1.6, 0);
assert.deepEqual([a, b], [0, 1], 'fresh slots keep the old ids');
assert.equal(sa.sa_add_source(abi, 0, 0, 0), -1, 'maxSources reached');
assert.match(errorText(), /maxSources \(2\) reached/);
assert.equal(sa.sa_set_source_position(abi, a, 2, 1.6, 0), 0);
assert.equal(sa.sa_set_source_pose(abi, a, 2, 1.6, 0, 1, 0, 0, 0, 1, 0), 0);

// removal + slot reuse with a new generation
assert.equal(sa.sa_remove_source(abi, a), 0);
assert.equal(sa.sa_num_sources(abi), 1);
assert.equal(sa.sa_remove_source(abi, a), -1, 'double remove');
const c = sa.sa_add_source(abi, 0, 1.6, -2);
assert.equal(c & 0xffff, a, 'slot reused');
assert.notEqual(c, a, 'new generation');
assert.equal(sa.sa_process(abi, a), -1, 'stale id');
assert.equal(sa.sa_process(abi, c), 0);
assert.equal(sa.sa_simulate(abi, 1), 0);
assert.equal(sa.sa_is_source_active(abi, c), 1);
assert.equal(sa.sa_is_source_active(abi, a), -1);
assert.equal(sa.sa_set_reverb_mode(abi, 7), -1, 'unknown reverb mode');
sa.sa_free(abi);

// sa_create_ex: flat config, bad values fail instead of trapping
const configSize = sa.sa_config_size();
assert.equal(configSize, 12);
const cfgPtr = sa.malloc(configSize * 4);
const writeConfig = (values) => {
  sa.sa_default_config(cfgPtr);
  const cfg = new Float32Array(sa.memory.buffer, cfgPtr, configSize);
  Object.entries(values).forEach(([k, v]) => { cfg[k] = v; });
};
writeConfig({ 2: 0 });
assert.equal(sa.sa_create_ex(cfgPtr, configSize), 0, 'maxSources 0');
assert.match(errorText(), /maxSources/);
writeConfig({ 0: SR, 1: FRAME, 2: 4, 6: 256, 7: 4, 11: 1 }); // listener reverb, cheap rays
const ex = sa.sa_create_ex(cfgPtr, configSize);
assert.ok(ex > 0, 'sa_create_ex');
assert.equal(sa.sa_reverb_mode(ex), 1);
assert.equal(sa.sa_max_sources(ex), 4);
sa.free(cfgPtr);

// --- Listener-centric reverb in a closed room ---
assert.equal(sa.sa_add_box(ex, -6, 0, -4.5, 6, 3.2, 4.5, 0.1, 0.1, 0.1, 0.05, 0.1, 0.1, 0.1, 1), 0);
const s1 = sa.sa_add_source(ex, -3, 1.4, 2);
const s2 = sa.sa_add_source(ex, 3, 1.4, -2);
sa.sa_set_listener(ex, 0, 1.6, 0, 0, 0, -1, 0, 1, 0);
assert.equal(sa.sa_simulate(ex, 1), 0);

const frameEnergy = (w, fill) => {
  const inp = new Float32Array(sa.memory.buffer, sa.sa_input(w), FRAME);
  fill(inp);
};
const stereoStats = (w) => {
  const out = new Float32Array(sa.memory.buffer, sa.sa_output(w), 2 * FRAME);
  let l = 0, r = 0, diff = 0;
  for (let i = 0; i < FRAME; i++) {
    l += out[2 * i] ** 2; r += out[2 * i + 1] ** 2; diff += (out[2 * i] - out[2 * i + 1]) ** 2;
  }
  return { l, r, diff };
};
let seed = 1;
const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
let reverbL = 0, reverbR = 0, reverbDiff = 0;
for (let f = 0; f < 40; f++) {
  for (const id of [s1, s2]) {
    frameEnergy(ex, (inp) => { for (let i = 0; i < FRAME; i++) inp[i] = f < 10 ? rand() * 0.3 : 0; });
    assert.equal(sa.sa_process(ex, id), 0);
  }
  assert.equal(sa.sa_process_reverb(ex), 0);
  if (f >= 10) {
    const st = stereoStats(ex);
    reverbL += st.l; reverbR += st.r; reverbDiff += st.diff;
  }
}
assert.ok(reverbL > 1e-4 && reverbR > 1e-4, `listener reverb tail (${reverbL}, ${reverbR})`);
const balanceDb = 10 * Math.log10(reverbL / reverbR);
assert.ok(Math.abs(balanceDb) < 1.5, `reverb tail centered: ${balanceDb.toFixed(2)} dB`);
assert.ok(reverbDiff > 0.2 * (reverbL + reverbR), 'width 1: decorrelated ears');
console.log(`listener reverb: L/R ${balanceDb.toFixed(2)} dB, side/total ${(reverbDiff / (reverbL + reverbR)).toFixed(2)}`);

// width 0 → identical ears
const tunePtr = sa.malloc(sa.sa_tuning_size() * 4);
sa.sa_get_tuning(ex, tunePtr);
new Float32Array(sa.memory.buffer, tunePtr, sa.sa_tuning_size())[13] = 0;
assert.equal(sa.sa_set_tuning(ex, tunePtr, sa.sa_tuning_size()), 0);
frameEnergy(ex, (inp) => { for (let i = 0; i < FRAME; i++) inp[i] = rand(); });
sa.sa_process(ex, s1);
sa.sa_process_reverb(ex);
assert.equal(stereoStats(ex).diff, 0, 'width 0: mono reverb');
new Float32Array(sa.memory.buffer, tunePtr, 1)[0] = NaN;
assert.equal(sa.sa_set_tuning(ex, tunePtr, 1), -1, 'NaN tuning');
sa.free(tunePtr);

// --- Params packet abi 2, matched by id after removal / reuse ---
assert.equal(sa.sa_remove_source(ex, s1), 0);
const s3 = sa.sa_add_source(ex, -3, 1.4, 2);
assert.equal(sa.sa_simulate(ex, 1), 0);
assert.equal(sa.sa_params_size(ex), sa.sa_params_header_size() + 2 * sa.sa_params_stride());
assert.equal(sa.sa_params_capacity(ex), sa.sa_params_header_size() + 4 * sa.sa_params_stride());
const packetPtr = sa.malloc(sa.sa_params_capacity(ex) * 4);
const packetLen = sa.sa_export_params(ex, packetPtr);
const packet = new Float32Array(sa.memory.buffer, packetPtr, packetLen).slice();
assert.equal(packet[0], 2);
assert.equal(packet[1], 2);
assert.ok(packet[11] > 0, 'listener reverb times in the header');

{
  const p = sa.malloc(configSize * 4);
  sa.sa_default_config(p);
  const cfg = new Float32Array(sa.memory.buffer, p, configSize);
  cfg[0] = SR; cfg[1] = FRAME; cfg[2] = 4; cfg[3] = 0; cfg[11] = 1;
  const renderer = sa.sa_create_ex(p, configSize);
  sa.free(p);
  assert.ok(renderer > 0, 'renderer');
  // same add / remove sequence → same ids
  const r1 = sa.sa_add_source(renderer, 0, 0, 0);
  sa.sa_add_source(renderer, 0, 0, 0);
  sa.sa_remove_source(renderer, r1);
  const r3 = sa.sa_add_source(renderer, 0, 0, 0);
  assert.equal(r3, s3, 'mirrored ids');
  const inPtr = sa.malloc(packet.byteLength);
  new Float32Array(sa.memory.buffer, inPtr, packet.length).set(packet);
  assert.equal(sa.sa_import_params(renderer, inPtr, packet.length), 2);
  assert.equal(sa.sa_get_occlusion(renderer, s3), sa.sa_get_occlusion(ex, s3));
  new Float32Array(sa.memory.buffer, inPtr, 1)[0] = 1; // old abi
  assert.equal(sa.sa_import_params(renderer, inPtr, packet.length), -1);
  assert.match(errorText(), /packet abi 1/);
  assert.equal(sa.sa_import_params(renderer, inPtr, 3), -1, 'short packet');
  assert.equal(sa.sa_simulate(renderer, 1), -1, 'renderer has no simulation');
  sa.free(inPtr);
  sa.sa_free(renderer);
}
sa.free(packetPtr);

// switching modes: per source → its own tail in sa_process, the shared one goes silent
assert.equal(sa.sa_set_reverb_mode(ex, 2), 0);
assert.equal(sa.sa_simulate(ex, 1), 0);
sa.sa_process_reverb(ex);
const silent = stereoStats(ex);
assert.equal(silent.l + silent.r, 0, 'no shared reverb in source mode');
assert.equal(sa.sa_set_reverb_mode(ex, 0), 0);
sa.sa_free(ex);

// --- sa_render: one call per frame, same result as sa_process per source + sa_process_reverb ---
{
  const make = () => {
    const p = sa.malloc(configSize * 4);
    sa.sa_default_config(p);
    const cfg = new Float32Array(sa.memory.buffer, p, configSize);
    cfg[0] = SR; cfg[1] = FRAME; cfg[2] = 4; cfg[6] = 256; cfg[7] = 4; cfg[11] = 1;
    const w = sa.sa_create_ex(p, configSize);
    sa.free(p);
    sa.sa_add_box(w, -6, 0, -4.5, 6, 3.2, 4.5, 0.1, 0.1, 0.1, 0.05, 0.1, 0.1, 0.1, 1);
    const ids = [sa.sa_add_source(w, -3, 1.4, 2), sa.sa_add_source(w, 3, 1.4, -2), sa.sa_add_source(w, 0, 1.4, 3)];
    sa.sa_set_listener(w, 0, 1.6, 0, 0, 0, -1, 0, 1, 0);
    assert.equal(sa.sa_simulate(w, 1), 0);
    return { w, ids };
  };
  const A = make(), B = make();
  assert.deepEqual(A.ids, B.ids);
  { // ray tracing is stochastic: render both from the same simulation result
    const pk = sa.malloc(sa.sa_params_capacity(A.w) * 4);
    const n = sa.sa_export_params(A.w, pk);
    assert.equal(sa.sa_import_params(B.w, pk, n), 3);
    sa.free(pk);
  }
  const signal = (k, f, i) => Math.sin((i + f * FRAME) * (0.01 + 0.013 * k)) * 0.3;
  let maxDiff = 0, energy = 0;
  for (let f = 0; f < 40; f++) { // > 0.2 s: past the reverb delay lines, seeded reverbs match
    // A: per source, summed here
    const sumL = new Float32Array(FRAME), sumR = new Float32Array(FRAME);
    const add = () => {
      const o = new Float32Array(sa.memory.buffer, sa.sa_output(A.w), 2 * FRAME);
      for (let i = 0; i < FRAME; i++) { sumL[i] += o[2 * i]; sumR[i] += o[2 * i + 1]; }
    };
    A.ids.forEach((id, k) => {
      const inp = new Float32Array(sa.memory.buffer, sa.sa_input(A.w), FRAME);
      for (let i = 0; i < FRAME; i++) inp[i] = signal(k, f, i);
      assert.equal(sa.sa_process(A.w, id), 0);
      add();
    });
    assert.equal(sa.sa_process_reverb(A.w), 0);
    add();
    // B: sa_render
    B.ids.forEach((id, k) => {
      const inp = new Float32Array(sa.memory.buffer, sa.sa_source_input(B.w, id), FRAME);
      for (let i = 0; i < FRAME; i++) inp[i] = signal(k, f, i);
    });
    assert.equal(sa.sa_render(B.w), 0);
    const L = new Float32Array(sa.memory.buffer, sa.sa_render_output(B.w, 0), FRAME);
    const R = new Float32Array(sa.memory.buffer, sa.sa_render_output(B.w, 1), FRAME);
    for (let i = 0; i < FRAME; i++) {
      maxDiff = Math.max(maxDiff, Math.abs(L[i] - sumL[i]), Math.abs(R[i] - sumR[i]));
      energy += L[i] * L[i];
    }
  }
  assert.ok(energy > 0.1, `render output ${energy}`);
  assert.ok(maxDiff < 1e-5, `render differs from process + process_reverb: ${maxDiff}`);
  assert.equal(sa.sa_source_input(B.w, 12345), 0, 'input of an unknown id');
  assert.equal(sa.sa_render_output(B.w, 2), 0, 'channel 2');

  // inputs are cleared after a render: no new frame → only tails
  const blockEnergy = () => {
    const L = new Float32Array(sa.memory.buffer, sa.sa_render_output(B.w, 0), FRAME);
    return L.reduce((e, v) => e + v * v, 0);
  };
  const fillAll = () => B.ids.forEach((id) => {
    const inp = new Float32Array(sa.memory.buffer, sa.sa_source_input(B.w, id), FRAME);
    for (let i = 0; i < FRAME; i++) inp[i] = Math.sin(i * 0.05) * 0.3;
  });
  fillAll(); sa.sa_render(B.w);
  const loud = blockEnergy();
  for (let f = 0; f < 4; f++) sa.sa_render(B.w);
  assert.ok(blockEnergy() < loud * 0.2, 'stale input rendered again');

  // gain ramp: 1 → 0 over one frame, then silence on the direct path
  assert.equal(sa.sa_set_reverb_mode(B.w, 0), 0); // direct path only: no long room tail
  for (let f = 0; f < 4; f++) sa.sa_render(B.w);
  B.ids.forEach((id) => assert.equal(sa.sa_set_source_gain(B.w, id, 0), 0));
  assert.equal(sa.sa_set_source_gain(B.w, B.ids[0], -1), -1, 'negative gain');
  fillAll(); sa.sa_render(B.w);
  const ramp = blockEnergy();
  fillAll(); sa.sa_render(B.w); fillAll(); sa.sa_render(B.w);
  const muted = blockEnergy();
  assert.ok(ramp > 1e-3, `fade-out frame carries signal: ${ramp}`);
  assert.ok(muted < ramp * 1e-3, `gain 0 is silent: ${muted} vs ${ramp}`);

  // inactive sources are skipped
  B.ids.forEach((id) => sa.sa_set_source_gain(B.w, id, 1));
  B.ids.forEach((id) => sa.sa_set_source_active(B.w, id, 0));
  for (let f = 0; f < 3; f++) { fillAll(); sa.sa_render(B.w); }
  assert.equal(blockEnergy(), 0, 'inactive sources render nothing');

  // packed updates: one bad id and one NaN record are skipped
  const stride = sa.sa_update_stride();
  assert.equal(stride, 12);
  const rec = new Float32Array(4 * stride);
  const put = (r, id, x, active) => rec.set([id, x, 1.6, -1, 0, 0, -1, 0, 1, 0, 0.5, active], r * stride);
  put(0, B.ids[0], 1.5, 1); put(1, B.ids[1], -1.5, 1); put(2, 999, 0, 1); put(3, B.ids[2], NaN, 1);
  const recPtr = sa.malloc(rec.byteLength);
  new Float32Array(sa.memory.buffer, recPtr, rec.length).set(rec);
  assert.equal(sa.sa_update_sources(B.w, recPtr, 4), 2);
  sa.free(recPtr);
  assert.equal(sa.sa_is_source_active(B.w, B.ids[0]), 1);
  assert.equal(sa.sa_is_source_active(B.w, B.ids[2]), 0, 'skipped record left the source alone');
  const pk = sa.malloc(sa.sa_params_capacity(B.w) * 4);
  sa.sa_export_params(B.w, pk);
  const rec0 = new Float32Array(sa.memory.buffer, pk + 14 * 4, 16);
  assert.equal(rec0[2], 1.5, 'position from the update');
  sa.free(pk);
  sa.sa_free(A.w); sa.sa_free(B.w);
}

// --- budgeted per-source reflections: round-robin over the active sources ---
{
  const w = sa.sa_create(SR, FRAME, 4, 1, 1);
  sa.sa_add_box(w, -6, 0, -4.5, 6, 3.2, 4.5, 0.1, 0.1, 0.1, 0.05, 0.1, 0.1, 0.1, 1);
  const ids = [0, 1, 2, 3].map((i) => sa.sa_add_source(w, -3 + i * 2, 1.4, 1));
  sa.sa_set_listener(w, 0, 1.6, 0, 0, 0, -1, 0, 1, 0);
  const pk = sa.malloc(sa.sa_params_capacity(w) * 4);
  const reverbed = () => {
    sa.sa_export_params(w, pk);
    const q = new Float32Array(sa.memory.buffer, pk, sa.sa_params_size(w));
    return ids.map((_, r) => q[14 + r * 16 + 13] > 0);
  };
  assert.equal(sa.sa_simulate_ex(w, 1, 1), 0);
  assert.deepEqual(reverbed(), [true, false, false, false]);
  assert.equal(sa.sa_simulate_ex(w, 1, 2), 0);
  assert.deepEqual(reverbed(), [true, true, true, false]);
  sa.sa_set_source_active(w, ids[3], 0);
  assert.equal(sa.sa_simulate_ex(w, 1, 1), 0); // skips the inactive one, wraps to slot 0
  assert.deepEqual(reverbed(), [true, true, true, false]);
  sa.free(pk);
  sa.sa_free(w);
}

// memory of a large world on a fresh instance (reflection effects hold reflectionDuration × rate floats each)
{
  const { instance: fresh } = await WebAssembly.instantiate(await readFile(path), imports);
  const m = fresh.exports;
  m._initialize();
  const mib = () => (m.memory.buffer.byteLength / 1048576).toFixed(1);
  const start = mib();
  const sizes = [];
  for (const [mode, label] of [[2, 'source'], [1, 'listener']]) {
    const p = m.malloc(12 * 4);
    m.sa_default_config(p);
    const cfg = new Float32Array(m.memory.buffer, p, 12);
    cfg[0] = SR; cfg[1] = 128; cfg[2] = 32; cfg[11] = mode;
    const w = m.sa_create_ex(p, 12);
    m.free(p);
    for (let i = 0; i < 32; i++) assert.ok(m.sa_add_source(w, i, 1.6, 0) >= 0);
    sizes.push(`${label} ${mib()}`);
    m.sa_free(w);
  }
  console.log(`memory (MiB, 32 sources, grows only): start ${start}, ${sizes.join(', ')}`);
}
console.log(`gmod smoke ok (rms ${rms.toFixed(6)})`);
