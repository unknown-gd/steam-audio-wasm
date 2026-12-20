# Steam Audio WASM

Build [Steam Audio SDK 4.8.1](https://github.com/ValveSoftware/steam-audio/releases/tag/v4.8.1) for WebAssembly with Emscripten and use it from JavaScript.

Valve added experimental Emscripten support in 4.6.0 but does not ship prebuilt `.wasm` binaries. This repo builds `libphonon.a` from source and wraps it with Embind: HRTF binaural rendering plus scene simulation (distance / air absorption / volumetric occlusion / transmission and parametric reflections).

## Prerequisites

- [Nix](https://nixos.org/) with flakes — `nix develop` provides Emscripten, **CMake 3.31** (not 4.x), Python, Node (x86_64/aarch64 Linux, Apple Silicon macOS)
- Or: `emcc` / `emcmake`, **CMake 3.17–3.31** (CMake 4 rejects Steam Audio's older dep `cmake_minimum_required`), Python 3, GNU patch, Make, Git

Steam Audio is a flake input (`github:ValveSoftware/steam-audio/v4.8.1`), locked to an exact commit in `flake.lock`. `nix develop` copies it into `vendor/steam-audio` if missing and applies `patches/` via `scripts/apply-patches.sh`. An existing `vendor/steam-audio` that doesn't match the lock is left alone with a warning — delete it yourself to refresh.

> Nix only sees git-tracked files: `git add flake.nix flake.lock` (at least) before the first `nix develop`.

Without Nix, clone the source yourself: `git clone --depth 1 --branch v4.8.1 https://github.com/ValveSoftware/steam-audio.git vendor/steam-audio` (the build scripts apply the patches).

## Build

```bash
nix develop
./scripts/build-all.sh   # SDK + Embind module
node test/smoke.mjs      # end-to-end check of the built module
```

Or step by step:

```bash
./scripts/build-sdk.sh        # patches + deps + libphonon.a
./scripts/build-bindings.sh   # dist/steam_audio.{js,wasm}
```

Artifacts:

| Path                                               | Description                                        |
| -------------------------------------------------- | -------------------------------------------------- |
| `vendor/steam-audio/core/bin/lib/wasm/libphonon.a` | Static Steam Audio library                         |
| `dist/steam_audio.js` / `dist/steam_audio.wasm`    | Embind ES module (web, worker, AudioWorklet, Node) |

Both are built with native Wasm exceptions (`-fwasm-exceptions`, override with `EXCEPTION_FLAGS=…`; both builds must match). Upstream builds wasm without exception support, which turns every internal Steam Audio error into an `abort()`; with it, errors come back as `IPLerror` codes and reach JS as normal `Error`s with a message.

## Garry's Mod build

`./scripts/build-gmod.sh` (after or instead of `build-sdk.sh`, it fetches the dependency sources itself) builds standalone modules with a C ABI, in two variants:

| Command                          | Output                                 | Runs on                                                    |
| -------------------------------- | -------------------------------------- | ---------------------------------------------------------- |
| `./scripts/build-gmod.sh`        | `dist/gmod/steam_audio_gmod.wasm`      | GMod's Chromium 86, and gm_wasm on every platform           |
| `./scripts/build-gmod.sh native` | `dist/native/steam_audio_native.wasm`  | [gm_wasm](https://github.com/unknown-gd/gm_wasm) with SIMD128 (not on Windows), not Chromium 86 |

`node test/smoke-gmod.mjs [file]` tests them. Releases ship both `.wasm` files (the Chromium one also as `steam-audio-wasm-gmod-<sha>.tar.gz`). Both have the same exports and imports. The native variant keeps Steam Audio's SIMD code, but gm_wasm's interpreter doesn't gain from it today: reflections take the same time and rendering is about 50% slower than with the Chromium file.

### Chromium variant

Garry's Mod runs WebAssembly in its embedded **Chromium 86**, which has no SIMD128 (Chrome 91), no native Wasm exceptions (Chrome 95) and no reference types (Chrome 96). The GMod build therefore:

- compiles everything for the MVP feature set + sign-ext, non-trapping float-to-int, bulk memory and mutable globals (`-mcpu=mvp …`, `-sMIN_CHROME_VERSION=86`), and checks the result for SIMD instructions / exception tags (wabt);
- uses a scalar `float4` instead of NEON → SIMD128 (`patches/steam-audio-wasm-scalar-float4.patch`, inert for the regular build) and rebuilds pffft (`PFFFT_SIMD_DISABLE`), zlib and mysofa without `-msimd128`;
- has **no C++ exception support**: an internal Steam Audio error (bad source id, `maxSources` exceeded, …) traps the module (`RuntimeError: unreachable`) instead of returning an error;
- exposes a plain C ABI (`bindings/steam_audio_capi.cpp`) instead of Embind, as a standalone module: no Emscripten JS glue needed. Call `_initialize()` once after instantiation.

Imports (all can be stubs):

| Import                                                                 | Stub              |
| ---------------------------------------------------------------------- | ----------------- |
| `env.emscripten_notify_memory_growth`                                  | `() => {}`        |
| `wasi_snapshot_preview1.clock_time_get`                                | `() => 0`         |
| `wasi_snapshot_preview1.fd_write` / `fd_read` / `fd_close` / `fd_seek` | `() => 8` (EBADF) |

Exports (`w` is the pointer returned by `sa_create`; `0` = ok):

| Function                                                                                                   | Description                                                                                                                                                 |
| ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sa_create(sampleRate, frameSize, maxSources, enableSimulation, enableReflections)` → `w`                  | create a world (`nullptr` on failure with exceptions enabled)                                                                                               |
| `sa_free(w)`                                                                                               | destroy it                                                                                                                                                  |
| `sa_add_box(w, minX, minY, minZ, maxX, maxY, maxZ, absL, absM, absH, scatter, txL, txM, txH, inward)`      | add a box (material: absorption ×3, scattering, transmission ×3)                                                                                            |
| `sa_add_mesh(w, vertices, numVertices, triangles, numTriangles, materialIndices, materials, numMaterials)` | add a triangle mesh: `float` xyz triples, `int` index triples, one `int` material per triangle, 7 `float`s per material (pointers into wasm memory, copied) |
| `sa_commit_scene(w)`                                                                                       | commit added geometry                                                                                                                                       |
| `sa_add_source(w, x, y, z)` → id                                                                           | add a source                                                                                                                                                |
| `sa_set_listener(w, x, y, z, aheadX, aheadY, aheadZ, upX, upY, upZ)`                                       | listener pose                                                                                                                                               |
| `sa_set_source_position(w, id, x, y, z)`, `sa_set_source_active(w, id, 0/1)`, `sa_reset_source(w, id)`     | source state                                                                                                                                                |
| `sa_simulate(w, runReflections)`                                                                           | run direct (+ reflection) simulation                                                                                                                        |
| `sa_get_occlusion(w, id)` → float                                                                          | simulated occlusion (1 = clear)                                                                                                                             |
| `sa_input(w)` → `float*`                                                                                   | `frameSize` mono input floats                                                                                                                               |
| `sa_process(w, id)`                                                                                        | render the input through source `id`                                                                                                                        |
| `sa_output(w)` → `float*`                                                                                  | `2 × frameSize` interleaved stereo output floats                                                                                                            |
| `sa_frame_size(w)`, `sa_sample_rate(w)`, `sa_num_sources(w)`                                               | config                                                                                                                                                      |
| `sa_tuning_size()` → n, `sa_get_tuning(w, float*)`, `sa_set_tuning(w, const float*, count)`                | tuning as a flat float array (booleans 0 / 1) in `Tuning` field order, see `steam_audio_capi.cpp`; `sa_set_tuning` accepts a prefix                         |
| `sa_last_error()` / `sa_last_error_length()`                                                               | last error message (only with exceptions enabled)                                                                                                           |
| `malloc` / `free`, `memory`                                                                                | allocation and linear memory                                                                                                                                |

The scalar build renders the same output as the SIMD one (smoke test rms matches), only slower.

## JavaScript API

```js
import {
  loadSteamAudioWorld,
  Materials,
  SteamAudioMaterials,
} from "./js/steam-audio.js";

const world = await loadSteamAudioWorld({
  sampleRate: audioCtx.sampleRate,
  frameSize: 512,
});
world.addBox([-6, 0, -4.5], [6, 3.2, 4.5], SteamAudioMaterials.plaster, true); // room shell
world.addBox([-0.1, 0, -2], [0.1, 2.5, 2], SteamAudioMaterials.wood); // partition
world.commitScene();
const id = world.addSource(-3, 1.4, -1);
world.setListener([0, 1.6, 3], [0, 0, -1], [0, 1, 0]);
world.simulate(true); // direct + parametric reflections
const stereo = world.process(id, monoFloat32); // interleaved L/R
```

Coordinates: **+x right, +y up, −z forward** (Steam Audio / OpenGL-style).

**Config** (passed to `loadSteamAudioWorld`, fixed for the world's lifetime): `sampleRate`, `frameSize`, `maxSources` (default 8; `addSource` throws beyond it — Steam Audio would otherwise silently drop reflections), `enableSimulation`, `enableReflections`, `reflectionDuration` (default 2 s; must cover the longest RT60 you expect), `numRays`, `numBounces`, `numDiffuseSamples`, `numOcclusionSamples`, `numTransmissionRays`, `reverbMode` (`ReverbMode.source` = one reverb per source, default; `ReverbMode.listener` = one reverb simulated at the listener that every source sends into, rendered by `processReverbPlanar()` once per frame, cost independent of the source count; `ReverbMode.off`). `removeSource(id)` frees a slot for reuse; stale ids fail.

**Tuning** (`opts.tuning` or `world.setTuning(partial)`, any time). Defaults are physically neutral; floors and boosts are opt-in:

| Field                                                        | Default          | Effect                                                                                                                                                                                 |
| ------------------------------------------------------------ | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `minDistance`                                                | 1                | inverse-distance reference distance (m)                                                                                                                                                |
| `occlusionRadius`                                            | 0.5              | volumetric occlusion source radius (m)                                                                                                                                                 |
| `distanceFloor`, `airFloorLow/Mid/High`, `transmissionFloor` | 0                | lower bounds on direct-path gains                                                                                                                                                      |
| `freqIndependentTransmission`                                | false            | single-gain transmission (muffled-but-audible feel)                                                                                                                                    |
| `reflectionsGain`                                            | 1                | wet input gain                                                                                                                                                                         |
| `reflectionsFollowDistance`, `reflectionsDistanceFloor`      | false, 0         | scale wet input by direct distance attenuation (non-physical: the simulation already includes propagation)                                                                             |
| `occludedWetBoost`                                           | 0                | wet × (1 + (1 − occlusion) × boost)                                                                                                                                                    |
| `reverbTimeFloor`                                            | 0                | lower bound on RT60 (s)                                                                                                                                                                |
| `reverbWidth`                                                | 1                | stereo width of the (mono) parametric reverb: each ear gets its own allpass cascade (flat spectrum, centered image); 0 = mono                                                          |
| `directSmoothing`, `occlusionSmoothing`, `reverbSmoothing`   | 0.05, 0.12, 0.08 | one-pole time constants (s), frame-size independent                                                                                                                                    |
| `reflectionsFollowOcclusion`, `reflectionsOcclusionFloor`    | false, 0         | scale wet input like the direct path: occlusion + (1 − occlusion) × transmission (no reverb from a fully walled-off source)                                                            |
| `reverbTimeMax`                                              | 0                | upper bound on RT60 (s), 0 = none                                                                                                                                                      |
| `normalizeDistance`                                          | false            | `minDistance` becomes a reference distance: gain = min(1, minDistance / d). Steam Audio's own model is 1 / max(d, minDistance), which also scales the level down for minDistance > 1 m |

Parametric reverb only carries reverb _times_; its level is the wet input. By default that is the unattenuated source, so distant or occluded sources keep a full-level tail — enable `reflectionsFollowDistance` + `reflectionsFollowOcclusion` for game-like levels.

**Meshes**: `world.addMesh(vertices, triangles, materialIndices, materials)` adds a static triangle mesh (`Float32Array` xyz, `Int32Array` index triples, `Int32Array` material per triangle, `Float32Array` with 7 values per material in the `SteamAudioMaterials` layout), e.g. level geometry.

**Other methods**: `setSourcePosition`, `setSourceActive(id, bool)` (inactive sources skip ray tracing), `resetSource(id)` (clear tails/smoothing before un-muting), `getOcclusion`, `destroy()` (idempotent).

**Zero-copy / audio thread**: write into `world.input` (a `Float32Array` view of wasm memory) and call `world.processPlanar(id)` → `[left, right]` views. No allocations; re-read `world.input` after each call (views are replaced if wasm memory grows).

**Threaded use**: run a simulating world on a Worker and an effects-only world (`enableSimulation: false`) on the AudioWorklet. Post `world.exportParams()` (a transferable `Float32Array`) from the worker and call `importParams()` on the renderer. Inside an AudioWorklet there is no `fetch`, dynamic `import()` or `URL`, so import `dist/steam_audio.js` statically and pass a precompiled `WebAssembly.Module`:

```js
import createSteamAudioModule from "../dist/steam_audio.js";
import {
  instantiateSteamAudio,
  createSteamAudioWorld,
} from "../js/steam-audio.js";
const Module = await instantiateSteamAudio(createSteamAudioModule, {
  wasmModule,
});
const renderer = createSteamAudioWorld(Module, {
  sampleRate,
  frameSize: 128,
  enableSimulation: false,
});
```

**Materials**: `SteamAudioMaterials` are Valve's physically based presets (from the Unity plugin). `Materials` / `MaterialInfo` are the demo's tuned set — similar absorption, but 3–10× more transmission so occluded sources stay audible.

## Demo

Explore 21 rooms across three elevations (0, 3 and 6 m) on a 120 × 120 m floor plan. Blue bands mark ramps and white chevrons point uphill. Walking and jumping follow smooth slopes. Steam Audio approximates each ramp with 16 steps. The white arrow shows your position and facing direction. Colored dots mark speakers. Listen to the Grand hall speaker move between the columns. Walk straight ahead to hear South court through the doorway, then climb the ramps to Terminal. Compare the sound behind a baffle with the direct sound in the center aisle.

From the repository root, run the following command and open [the demo](http://127.0.0.1:4173/demo/).

```bash
nix run .#demo
```

The launcher builds missing browser artifacts, then serves the working tree on loopback. Press Ctrl+C to stop. Set `PORT=8080` on both the launcher and browser test to use another port. Without Nix, build first and run `python3 scripts/demo.py`.

Click to start audio and capture the mouse. Use WASD to walk, left Shift to run, Space to jump and Esc to release the mouse. Press P to toggle sound lines. They show the direct bearing to each active speaker, dashed when Steam Audio reports less than 95% visibility. The map also shows speakers behind you. Press R to toggle the amber reflection overlay. It estimates up to three single bounces from the current room’s speaker by mirroring the source across flat surfaces and checking both legs for obstructions. Dots mark the bounce points. The overlay skips ramp faces and ranks paths by distance, mid-band absorption and scattering. The delay shown is the extra travel time compared with the direct path, assuming 343 m/s. These paths are illustrative and do not drive the audio. The three RT60 values come from Steam Audio’s listener simulation and show estimated decay times in seconds before mixer limits. AudioWorklet requires HTTPS or localhost. Three.js loads from jsDelivr.

The launcher scans `~/Music` recursively at startup. Choose another directory with `MUSIC_DIR="/path/to/music" nix run .#demo`. Restart the server to rescan. It skips hidden entries and nested symlinks and recognizes MP3, FLAC, Ogg, Opus, WAV and M4A. The loopback server serves tracks directly from disk using temporary URLs. No music is copied into the repository.

Reload the page to shuffle the 21 room assignments. Each file is used once before a smaller pool repeats. The HUD lists the room and filename for each audible speaker. Full tracks stream on demand, loop and pause when out of earshot. The browser downmixes each speaker to mono before Steam Audio spatializes it. Only the piano, organ and metronome test samples ship with the demo. They play when the folder is empty, the pool is unavailable or a track cannot be decoded.

The simulation worker traces direct sound for the current room and nearby doorways. Within 8 m of a doorway, the two rooms crossfade based on distance to its center. This approximates doorway bleed without solving diffraction. One listener reflection pass runs every 120 ms and on changes to the active set. The AudioWorklet uses ABI 2 gain ramps and one `render()` per 128-frame block at the device rate. Shared reverb continues after a source fades out. Inspect `globalThis.steamAudioDemo` for the live audio graph.

With the server running, use a second terminal for the demo checks.

```bash
node test/demo-mix.mjs
npm install --no-save --no-package-lock playwright-core
# Detects Chrome or Chromium on PATH. Set CHROME to override the executable path.
node test/demo.mjs
BUNDLED_ONLY=1 node test/demo.mjs
```

## Notes

- Experimental upstream support: SIMD128 + Neon flags, static library only, no pthreads.
- Embree / Radeon Rays / TrueAudio Next are disabled on wasm; Steam Audio's built-in ray tracer is used. It is double-sided, so triangle winding (`inward`) doesn't affect results.
- Reflections use **parametric** reverb (RT60 per band, order-0 energy field). It's mono, so the bindings skip the ambisonic decode and decorrelate it with two allpass cascades (`reverbWidth`). Convolution / hybrid reverb is available in the C API if you extend the bindings.
- When linking `libphonon.a` yourself, also link `libpffft`, `libmysofa`, and `libz` from `core/deps/*/lib/wasm/release/`, and use the same exception flags.
- Local fixes in `patches/` (applied idempotently by `scripts/apply-patches.sh`, which fails on conflicts instead of leaving `.rej` files):
  - `steam-audio-flatbuffers-linux-warnings.patch` — FlatBuffers host build on Linux GCC
  - `flatbuffers-1.12-deleted-assign.patch` — FlatBuffers 1.12 + modern Clang
  - `steam-audio-wasm-sync-threadpool.patch` — run reflection jobs synchronously (no pthreads)
  - `steam-audio-reverb-reset.patch` — `ReverbEffect::reset()` also clears its feedback filters, so a reset parametric reverb does not replay ~30 ms of the old tail
- Steam Audio's effect `reset()` functions leave ~2 frames of internal buffering (≈ −80 dB) — not an issue in practice.
- Source tree: `vendor/steam-audio` at tag `v4.8.1` (Apache-2.0), gitignored.
