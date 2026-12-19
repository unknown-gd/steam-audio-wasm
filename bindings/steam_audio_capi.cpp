// Plain C ABI over SteamAudioWorld, for hosts that load the .wasm without the Emscripten JS glue
// (Garry's Mod: dreamwork std.WASM inside Chromium 86, gm_wasm). Built by scripts/build-gmod.sh.
//
// Every function takes the world pointer returned by sa_create / sa_create_ex. Failures return
// -1 (NaN for sa_get_occlusion, nullptr for pointers) and leave a message in sa_last_error() /
// sa_last_error_length(). Nothing traps on bad input (unknown ids, maxSources reached, NaN
// positions, a null world), also without C++ exceptions. Only running out of memory inside
// Steam Audio can still abort the module.
//
// Memory: buffers returned by sa_input / sa_output / sa_last_error live in wasm memory, which
// grows (ALLOW_MEMORY_GROWTH). Rebuild typed array views whenever `memory.buffer` changed.
// Each reflection effect holds about reflectionDuration × sampleRate floats; size the world
// (maxSources, reverb mode) before the audio thread starts.
//
// sa_abi_version() is bumped on every incompatible change (2: slot ids, params packet with
// ids, reverb modes, reverbWidth instead of reverbDecorrelationMs).
#define STEAMAUDIO_CAPI 1
#include "steam_audio_bind.cpp"

#include <emscripten/emscripten.h>

namespace {

std::string gLastError;

int failed(const char* message) {
    gLastError = message;
    return -1;
}

// World-level failure: copy the message out of the world.
int failed(SteamAudioWorld* world) {
    gLastError = world->lastError();
    return -1;
}

}  // namespace

// Null worlds fail like any other bad argument.
#define SA_WORLD(failure)                    \
    if (!world) {                            \
        gLastError = "null world";           \
        return failure;                      \
    }

// Calls a bool method; returns -1 with the world's error on false.
#define SA_CALL(call)                        \
    SA_WORLD(-1)                             \
    return (world->call) ? 0 : failed(world);

extern "C" {

EMSCRIPTEN_KEEPALIVE int sa_abi_version() { return kAbiVersion; }

EMSCRIPTEN_KEEPALIVE const char* sa_last_error() { return gLastError.c_str(); }
EMSCRIPTEN_KEEPALIVE int sa_last_error_length() { return static_cast<int>(gLastError.size()); }

// Config as a flat float array (booleans are 0 / 1), in this order:
//   0 sampleRate, 1 frameSize, 2 maxSources, 3 enableSimulation, 4 enableReflections,
//   5 reflectionDuration, 6 numRays, 7 numBounces, 8 numDiffuseSamples, 9 numOcclusionSamples,
//   10 numTransmissionRays, 11 reverbMode (0 off, 1 listener, 2 per source)
#define SA_CONFIG_FIELDS(X)                                                                        \
    X(sampleRate) X(frameSize) X(maxSources) X(enableSimulation) X(enableReflections)              \
    X(reflectionDuration) X(numRays) X(numBounces) X(numDiffuseSamples) X(numOcclusionSamples)     \
    X(numTransmissionRays) X(reverbMode)

// Number of config values.
EMSCRIPTEN_KEEPALIVE int sa_config_size() {
    int n = 0;
#define SA_COUNT(field) ++n;
    SA_CONFIG_FIELDS(SA_COUNT)
#undef SA_COUNT
    return n;
}

// Writes the default config (sa_config_size() floats) to `out`.
EMSCRIPTEN_KEEPALIVE int sa_default_config(float* out) {
    if (!out) return failed("null buffer");
    const WorldConfig c;
    int i = 0;
#define SA_GET(field) out[i++] = static_cast<float>(c.field);
    SA_CONFIG_FIELDS(SA_GET)
#undef SA_GET
    return i;
}

// Reads `count` config floats (a prefix of the order above is fine, the rest keeps its
// default). Returns nullptr on failure.
EMSCRIPTEN_KEEPALIVE SteamAudioWorld* sa_create_ex(const float* values, int count) {
    if (count > 0 && !values) {
        gLastError = "null config";
        return nullptr;
    }
    WorldConfig c;
    int i = 0;
#define SA_SET(field)                                                \
    if (i < count) {                                                 \
        if (!std::isfinite(values[i])) {                             \
            gLastError = "non-finite config value " #field;          \
            return nullptr;                                          \
        }                                                            \
        c.field = static_cast<decltype(c.field)>(values[i]);         \
    }                                                                \
    ++i;
    SA_CONFIG_FIELDS(SA_SET)
#undef SA_SET
    return SteamAudioWorld::create(c, gLastError);
}

// Returns nullptr on failure.
EMSCRIPTEN_KEEPALIVE SteamAudioWorld* sa_create(int sampleRate, int frameSize, int maxSources,
                                                int enableSimulation, int enableReflections) {
    WorldConfig config;
    config.sampleRate = sampleRate;
    config.frameSize = frameSize;
    config.maxSources = maxSources;
    config.enableSimulation = enableSimulation != 0;
    config.enableReflections = enableReflections != 0;
    return SteamAudioWorld::create(config, gLastError);
}

EMSCRIPTEN_KEEPALIVE void sa_free(SteamAudioWorld* world) { delete world; }

EMSCRIPTEN_KEEPALIVE int sa_add_box(SteamAudioWorld* world,
                                    float minX, float minY, float minZ, float maxX, float maxY, float maxZ,
                                    float absL, float absM, float absH, float scatter,
                                    float txL, float txM, float txH, int inward) {
    SA_CALL(addBox(minX, minY, minZ, maxX, maxY, maxZ, absL, absM, absH, scatter, txL, txM, txH, inward != 0))
}

// vertices: numVertices xyz float triples, triangles: numTriangles int index triples,
// materialIndices: one int per triangle, materials: numMaterials × 7 floats
// (absorption low/mid/high, scattering, transmission low/mid/high). Copied, may be freed after.
EMSCRIPTEN_KEEPALIVE int sa_add_mesh(SteamAudioWorld* world, const float* vertices, int numVertices,
                                     const int* triangles, int numTriangles, const int* materialIndices,
                                     const float* materials, int numMaterials) {
    SA_CALL(addMesh(vertices, numVertices, triangles, numTriangles, materialIndices, materials, numMaterials))
}

EMSCRIPTEN_KEEPALIVE int sa_commit_scene(SteamAudioWorld* world) { SA_CALL(commitScene()) }

// Returns the source id (>= 0) or -1. Ids are slot | generation << 16: a removed source's id
// stays invalid when its slot is reused.
EMSCRIPTEN_KEEPALIVE int sa_add_source(SteamAudioWorld* world, float x, float y, float z) {
    SA_WORLD(-1)
    const int id = world->addSource(x, y, z);
    return id >= 0 ? id : failed(world);
}

EMSCRIPTEN_KEEPALIVE int sa_remove_source(SteamAudioWorld* world, int id) { SA_CALL(removeSource(id)) }

EMSCRIPTEN_KEEPALIVE int sa_set_listener(SteamAudioWorld* world, float x, float y, float z,
                                         float aheadX, float aheadY, float aheadZ,
                                         float upX, float upY, float upZ) {
    SA_CALL(setListener(x, y, z, aheadX, aheadY, aheadZ, upX, upY, upZ))
}

EMSCRIPTEN_KEEPALIVE int sa_set_source_position(SteamAudioWorld* world, int id, float x, float y, float z) {
    SA_CALL(setSourcePosition(id, x, y, z))
}

// Position + orientation (ahead / up, any length).
EMSCRIPTEN_KEEPALIVE int sa_set_source_pose(SteamAudioWorld* world, int id, float x, float y, float z,
                                            float aheadX, float aheadY, float aheadZ,
                                            float upX, float upY, float upZ) {
    SA_CALL(setSourcePose(id, x, y, z, aheadX, aheadY, aheadZ, upX, upY, upZ))
}

EMSCRIPTEN_KEEPALIVE int sa_set_source_active(SteamAudioWorld* world, int id, int active) {
    SA_CALL(setSourceActive(id, active != 0))
}

// 1 active, 0 inactive, -1 invalid id.
EMSCRIPTEN_KEEPALIVE int sa_is_source_active(SteamAudioWorld* world, int id) {
    SA_WORLD(-1)
    const int active = world->isSourceActive(id);
    return active >= 0 ? active : failed(world);
}

EMSCRIPTEN_KEEPALIVE int sa_reset_source(SteamAudioWorld* world, int id) { SA_CALL(resetSource(id)) }

// Gain of the source input in sa_render, ramped linearly over the next rendered frame.
EMSCRIPTEN_KEEPALIVE int sa_set_source_gain(SteamAudioWorld* world, int id, float gain) {
    SA_CALL(setSourceGain(id, gain))
}

// Floats per sa_update_sources record: id, pos[3], ahead[3], up[3], gain, active.
EMSCRIPTEN_KEEPALIVE int sa_update_stride() { return kUpdateStride; }

// Applies `count` records (sa_update_stride() floats each) in one call. Unknown ids and
// non-finite records are skipped; returns the number applied.
EMSCRIPTEN_KEEPALIVE int sa_update_sources(SteamAudioWorld* world, const float* records, int count) {
    SA_WORLD(-1)
    const int applied = world->updateSources(records, count);
    return applied >= 0 ? applied : failed(world);
}

// 0 off, 1 listener-centric (one shared reverb, see sa_process_reverb), 2 per source.
EMSCRIPTEN_KEEPALIVE int sa_set_reverb_mode(SteamAudioWorld* world, int mode) { SA_CALL(setReverbMode(mode)) }

EMSCRIPTEN_KEEPALIVE int sa_reverb_mode(SteamAudioWorld* world) {
    SA_WORLD(-1)
    return world->reverbMode();
}

EMSCRIPTEN_KEEPALIVE int sa_simulate(SteamAudioWorld* world, int runReflections) {
    SA_CALL(simulate(runReflections != 0))
}

// Like sa_simulate; reflectionBudget > 0 limits per-source reflections to that many active
// sources per call (round-robin, the others keep their reverb times). 0 = all.
EMSCRIPTEN_KEEPALIVE int sa_simulate_ex(SteamAudioWorld* world, int runReflections, int reflectionBudget) {
    SA_CALL(simulate(runReflections != 0, reflectionBudget))
}

// Simulation on one instance, rendering on another (e.g. reflections on a Web Worker):
// the simulating instance exports sa_params_size() floats after sa_simulate, the rendering
// instance imports them before sa_process. Layout (abi 2):
//   header (14): abi, numRecords, listener origin[3], ahead[3], up[3], listener reverbTimes[3]
//   record (16): id, active, pos[3], distAtt, occlusion, air[3], transmission[3], reverbTimes[3]
// Records are matched by id: apply the same sa_add_source / sa_remove_source sequence to both
// instances and they hand out the same ids.
EMSCRIPTEN_KEEPALIVE int sa_params_size(SteamAudioWorld* world) {
    SA_WORLD(-1)
    return world->paramsSize();
}

// Largest sa_params_size() of this world (maxSources records), for preallocated buffers.
EMSCRIPTEN_KEEPALIVE int sa_params_capacity(SteamAudioWorld* world) {
    SA_WORLD(-1)
    return world->paramsCapacity();
}

EMSCRIPTEN_KEEPALIVE int sa_params_header_size() { return kParamHeader; }
EMSCRIPTEN_KEEPALIVE int sa_params_stride() { return kParamStride; }

// Writes sa_params_size() floats, returns their count.
EMSCRIPTEN_KEEPALIVE int sa_export_params(SteamAudioWorld* world, float* out) {
    SA_WORLD(-1)
    const int n = world->exportParamsTo(out);
    return n >= 0 ? n : failed(world);
}

// Returns the number of records that matched a live source of this world.
EMSCRIPTEN_KEEPALIVE int sa_import_params(SteamAudioWorld* world, const float* values, int count) {
    SA_WORLD(-1)
    const int matched = world->importParamsFrom(values, count > 0 ? static_cast<size_t>(count) : 0);
    return matched >= 0 ? matched : failed(world);
}

EMSCRIPTEN_KEEPALIVE float sa_get_occlusion(SteamAudioWorld* world, int id) {
    SA_WORLD(NAN)
    const float occlusion = world->getOcclusion(id);
    if (std::isnan(occlusion)) failed(world);
    return occlusion;
}

// Renders the frame at sa_input() through source `id` into sa_output().
EMSCRIPTEN_KEEPALIVE int sa_process(SteamAudioWorld* world, int id) { SA_CALL(process(id)) }

// Listener reverb mode: renders the wet sends of this frame's sa_process calls into
// sa_output() and clears them. Call once per frame after the sources; mix the result
// like a source output. Silence in the other modes.
EMSCRIPTEN_KEEPALIVE int sa_process_reverb(SteamAudioWorld* world) { SA_CALL(processReverb()) }

// Renders every live, active source from its own input (sa_source_input) with its gain ramp,
// plus the shared reverb in listener mode, into one planar stereo mix (sa_render_output).
// One call per frame instead of sa_process per source. Source inputs are cleared afterwards.
// Do not mix with sa_process / sa_process_reverb in the same frame.
EMSCRIPTEN_KEEPALIVE int sa_render(SteamAudioWorld* world) { SA_CALL(render()) }

// frameSize mono floats: the next sa_render input of source `id`, nullptr for an invalid id.
EMSCRIPTEN_KEEPALIVE float* sa_source_input(SteamAudioWorld* world, int id) {
    SA_WORLD(nullptr)
    float* p = world->sourceInputData(id);
    if (!p) failed(world);
    return p;
}

// frameSize floats of channel 0 (left) or 1 (right) of the last sa_render.
EMSCRIPTEN_KEEPALIVE const float* sa_render_output(SteamAudioWorld* world, int channel) {
    SA_WORLD(nullptr)
    const float* p = world->renderOutputData(channel);
    if (!p) failed(world);
    return p;
}

// frameSize mono floats; write the next input frame here.
EMSCRIPTEN_KEEPALIVE float* sa_input(SteamAudioWorld* world) {
    SA_WORLD(nullptr)
    return world->inputData();
}

// 2 * frameSize interleaved stereo floats of the last sa_process() / sa_process_reverb().
EMSCRIPTEN_KEEPALIVE const float* sa_output(SteamAudioWorld* world) {
    SA_WORLD(nullptr)
    return world->outputData();
}

// Tuning as a flat float array (booleans are 0 / 1), in this order:
//   0 minDistance, 1 occlusionRadius, 2 distanceFloor, 3 airFloorLow, 4 airFloorMid, 5 airFloorHigh,
//   6 transmissionFloor, 7 freqIndependentTransmission, 8 reflectionsGain, 9 reflectionsFollowDistance,
//   10 reflectionsDistanceFloor, 11 occludedWetBoost, 12 reverbTimeFloor, 13 reverbWidth,
//   14 directSmoothing, 15 occlusionSmoothing, 16 reverbSmoothing, 17 reflectionsFollowOcclusion,
//   18 reflectionsOcclusionFloor, 19 reverbTimeMax, 20 normalizeDistance
#define SA_TUNING_FIELDS(X)                                                                         \
    X(minDistance) X(occlusionRadius) X(distanceFloor) X(airFloorLow) X(airFloorMid) X(airFloorHigh) \
    X(transmissionFloor) X(freqIndependentTransmission) X(reflectionsGain) X(reflectionsFollowDistance) \
    X(reflectionsDistanceFloor) X(occludedWetBoost) X(reverbTimeFloor) X(reverbWidth)                \
    X(directSmoothing) X(occlusionSmoothing) X(reverbSmoothing) X(reflectionsFollowOcclusion)        \
    X(reflectionsOcclusionFloor) X(reverbTimeMax) X(normalizeDistance)

// Number of tuning values.
EMSCRIPTEN_KEEPALIVE int sa_tuning_size() {
    int n = 0;
#define SA_COUNT(field) ++n;
    SA_TUNING_FIELDS(SA_COUNT)
#undef SA_COUNT
    return n;
}

// Writes sa_tuning_size() floats to `out`.
EMSCRIPTEN_KEEPALIVE int sa_get_tuning(SteamAudioWorld* world, float* out) {
    SA_WORLD(-1)
    if (!out) return failed("null buffer");
    const Tuning t = world->getTuning();
    int i = 0;
#define SA_GET(field) out[i++] = static_cast<float>(t.field);
    SA_TUNING_FIELDS(SA_GET)
#undef SA_GET
    return i;
}

// Reads `count` floats (a prefix of the order above is fine, the rest keeps its value).
// Non-finite values are rejected and nothing is applied.
EMSCRIPTEN_KEEPALIVE int sa_set_tuning(SteamAudioWorld* world, const float* values, int count) {
    SA_WORLD(-1)
    if (count > 0 && !values) return failed("null buffer");
    for (int k = 0; k < count && k < sa_tuning_size(); ++k) {
        if (!std::isfinite(values[k])) return failed("non-finite tuning value");
    }
    Tuning t = world->getTuning();
    int i = 0;
#define SA_SET(field) if (i < count) { t.field = static_cast<decltype(t.field)>(values[i]); } ++i;
    SA_TUNING_FIELDS(SA_SET)
#undef SA_SET
    world->setTuning(t);
    return 0;
}

EMSCRIPTEN_KEEPALIVE int sa_frame_size(SteamAudioWorld* world) {
    SA_WORLD(-1)
    return world->frameSize();
}

EMSCRIPTEN_KEEPALIVE int sa_sample_rate(SteamAudioWorld* world) {
    SA_WORLD(-1)
    return world->sampleRate();
}

EMSCRIPTEN_KEEPALIVE int sa_max_sources(SteamAudioWorld* world) {
    SA_WORLD(-1)
    return world->maxSources();
}

EMSCRIPTEN_KEEPALIVE int sa_num_sources(SteamAudioWorld* world) {
    SA_WORLD(-1)
    return world->numSources();
}

}  // extern "C"
