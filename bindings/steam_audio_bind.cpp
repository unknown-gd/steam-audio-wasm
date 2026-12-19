// Embind wrapper: binaural + scene simulation (occlusion / transmission / parametric reflections).
//
// A SteamAudioWorld can run in two roles:
//   * simulation enabled (default): owns a scene + simulator; simulate() produces per-source
//     parameters that process() uses directly.
//   * simulation disabled: effects only. Parameters come from another instance via
//     exportParams() → importParams(). This lets the expensive ray tracing run on a Worker
//     while the AudioWorklet thread only renders.
//
// Reverb modes (WorldConfig.reverbMode / setReverbMode):
//   * source (2, default): every source has its own parametric reverb, simulated from the
//     source position. Cost grows with the source count.
//   * listener (1): one reverb simulated from the listener position; process() only adds
//     each source's wet send into it and processReverb() renders it once per frame. The
//     reflection cost does not depend on the source count.
//   * off (0): direct path only.
//
// Errors do not throw inside the class: methods return false (or -1 / nullptr) and leave a
// message in lastError(). The C ABI (steam_audio_capi.cpp) returns it as is, so builds without
// C++ exceptions (Chromium 86, WAMR) get an error code instead of a trap. The Embind layer
// turns it into a JS exception.
//
// Built with -DSTEAMAUDIO_CAPI (see steam_audio_capi.cpp) the Embind layer is left out, so the
// class can back a plain C ABI for hosts without the Emscripten JS glue.
#ifndef STEAMAUDIO_CAPI
#include <emscripten/bind.h>
#include <emscripten/val.h>
#endif

#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <new>
#include <stdexcept>
#include <string>
#include <vector>

#include <phonon.h>

#ifndef STEAMAUDIO_CAPI
using namespace emscripten;
#endif

namespace {

// Bumped on every incompatible change of the C ABI or the params packet.
constexpr int kAbiVersion = 2;

// Packed parameter layout shared by exportParams()/importParams():
//   header: abi, numRecords, listener origin[3], ahead[3], up[3], listener reverbTimes[3]
//   record: id, active, pos[3], distAtt, occlusion, air[3], transmission[3], reverbTimes[3]
constexpr int kParamHeader = 14;
constexpr int kParamStride = 16;

// Source ids: slot in the low 16 bits, generation in the next 7 (ids stay exact as floats
// in the params packet and never collide with a removed source of the same slot for 128 reuses).
constexpr int kSlotBits = 16;
constexpr int kSlotMask = (1 << kSlotBits) - 1;
constexpr int kGenerationMask = 0x7F;
constexpr int kMaxSlots = 1 << kSlotBits;

enum ReverbMode { kReverbOff = 0, kReverbListener = 1, kReverbSource = 2 };

// rand() seeds of the parametric reverbs (see createReflectionEffect).
constexpr unsigned kListenerReverbSeed = 0x5A0001;
constexpr unsigned kSourceReverbSeed = 0x5A1000;

// updateSources() record: id, pos[3], ahead[3], up[3], gain, active
constexpr int kUpdateStride = 12;

const char* ErrorName(IPLerror err) {
    switch (err) {
        case IPL_STATUS_SUCCESS: return "success";
        case IPL_STATUS_FAILURE: return "failure";
        case IPL_STATUS_OUTOFMEMORY: return "out of memory";
        case IPL_STATUS_INITIALIZATION: return "initialization";
    }
    return "unknown";
}

IPLVector3 cross(const IPLVector3& a, const IPLVector3& b) {
    return {a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x};
}

float length(const IPLVector3& v) { return std::sqrt(v.x * v.x + v.y * v.y + v.z * v.z); }

bool finite3(float x, float y, float z) { return std::isfinite(x) && std::isfinite(y) && std::isfinite(z); }

bool normalize(IPLVector3& v) {
    const float len = length(v);
    if (!(len > 1e-8f) || !std::isfinite(len)) {
        return false;
    }
    v.x /= len;
    v.y /= len;
    v.z /= len;
    return true;
}

IPLCoordinateSpace3 makeCoords(IPLVector3 origin, IPLVector3 ahead, IPLVector3 up) {
    if (!normalize(ahead)) ahead = {0, 0, -1};
    if (!normalize(up)) up = {0, 1, 0};
    IPLCoordinateSpace3 c{};
    c.origin = origin;
    c.ahead = ahead;
    // right = ahead × up (Steam Audio right-handed); re-orthogonalize up.
    c.right = cross(ahead, up);
    if (!normalize(c.right)) {
        // ahead ∥ up: pick any perpendicular.
        c.right = std::fabs(ahead.y) < 0.9f ? cross(ahead, IPLVector3{0, 1, 0}) : cross(ahead, IPLVector3{1, 0, 0});
        normalize(c.right);
    }
    c.up = cross(c.right, ahead);
    return c;
}

// One-pole smoothing coefficient for a time constant (seconds) at a given update period.
float smoothingAlpha(float tau, float period) {
    if (!(tau > 0.0f)) return 1.0f;
    return 1.0f - std::exp(-period / tau);
}

void lerpToward(float& cur, float target, float t) { cur += (target - cur) * t; }

// Schroeder allpass: flat magnitude, frequency-dependent phase.
struct Allpass {
    std::vector<float> line;
    size_t index = 0;
    float gain = 0.6f;

    float tick(float x) {
        const float delayed = line[index];
        const float v = x + gain * delayed;
        line[index] = v;
        index = (index + 1 == line.size()) ? 0 : index + 1;
        return delayed - gain * v;
    }

    void reset() {
        std::fill(line.begin(), line.end(), 0.0f);
        index = 0;
    }
};

// Turns the mono parametric reverb into a diffuse stereo tail: each ear gets its own allpass
// cascade (flat spectrum per ear, low interaural coherence). Both cascades have about the same
// total delay, so the tail stays centered instead of moving to the earlier ear like a plain
// one-ear delay does. width blends dry mono (0) into the decorrelated pair (1).
struct Decorrelator {
    Allpass left[3];
    Allpass right[3];

    bool init(int sampleRate) {
        // Mutually prime delays (ms), sums 14.9 / 15.1 ms.
        static const float kLeftMs[3] = {2.3f, 4.7f, 7.9f};
        static const float kRightMs[3] = {3.1f, 5.3f, 6.7f};
        for (int i = 0; i < 3; ++i) {
            const auto l = static_cast<size_t>(std::max(1.0f, kLeftMs[i] * 1e-3f * sampleRate));
            const auto r = static_cast<size_t>(std::max(1.0f, kRightMs[i] * 1e-3f * sampleRate));
            left[i].line.assign(l, 0.0f);
            right[i].line.assign(r, 0.0f);
        }
        return true;
    }

    void reset() {
        for (Allpass& a : left) a.reset();
        for (Allpass& a : right) a.reset();
    }

    // L += mix(wet, ap_l(wet), width) * gain, same for R.
    void mixInto(const float* wet, int n, float width, float gain, float* L, float* R) {
        if (!(width > 0.0f)) {
            for (int i = 0; i < n; ++i) {
                L[i] += wet[i] * gain;
                R[i] += wet[i] * gain;
            }
            return;
        }
        width = std::min(width, 1.0f);
        const float dry = 1.0f - width;
        for (int i = 0; i < n; ++i) {
            const float w = wet[i];
            float l = w;
            float r = w;
            for (Allpass& a : left) l = a.tick(l);
            for (Allpass& a : right) r = a.tick(r);
            L[i] += (dry * w + width * l) * gain;
            R[i] += (dry * w + width * r) * gain;
        }
    }
};

}  // namespace

// Construction-time settings. Defaults suit a handful of sources in room-scale scenes.
// The C ABI reads them as a flat float array in this order (sa_create_ex).
struct WorldConfig {
    int sampleRate = 48000;
    int frameSize = 512;
    int maxSources = 8;
    bool enableSimulation = true;
    bool enableReflections = true;
    float reflectionDuration = 2.0f;  // seconds of energy field; must cover the longest RT60 you expect
    int numRays = 768;
    int numBounces = 8;
    int numDiffuseSamples = 32;
    int numOcclusionSamples = 16;
    int numTransmissionRays = 8;
    int reverbMode = kReverbSource;  // 0 off, 1 listener, 2 per source (setReverbMode at runtime)
};

// Runtime-tunable rendering. Defaults are physically neutral (no floors, no boosts);
// the demo opts into its "game feel" values explicitly.
struct Tuning {
    // Simulation
    float minDistance = 1.0f;        // inverse-distance model reference distance (m)
    float occlusionRadius = 0.5f;    // volumetric occlusion source radius (m)
    // Direct path
    float distanceFloor = 0.0f;      // lower bound on distance attenuation
    float airFloorLow = 0.0f;        // lower bound on air absorption per band
    float airFloorMid = 0.0f;
    float airFloorHigh = 0.0f;
    float transmissionFloor = 0.0f;  // lower bound on transmission per band
    bool freqIndependentTransmission = false;
    // Reflections
    float reflectionsGain = 1.0f;
    bool reflectionsFollowDistance = false;  // scale wet input by direct distance attenuation
    float reflectionsDistanceFloor = 0.0f;   // floor for the above
    float occludedWetBoost = 0.0f;           // wet *= 1 + (1 - occlusion) * boost
    float reverbTimeFloor = 0.0f;            // lower bound on RT60 per band (s)
    float reverbWidth = 1.0f;                // stereo width of the mono reverb: 0 = mono, 1 = fully decorrelated
    // Smoothing time constants (seconds, 0 = off). Applied per audio frame.
    float directSmoothing = 0.05f;
    float occlusionSmoothing = 0.12f;
    float reverbSmoothing = 0.08f;
    // Reflections, cont.
    bool reflectionsFollowOcclusion = false;  // scale wet input like the direct path: occlusion + (1 - occlusion) * transmission
    float reflectionsOcclusionFloor = 0.0f;   // floor for the above
    float reverbTimeMax = 0.0f;               // upper bound on RT60 per band (s), 0 = none
    // Distance, cont.
    bool normalizeDistance = false;  // gain = min(1, minDistance / d): full level up to minDistance (Steam Audio: 1 / max(d, minDistance))
};

namespace {

struct SimParams {
    float distanceAttenuation = 1.0f;
    float occlusion = 1.0f;
    float air[3] = {1.0f, 1.0f, 1.0f};
    float transmission[3] = {1.0f, 1.0f, 1.0f};
    float reverbTimes[3] = {0.0f, 0.0f, 0.0f};
};

struct SourceState {
    bool live = false;
    int generation = 0;
    IPLSource handle = nullptr;  // only with simulation enabled
    IPLDirectEffect direct = nullptr;
    IPLReflectionEffect reflection = nullptr;  // only in source reverb mode
    IPLBinauralEffect binaural = nullptr;
    IPLVector3 position{};
    IPLVector3 ahead{0, 0, -1};
    IPLVector3 up{0, 1, 0};
    bool active = true;
    SimParams params;   // latest simulation result (own sim or imported)
    SimParams smooth;   // per-frame smoothed version used for rendering
    bool smoothInit = false;
    Decorrelator decorrelator;  // only in source reverb mode
    std::vector<float> input;   // render(): the next frame, cleared after each render
    float gain = 1.0f;          // gain of the last rendered frame
    float targetGain = 1.0f;    // reached by a linear ramp over the next render()
    bool reflectNow = false;    // simulate(): picked by the reflection budget this run
};

}  // namespace

class SteamAudioWorld {
public:
    // Returns nullptr on failure, with the reason in `error`.
    static SteamAudioWorld* create(const WorldConfig& config, std::string& error) {
        SteamAudioWorld* world = new (std::nothrow) SteamAudioWorld(config, nullptr);
        if (!world) {
            error = "out of memory";
            return nullptr;
        }
        if (!world->init()) {
            error = world->error_;
            delete world;
            return nullptr;
        }
        return world;
    }

#ifndef STEAMAUDIO_CAPI
    // Embind constructor: throws instead.
    explicit SteamAudioWorld(const WorldConfig& config) : config_(config) {
        if (!init()) {
            const std::string message = error_;
            destroy();
            throw std::runtime_error(message);
        }
    }
#endif

    ~SteamAudioWorld() { destroy(); }

    SteamAudioWorld(const SteamAudioWorld&) = delete;
    SteamAudioWorld& operator=(const SteamAudioWorld&) = delete;

    const std::string& lastError() const { return error_; }

    int sampleRate() const { return config_.sampleRate; }
    int frameSize() const { return config_.frameSize; }
    int maxSources() const { return config_.maxSources; }
    int numSources() const { return numLive_; }
    int reverbMode() const { return reverbMode_; }
    bool simulationEnabled() const { return simulator_ != nullptr; }
    std::string version() const {
        return std::to_string(STEAMAUDIO_VERSION_MAJOR) + "." +
               std::to_string(STEAMAUDIO_VERSION_MINOR) + "." +
               std::to_string(STEAMAUDIO_VERSION_PATCH);
    }

    Tuning getTuning() const { return tuning_; }
    void setTuning(const Tuning& t) { tuning_ = t; }

    // Add an axis-aligned box. Steam Audio's default ray tracer is double-sided (hit normals
    // are flipped toward the incoming ray), so winding / "inward" only matters for other
    // ray tracers; kept for API compatibility.
    bool addBox(float minX, float minY, float minZ, float maxX, float maxY, float maxZ,
                float absL, float absM, float absH, float scatter,
                float txL, float txM, float txH, bool inward) {
        if (!alive() || !requireSimulation("addBox")) return false;
        if (!finite3(minX, minY, minZ) || !finite3(maxX, maxY, maxZ)) {
            return fail("addBox: non-finite bounds");
        }

        IPLMaterial mat{};
        mat.absorption[0] = absL;
        mat.absorption[1] = absM;
        mat.absorption[2] = absH;
        mat.scattering = scatter;
        mat.transmission[0] = txL;
        mat.transmission[1] = txM;
        mat.transmission[2] = txH;

        const IPLVector3 v[8] = {
            {minX, minY, minZ}, {maxX, minY, minZ}, {maxX, maxY, minZ}, {minX, maxY, minZ},
            {minX, minY, maxZ}, {maxX, minY, maxZ}, {maxX, maxY, maxZ}, {minX, maxY, maxZ},
        };
        // a-b-c-d counter-clockwise when viewed along the outward normal
        const int faces[6][4] = {
            {0, 3, 2, 1},  // -Z
            {4, 5, 6, 7},  // +Z
            {0, 4, 7, 3},  // -X
            {1, 2, 6, 5},  // +X
            {0, 1, 5, 4},  // -Y
            {3, 7, 6, 2},  // +Y
        };

        IPLVector3 vertices[24];
        IPLTriangle triangles[12];
        IPLint32 materialIndices[12] = {};
        for (int f = 0; f < 6; ++f) {
            const int base = f * 4;
            for (int k = 0; k < 4; ++k) vertices[base + k] = v[faces[f][k]];
            if (inward) {
                triangles[f * 2] = IPLTriangle{{base + 0, base + 2, base + 1}};
                triangles[f * 2 + 1] = IPLTriangle{{base + 0, base + 3, base + 2}};
            } else {
                triangles[f * 2] = IPLTriangle{{base + 0, base + 1, base + 2}};
                triangles[f * 2 + 1] = IPLTriangle{{base + 0, base + 2, base + 3}};
            }
        }

        IPLStaticMeshSettings meshSettings{};
        meshSettings.numVertices = 24;
        meshSettings.numTriangles = 12;
        meshSettings.numMaterials = 1;
        meshSettings.vertices = vertices;
        meshSettings.triangles = triangles;
        meshSettings.materialIndices = materialIndices;
        meshSettings.materials = &mat;
        return addStaticMesh(meshSettings);
    }

    // Add a static triangle mesh. `vertices` holds xyz triples, `triangles` index triples,
    // `materialIndices` one material per triangle and `materials` 7 floats per material
    // (absorption low/mid/high, scattering, transmission low/mid/high), like addBox.
    bool addMesh(const float* vertices, int numVertices, const int* triangles, int numTriangles,
                 const int* materialIndices, const float* materials, int numMaterials) {
        if (!alive() || !requireSimulation("addMesh")) return false;
        if (numVertices <= 0 || numTriangles <= 0 || numMaterials <= 0) {
            return fail("addMesh: empty mesh");
        }
        if (!vertices || !triangles || !materialIndices || !materials) {
            return fail("addMesh: null array");
        }
        for (int i = 0; i < numVertices; ++i) {
            if (!finite3(vertices[i * 3], vertices[i * 3 + 1], vertices[i * 3 + 2])) {
                return fail("addMesh: non-finite vertex " + std::to_string(i));
            }
        }
        for (int i = 0; i < numTriangles * 3; ++i) {
            if (triangles[i] < 0 || triangles[i] >= numVertices) {
                return fail("addMesh: triangle index out of range");
            }
        }
        for (int i = 0; i < numTriangles; ++i) {
            if (materialIndices[i] < 0 || materialIndices[i] >= numMaterials) {
                return fail("addMesh: material index out of range");
            }
        }

        std::vector<IPLMaterial> mats(static_cast<size_t>(numMaterials));
        for (int m = 0; m < numMaterials; ++m) {
            const float* q = materials + m * 7;
            mats[m].absorption[0] = q[0];
            mats[m].absorption[1] = q[1];
            mats[m].absorption[2] = q[2];
            mats[m].scattering = q[3];
            mats[m].transmission[0] = q[4];
            mats[m].transmission[1] = q[5];
            mats[m].transmission[2] = q[6];
        }

        // IPLVector3 / IPLTriangle are plain float[3] / int[3] structs.
        static_assert(sizeof(IPLVector3) == 3 * sizeof(float), "IPLVector3 layout");
        static_assert(sizeof(IPLTriangle) == 3 * sizeof(int), "IPLTriangle layout");

        IPLStaticMeshSettings meshSettings{};
        meshSettings.numVertices = numVertices;
        meshSettings.numTriangles = numTriangles;
        meshSettings.numMaterials = numMaterials;
        meshSettings.vertices = const_cast<IPLVector3*>(reinterpret_cast<const IPLVector3*>(vertices));
        meshSettings.triangles = const_cast<IPLTriangle*>(reinterpret_cast<const IPLTriangle*>(triangles));
        meshSettings.materialIndices = const_cast<IPLint32*>(materialIndices);
        meshSettings.materials = mats.data();
        return addStaticMesh(meshSettings);
    }

#ifndef STEAMAUDIO_CAPI
    // Embind form: Float32Array vertices, Int32Array triangles / materialIndices, Float32Array materials.
    bool addMeshArrays(val vertices, val triangles, val materialIndices, val materials) {
        const std::vector<float> v = convertJSArrayToNumberVector<float>(vertices);
        const std::vector<int> t = convertJSArrayToNumberVector<int>(triangles);
        const std::vector<int> mi = convertJSArrayToNumberVector<int>(materialIndices);
        const std::vector<float> m = convertJSArrayToNumberVector<float>(materials);
        if (v.size() % 3 || t.size() % 3 || m.size() % 7 || mi.size() != t.size() / 3) {
            return fail("addMesh: array sizes do not match");
        }
        return addMesh(v.data(), static_cast<int>(v.size() / 3), t.data(), static_cast<int>(t.size() / 3),
                       mi.data(), m.data(), static_cast<int>(m.size() / 7));
    }
#endif

    bool commitScene() {
        if (!alive()) return false;
        if (scene_ && sceneDirty_) {
            iplSceneCommit(scene_);
            sceneDirty_ = false;
        }
        return true;
    }

    // Returns the source id, or -1. Ids of removed sources are reused with a new generation,
    // so a stale id fails instead of addressing the new source. Worlds that apply the same
    // add / remove sequence hand out the same ids (simulating and rendering instances).
    int addSource(float x, float y, float z) {
        if (!alive()) return -1;
        if (!finite3(x, y, z)) {
            fail("addSource: non-finite position");
            return -1;
        }

        int slot = -1;
        if (!free_.empty()) {
            slot = free_.back();
        } else if (static_cast<int>(slots_.size()) < config_.maxSources) {
            slot = static_cast<int>(slots_.size());
        } else {
            // Steam Audio silently drops reflections for sources beyond maxNumSources.
            fail("addSource: maxSources (" + std::to_string(config_.maxSources) +
                 ") reached; remove a source or raise WorldConfig.maxSources");
            return -1;
        }
        if (!commitScene()) return -1;

        if (slot == static_cast<int>(slots_.size())) {
            slots_.emplace_back();
        }
        SourceState& src = slots_[static_cast<size_t>(slot)];
        if (!createSource(src)) {
            releaseSource(src);
            if (slot == static_cast<int>(slots_.size()) - 1 && free_.empty()) {
                slots_.pop_back();
            }
            return -1;
        }
        if (!free_.empty()) free_.pop_back();

        src.live = true;
        src.active = true;
        src.position = {x, y, z};
        src.ahead = {0, 0, -1};
        src.up = {0, 1, 0};
        src.params = SimParams{};
        src.smoothInit = false;
        src.input.assign(static_cast<size_t>(config_.frameSize), 0.0f);
        src.gain = src.targetGain = 1.0f;
        ++numLive_;
        return makeId(slot, src.generation);
    }

    // Releases the source's effects; its id becomes invalid.
    bool removeSource(int id) {
        SourceState* src = sourceAt(id);
        if (!src) return false;
        releaseSource(*src);
        if (simulator_) iplSimulatorCommit(simulator_);
        src->live = false;
        src->generation = (src->generation + 1) & kGenerationMask;
        free_.push_back(id & kSlotMask);
        --numLive_;
        return true;
    }

    bool setListener(float x, float y, float z,
                     float aheadX, float aheadY, float aheadZ,
                     float upX, float upY, float upZ) {
        if (!alive()) return false;
        if (!finite3(x, y, z) || !finite3(aheadX, aheadY, aheadZ) || !finite3(upX, upY, upZ)) {
            return fail("setListener: non-finite pose");
        }
        listener_ = makeCoords({x, y, z}, {aheadX, aheadY, aheadZ}, {upX, upY, upZ});
        return true;
    }

    bool setSourcePosition(int id, float x, float y, float z) {
        SourceState* src = sourceAt(id);
        if (!src) return false;
        if (!finite3(x, y, z)) return fail("setSourcePosition: non-finite position");
        src->position = {x, y, z};
        return true;
    }

    // Position + orientation (ahead / up need not be normalized). The orientation feeds the
    // simulation (directivity, see Steam Audio IPLSimulationInputs.source).
    bool setSourcePose(int id, float x, float y, float z,
                       float aheadX, float aheadY, float aheadZ,
                       float upX, float upY, float upZ) {
        SourceState* src = sourceAt(id);
        if (!src) return false;
        if (!finite3(x, y, z) || !finite3(aheadX, aheadY, aheadZ) || !finite3(upX, upY, upZ)) {
            return fail("setSourcePose: non-finite pose");
        }
        src->position = {x, y, z};
        src->ahead = {aheadX, aheadY, aheadZ};
        src->up = {upX, upY, upZ};
        return true;
    }

    // Gain applied to the source input by render(), ramped linearly over the next frame.
    bool setSourceGain(int id, float gain) {
        SourceState* src = sourceAt(id);
        if (!src) return false;
        if (!std::isfinite(gain) || gain < 0.0f) return fail("setSourceGain: gain must be finite and >= 0");
        src->targetGain = gain;
        return true;
    }

    // Applies `count` records of kUpdateStride floats (id, pos[3], ahead[3], up[3], gain, active):
    // one call per tick instead of one per source and property. Records with an unknown id or
    // non-finite values are skipped. Returns the number of applied records.
    int updateSources(const float* records, int count) {
        if (!alive()) return -1;
        if (count > 0 && !records) {
            fail("updateSources: null buffer");
            return -1;
        }
        int applied = 0;
        for (int r = 0; r < count; ++r) {
            const float* q = records + r * kUpdateStride;
            SourceState* src = findSource(static_cast<int>(q[0]));
            if (!src || !finite3(q[1], q[2], q[3]) || !finite3(q[4], q[5], q[6]) || !finite3(q[7], q[8], q[9]) ||
                !std::isfinite(q[10]) || q[10] < 0.0f) {
                continue;
            }
            src->position = {q[1], q[2], q[3]};
            src->ahead = {q[4], q[5], q[6]};
            src->up = {q[7], q[8], q[9]};
            src->targetGain = q[10];
            src->active = q[11] != 0.0f;
            ++applied;
        }
        return applied;
    }

    // Inactive sources are skipped by simulate() (no ray tracing cost) and should not be
    // processed. Call resetSource() before processing it again to avoid stale tails.
    bool setSourceActive(int id, bool active) {
        SourceState* src = sourceAt(id);
        if (!src) return false;
        src->active = active;
        return true;
    }

    // 1 active, 0 inactive, -1 invalid id.
    int isSourceActive(int id) {
        SourceState* src = sourceAt(id);
        if (!src) return -1;
        return src->active ? 1 : 0;
    }

    // Clear effect history and smoothing state (e.g. after a source was muted for a while).
    bool resetSource(int id) {
        SourceState* src = sourceAt(id);
        if (!src) return false;
        if (src->direct) iplDirectEffectReset(src->direct);
        if (src->reflection) iplReflectionEffectReset(src->reflection);
        if (src->binaural) iplBinauralEffectReset(src->binaural);
        src->decorrelator.reset();
        src->smoothInit = false;
        return true;
    }

    // Switch between per-source, listener-centric and no reverb. Creates the per-source
    // reflection effects when switching to source mode (allocates: not on the audio thread).
    bool setReverbMode(int mode) {
        if (!alive()) return false;
        if (mode < kReverbOff || mode > kReverbSource) {
            return fail("setReverbMode: unknown mode " + std::to_string(mode));
        }
        if (mode != kReverbOff && !config_.enableReflections) {
            return fail("setReverbMode: reflections are disabled for this world");
        }
        if (mode == kReverbSource) {
            for (SourceState& src : slots_) {
                if (src.live && !src.reflection && !createSourceReverb(src)) return false;
            }
        }
        if (mode == kReverbListener && listenerReverb_) {
            iplReflectionEffectReset(listenerReverb_);
            listenerDecorrelator_.reset();
        }
        reverbMode_ = mode;
        return true;
    }

    // Run physics sims. Reflections are heavier — call less often from JS if needed.
    // reflectionBudget > 0 (per-source reverb): reflections for at most that many active sources
    // per call, round-robin; the others keep their last reverb times.
    bool simulate(bool runReflections, int reflectionBudget = 0) {
        if (!alive() || !requireSimulation("simulate") || !commitScene()) return false;
        const bool reflections = runReflections && config_.enableReflections && reverbMode_ != kReverbOff;
        const bool perSource = reverbMode_ == kReverbSource;
        pickReflectionSources(reflections && perSource, reflectionBudget);
        const auto direct = static_cast<IPLDirectSimulationFlags>(
            IPL_DIRECTSIMULATIONFLAGS_DISTANCEATTENUATION |
            IPL_DIRECTSIMULATIONFLAGS_AIRABSORPTION |
            IPL_DIRECTSIMULATIONFLAGS_OCCLUSION |
            IPL_DIRECTSIMULATIONFLAGS_TRANSMISSION);

        for (SourceState& src : slots_) {
            if (!src.live) continue;
            IPLSimulationInputs inputs{};
            if (src.active) {
                inputs.flags = static_cast<IPLSimulationFlags>(
                    IPL_SIMULATIONFLAGS_DIRECT | (src.reflectNow ? IPL_SIMULATIONFLAGS_REFLECTIONS : 0));
                inputs.directFlags = direct;
            }
            inputs.source = makeCoords(src.position, src.ahead, src.up);
            inputs.distanceAttenuationModel.type = IPL_DISTANCEATTENUATIONTYPE_INVERSEDISTANCE;
            inputs.distanceAttenuationModel.minDistance = tuning_.minDistance;
            inputs.airAbsorptionModel.type = IPL_AIRABSORPTIONTYPE_DEFAULT;
            inputs.occlusionType = IPL_OCCLUSIONTYPE_VOLUMETRIC;
            inputs.occlusionRadius = tuning_.occlusionRadius;
            inputs.numOcclusionSamples = config_.numOcclusionSamples;
            inputs.numTransmissionRays = config_.numTransmissionRays;
            inputs.reverbScale[0] = inputs.reverbScale[1] = inputs.reverbScale[2] = 1.0f;
            iplSourceSetInputs(src.handle, simFlags(), &inputs);
        }

        if (listenerSource_) {
            // A reflections-only source at the listener: its reverb times describe the room
            // the listener is in, shared by every source in listener mode.
            IPLSimulationInputs inputs{};
            inputs.flags = reverbMode_ == kReverbListener ? IPL_SIMULATIONFLAGS_REFLECTIONS
                                                          : static_cast<IPLSimulationFlags>(0);
            inputs.source = listener_;
            inputs.distanceAttenuationModel.type = IPL_DISTANCEATTENUATIONTYPE_DEFAULT;
            inputs.airAbsorptionModel.type = IPL_AIRABSORPTIONTYPE_DEFAULT;
            inputs.reverbScale[0] = inputs.reverbScale[1] = inputs.reverbScale[2] = 1.0f;
            iplSourceSetInputs(listenerSource_, simFlags(), &inputs);
        }

        IPLSimulationSharedInputs shared{};
        shared.listener = listener_;
        shared.numRays = config_.numRays;
        shared.numBounces = config_.numBounces;
        shared.duration = config_.reflectionDuration;
        shared.order = 0;
        shared.irradianceMinDistance = 1.0f;
        iplSimulatorSetSharedInputs(simulator_, simFlags(), &shared);

        iplSimulatorRunDirect(simulator_);
        if (reflections) {
            iplSimulatorRunReflections(simulator_);
        }

        for (SourceState& src : slots_) {
            if (!src.live || !src.active) continue;
            IPLSimulationOutputs outputs{};
            iplSourceGetOutputs(src.handle, simFlags(), &outputs);
            src.params.distanceAttenuation = outputs.direct.distanceAttenuation;
            if (tuning_.normalizeDistance) {
                src.params.distanceAttenuation = std::min(1.0f, src.params.distanceAttenuation * tuning_.minDistance);
            }
            src.params.occlusion = outputs.direct.occlusion;
            for (int i = 0; i < 3; ++i) {
                src.params.air[i] = outputs.direct.airAbsorption[i];
                src.params.transmission[i] = outputs.direct.transmission[i];
            }
            if (reflections && src.reflectNow) {
                for (int i = 0; i < 3; ++i) src.params.reverbTimes[i] = outputs.reflections.reverbTimes[i];
            }
        }
        if (reflections && listenerSource_ && reverbMode_ == kReverbListener) {
            IPLSimulationOutputs outputs{};
            iplSourceGetOutputs(listenerSource_, IPL_SIMULATIONFLAGS_REFLECTIONS, &outputs);
            for (int i = 0; i < 3; ++i) listenerParams_.reverbTimes[i] = outputs.reflections.reverbTimes[i];
        }
        return true;
    }

    // NaN for an invalid id.
    float getOcclusion(int id) {
        SourceState* src = sourceAt(id);
        return src ? src->params.occlusion : NAN;
    }

    // Mono input frame (frameSize floats) and interleaved stereo output (2 * frameSize floats)
    // as raw wasm memory pointers.
    float* inputData() { return alive() ? monoIn_.data[0] : nullptr; }
    const float* outputData() { return alive() ? interleaved_.data() : nullptr; }

    // Packed snapshot of listener + per-source parameters (see kParamHeader / kParamStride):
    // a simulating instance exports it, a rendering instance (another thread) imports it.
    int paramsSize() const { return kParamHeader + kParamStride * numLive_; }
    // Largest packet this world can export (for preallocated shared buffers).
    int paramsCapacity() const { return kParamHeader + kParamStride * config_.maxSources; }

    // Writes paramsSize() floats to `p`.
    int exportParamsTo(float* p) {
        if (!alive()) return -1;
        if (!p) {
            fail("exportParams: null buffer");
            return -1;
        }
        std::fill(p, p + paramsSize(), 0.0f);
        p[0] = static_cast<float>(kAbiVersion);
        p[1] = static_cast<float>(numLive_);
        const IPLVector3 l[3] = {listener_.origin, listener_.ahead, listener_.up};
        for (int k = 0; k < 3; ++k) {
            p[2 + k * 3] = l[k].x;
            p[3 + k * 3] = l[k].y;
            p[4 + k * 3] = l[k].z;
        }
        for (int i = 0; i < 3; ++i) p[11 + i] = listenerParams_.reverbTimes[i];

        float* q = p + kParamHeader;
        for (size_t s = 0; s < slots_.size(); ++s) {
            const SourceState& src = slots_[s];
            if (!src.live) continue;
            q[0] = static_cast<float>(makeId(static_cast<int>(s), src.generation));
            q[1] = src.active ? 1.0f : 0.0f;
            q[2] = src.position.x;
            q[3] = src.position.y;
            q[4] = src.position.z;
            q[5] = src.params.distanceAttenuation;
            q[6] = src.params.occlusion;
            for (int i = 0; i < 3; ++i) {
                q[7 + i] = src.params.air[i];
                q[10 + i] = src.params.transmission[i];
                q[13 + i] = src.params.reverbTimes[i];
            }
            q += kParamStride;
        }
        return paramsSize();
    }

    // Applies `count` floats produced by exportParamsTo() on another instance. Records are
    // matched by source id; ids that are not live here are skipped. Activity flags are not
    // imported (the renderer owns its own mute state). Returns the number of matched records.
    int importParamsFrom(const float* p, size_t count) {
        if (!alive()) return -1;
        if (!p || count < static_cast<size_t>(kParamHeader)) {
            fail("importParams: packet too short");
            return -1;
        }
        if (p[0] != static_cast<float>(kAbiVersion)) {
            fail("importParams: packet abi " + std::to_string(static_cast<int>(p[0])) + ", expected " +
                 std::to_string(kAbiVersion));
            return -1;
        }
        if (!(p[1] >= 0.0f) || p[1] > static_cast<float>(kMaxSlots)) {
            fail("importParams: bad record count");
            return -1;
        }
        const auto n = static_cast<size_t>(p[1]);
        if (count < kParamHeader + kParamStride * n) {
            fail("importParams: packet too short for its record count");
            return -1;
        }
        if (finite3(p[2], p[3], p[4])) {
            listener_ = makeCoords({p[2], p[3], p[4]}, {p[5], p[6], p[7]}, {p[8], p[9], p[10]});
        }
        for (int i = 0; i < 3; ++i) listenerParams_.reverbTimes[i] = p[11 + i];

        int matched = 0;
        for (size_t r = 0; r < n; ++r) {
            const float* q = p + kParamHeader + kParamStride * r;
            SourceState* src = findSource(static_cast<int>(q[0]));
            if (!src) continue;
            if (finite3(q[2], q[3], q[4])) src->position = {q[2], q[3], q[4]};
            src->params.distanceAttenuation = q[5];
            src->params.occlusion = q[6];
            for (int i = 0; i < 3; ++i) {
                src->params.air[i] = q[7 + i];
                src->params.transmission[i] = q[10 + i];
                src->params.reverbTimes[i] = q[13 + i];
            }
            ++matched;
        }
        return matched;
    }

#ifndef STEAMAUDIO_CAPI
    // The returned view aliases wasm memory: copy it (e.g. .slice()) before the next call.
    val exportParams() {
        packed_.assign(paramsSize(), 0.0f);
        exportParamsTo(packed_.data());
        return val(typed_memory_view(packed_.size(), packed_.data()));
    }

    int importParams(val packed) {
        packed_ = convertJSArrayToNumberVector<float>(packed);
        return importParamsFrom(packed_.data(), packed_.size());
    }

    // Mono input frame for process(). Write frameSize samples into it, then call process().
    // NOTE: views detach if wasm memory grows; re-fetch when byteLength becomes 0.
    val inputView() {
        return val(typed_memory_view(static_cast<size_t>(config_.frameSize), monoIn_.data[0]));
    }

    // Interleaved stereo result of the last process() call (2 * frameSize floats).
    val outputView() {
        return val(typed_memory_view(interleaved_.size(), interleaved_.data()));
    }

    // Planar result of the last process() call; channel 0 = left, 1 = right.
    val outputChannelView(int channel) {
        if (channel < 0 || channel > 1) throw std::runtime_error("channel must be 0 or 1");
        return val(typed_memory_view(static_cast<size_t>(config_.frameSize), mixStereo_.data[channel]));
    }
#endif

    // Render the frame in inputView() for one source → outputView() / outputChannelView().
    // In listener reverb mode the output is the direct path only; the wet send is added to
    // the shared reverb, which processReverb() renders once per frame.
    bool process(int id) {
        SourceState* src = sourceAt(id);
        if (!src) return false;
        renderSource(*src);
        iplAudioBufferInterleave(context_, &mixStereo_, interleaved_.data());
        return true;
    }

    // Listener reverb mode: renders the wet sends accumulated by process() since the last
    // call into outputView() (stereo), then clears them. Call once per frame, after the
    // sources. Writes silence in the other modes.
    bool processReverb() {
        if (!alive()) return false;
        renderReverb();
        iplAudioBufferInterleave(context_, &mixStereo_, interleaved_.data());
        return true;
    }

    // Renders every live, active source from its own input buffer (sourceInput(id)) with its
    // gain ramp, plus the shared reverb in listener mode, into one planar stereo mix
    // (renderOutput(0 / 1)). One call per frame replaces process() + processReverb() and the
    // per-source copies in JS. Source inputs are cleared afterwards: a source whose host did
    // not write a new frame renders silence, not the old frame again. Do not mix with
    // process() in the same frame (they share the reverb send).
    bool render() {
        if (!alive()) return false;
        const int n = config_.frameSize;
        float* ML = master_.data[0];
        float* MR = master_.data[1];
        std::memset(ML, 0, sizeof(float) * n);
        std::memset(MR, 0, sizeof(float) * n);

        float* mono = monoIn_.data[0];
        for (SourceState& src : slots_) {
            if (!src.live || !src.active) continue;
            const float g0 = src.gain;
            const float step = (src.targetGain - g0) / static_cast<float>(n);
            float* in = src.input.data();
            for (int i = 0; i < n; ++i) {
                mono[i] = in[i] * (g0 + step * static_cast<float>(i + 1));
            }
            std::memset(in, 0, sizeof(float) * n);
            src.gain = src.targetGain;

            renderSource(src);
            addInto(ML, MR, n);
        }

        if (reverbMode_ == kReverbListener && listenerReverb_) {
            renderReverb();
            addInto(ML, MR, n);
        }
        return true;
    }

    // Mono input frame of one source for render() (frameSize floats), nullptr for an invalid id.
    float* sourceInputData(int id) {
        SourceState* src = sourceAt(id);
        return src ? src->input.data() : nullptr;
    }

    // Planar result of the last render(): channel 0 = left, 1 = right.
    const float* renderOutputData(int channel) {
        if (!alive()) return nullptr;
        if (channel < 0 || channel > 1) {
            fail("channel must be 0 or 1");
            return nullptr;
        }
        return master_.data[channel];
    }

    // Steam Audio parameter smoothing and effects for one source, mono input in monoIn_ →
    // mixStereo_ (and the shared reverb send in listener mode).
    void renderSource(SourceState& src) {
        const int n = config_.frameSize;
        const float period = static_cast<float>(n) / static_cast<float>(config_.sampleRate);

        // --- Smooth simulation results per frame (raw updates zipper otherwise) ---
        if (!src.smoothInit) {
            src.smooth = src.params;
            src.smoothInit = true;
        } else {
            const float aDir = smoothingAlpha(tuning_.directSmoothing, period);
            const float aOcc = smoothingAlpha(tuning_.occlusionSmoothing, period);
            const float aRev = smoothingAlpha(tuning_.reverbSmoothing, period);
            lerpToward(src.smooth.distanceAttenuation, src.params.distanceAttenuation, aDir);
            lerpToward(src.smooth.occlusion, src.params.occlusion, aOcc);
            for (int i = 0; i < 3; ++i) {
                lerpToward(src.smooth.air[i], src.params.air[i], aDir);
                lerpToward(src.smooth.transmission[i], src.params.transmission[i], aDir);
                lerpToward(src.smooth.reverbTimes[i], src.params.reverbTimes[i], aRev);
            }
        }
        const SimParams& sp = src.smooth;

        // --- Direct path ---
        IPLDirectEffectParams directParams{};
        directParams.flags = static_cast<IPLDirectEffectFlags>(
            IPL_DIRECTEFFECTFLAGS_APPLYDISTANCEATTENUATION |
            IPL_DIRECTEFFECTFLAGS_APPLYAIRABSORPTION |
            IPL_DIRECTEFFECTFLAGS_APPLYOCCLUSION |
            IPL_DIRECTEFFECTFLAGS_APPLYTRANSMISSION);
        directParams.transmissionType = tuning_.freqIndependentTransmission
            ? IPL_TRANSMISSIONTYPE_FREQINDEPENDENT
            : IPL_TRANSMISSIONTYPE_FREQDEPENDENT;
        directParams.distanceAttenuation = std::max(sp.distanceAttenuation, tuning_.distanceFloor);
        directParams.occlusion = sp.occlusion;
        const float airFloor[3] = {tuning_.airFloorLow, tuning_.airFloorMid, tuning_.airFloorHigh};
        for (int i = 0; i < 3; ++i) {
            directParams.airAbsorption[i] = std::max(sp.air[i], airFloor[i]);
            directParams.transmission[i] = std::max(sp.transmission[i], tuning_.transmissionFloor);
        }
        iplDirectEffectApply(src.direct, &directParams, &monoIn_, &directMono_);

        IPLBinauralEffectParams binauralParams{};
        binauralParams.direction = relativeDirection(src.position);
        binauralParams.interpolation = IPL_HRTFINTERPOLATION_BILINEAR;
        binauralParams.spatialBlend = 1.0f;
        binauralParams.hrtf = hrtf_;
        binauralParams.peakDelays = nullptr;
        iplBinauralEffectApply(src.binaural, &binauralParams, &directMono_, &mixStereo_);

        // --- Reflections (parametric, mono) ---
        const bool perSource = reverbMode_ == kReverbSource && src.reflection;
        const bool shared = reverbMode_ == kReverbListener && listenerReverb_;
        if (perSource || shared) {
            float wetIn = tuning_.reflectionsGain;
            if (tuning_.reflectionsFollowDistance) {
                wetIn *= std::max(sp.distanceAttenuation, tuning_.reflectionsDistanceFloor);
            }
            if (tuning_.reflectionsFollowOcclusion) {
                const float through = sp.occlusion + (1.0f - sp.occlusion) * sp.transmission[1];
                wetIn *= std::max(through, tuning_.reflectionsOcclusionFloor);
            }
            const float wetOut = 1.0f + (1.0f - sp.occlusion) * tuning_.occludedWetBoost;
            const float* in = monoIn_.data[0];

            if (shared) {
                // The reverb is linear: the per-source output boost can go into the send.
                float* send = reverbSend_.data[0];
                const float g = wetIn * wetOut;
                for (int i = 0; i < n; ++i) send[i] += in[i] * g;
            } else {
                float* rin = reflectIn_.data[0];
                for (int i = 0; i < n; ++i) rin[i] = in[i] * wetIn;
                applyReverb(src.reflection, sp.reverbTimes, reflectIn_);
                src.decorrelator.mixInto(reflectOut_.data[0], n, tuning_.reverbWidth, wetOut,
                                         mixStereo_.data[0], mixStereo_.data[1]);
            }
        }
    }

    // Shared reverb (listener mode) of the accumulated sends → mixStereo_, clears the sends.
    // Silence in the other modes.
    void renderReverb() {
        const int n = config_.frameSize;
        std::memset(mixStereo_.data[0], 0, sizeof(float) * n);
        std::memset(mixStereo_.data[1], 0, sizeof(float) * n);
        if (reverbMode_ == kReverbListener && listenerReverb_) {
            const float period = static_cast<float>(n) / static_cast<float>(config_.sampleRate);
            const float aRev = smoothingAlpha(tuning_.reverbSmoothing, period);
            if (!listenerSmoothInit_) {
                listenerSmooth_ = listenerParams_;
                listenerSmoothInit_ = true;
            }
            for (int i = 0; i < 3; ++i) lerpToward(listenerSmooth_.reverbTimes[i], listenerParams_.reverbTimes[i], aRev);
            applyReverb(listenerReverb_, listenerSmooth_.reverbTimes, reverbSend_);
            listenerDecorrelator_.mixInto(reflectOut_.data[0], n, tuning_.reverbWidth, 1.0f,
                                          mixStereo_.data[0], mixStereo_.data[1]);
        }
        std::memset(reverbSend_.data[0], 0, sizeof(float) * n);
    }

    void destroy() {
        if (!context_) {
            return;
        }
        for (SourceState& src : slots_) {
            releaseSource(src);
        }
        slots_.clear();
        free_.clear();
        numLive_ = 0;
        if (listenerSource_) {
            iplSourceRemove(listenerSource_, simulator_);
            iplSourceRelease(&listenerSource_);
        }
        if (listenerReverb_) iplReflectionEffectRelease(&listenerReverb_);
        if (simulator_) {
            iplSimulatorCommit(simulator_);
        }

        for (IPLAudioBuffer* b : {&monoIn_, &directMono_, &reflectIn_, &reflectOut_, &reverbSend_, &mixStereo_, &master_}) {
            if (b->data) {
                iplAudioBufferFree(context_, b);
                *b = {};
            }
        }

        for (IPLStaticMesh& m : meshes_) {
            if (m) {
                iplStaticMeshRemove(m, scene_);
                iplStaticMeshRelease(&m);
            }
        }
        meshes_.clear();
        if (simulator_) iplSimulatorRelease(&simulator_);
        if (scene_) iplSceneRelease(&scene_);
        if (hrtf_) iplHRTFRelease(&hrtf_);
        iplContextRelease(&context_);
        simulator_ = nullptr;
        scene_ = nullptr;
        hrtf_ = nullptr;
        context_ = nullptr;
    }

    bool isDestroyed() const { return context_ == nullptr; }

    bool fail(const std::string& message) {
        error_ = message;
        return false;
    }

private:
    SteamAudioWorld(const WorldConfig& config, std::nullptr_t) : config_(config) {}

    bool check(IPLerror err, const char* what) {
        if (err == IPL_STATUS_SUCCESS) return true;
        return fail(std::string(what) + " failed: " + ErrorName(err));
    }

    bool init() {
        if (config_.sampleRate <= 0 || config_.frameSize <= 0) {
            return fail("sampleRate and frameSize must be positive");
        }
        if (config_.maxSources <= 0 || config_.maxSources > kMaxSlots) {
            return fail("maxSources must be in 1.." + std::to_string(kMaxSlots));
        }
        if (config_.reverbMode < kReverbOff || config_.reverbMode > kReverbSource) {
            return fail("unknown reverbMode " + std::to_string(config_.reverbMode));
        }
        if (!(config_.reflectionDuration > 0.0f) || config_.numRays <= 0 || config_.numBounces <= 0 ||
            config_.numDiffuseSamples <= 0 || config_.numOcclusionSamples <= 0 || config_.numTransmissionRays <= 0) {
            return fail("reflectionDuration, numRays, numBounces and the sample counts must be positive");
        }
        reverbMode_ = config_.enableReflections ? config_.reverbMode : kReverbOff;

        IPLContextSettings contextSettings{};
        contextSettings.version = STEAMAUDIO_VERSION;
        if (!check(iplContextCreate(&contextSettings, &context_), "iplContextCreate")) return false;

        audioSettings_ = {config_.sampleRate, config_.frameSize};

        IPLHRTFSettings hrtfSettings{};
        hrtfSettings.type = IPL_HRTFTYPE_DEFAULT;
        hrtfSettings.volume = 1.0f;
        if (!check(iplHRTFCreate(context_, &audioSettings_, &hrtfSettings, &hrtf_), "iplHRTFCreate")) return false;

        if (config_.enableSimulation) {
            IPLSceneSettings sceneSettings{};
            sceneSettings.type = IPL_SCENETYPE_DEFAULT;
            if (!check(iplSceneCreate(context_, &sceneSettings, &scene_), "iplSceneCreate")) return false;

            IPLSimulationSettings simSettings{};
            simSettings.flags = simFlags();
            simSettings.sceneType = IPL_SCENETYPE_DEFAULT;
            // Parametric reverb: much cheaper than convolution on WASM, and only needs RT60s,
            // so order 0 (mono energy field) is sufficient.
            simSettings.reflectionType = IPL_REFLECTIONEFFECTTYPE_PARAMETRIC;
            simSettings.maxNumOcclusionSamples = config_.numOcclusionSamples;
            simSettings.maxNumRays = config_.numRays;
            simSettings.numDiffuseSamples = config_.numDiffuseSamples;
            simSettings.maxDuration = config_.reflectionDuration;
            simSettings.maxOrder = 0;
            simSettings.maxNumSources = config_.maxSources + 1;  // + the listener reverb source
            simSettings.numThreads = 1;  // no pthreads; see patches/steam-audio-wasm-sync-threadpool.patch
            simSettings.samplingRate = config_.sampleRate;
            simSettings.frameSize = config_.frameSize;
            if (!check(iplSimulatorCreate(context_, &simSettings, &simulator_), "iplSimulatorCreate")) return false;

            iplSimulatorSetScene(simulator_, scene_);

            if (config_.enableReflections) {
                IPLSourceSettings sourceSettings{};
                sourceSettings.flags = IPL_SIMULATIONFLAGS_REFLECTIONS;
                if (!check(iplSourceCreate(simulator_, &sourceSettings, &listenerSource_), "iplSourceCreate")) {
                    return false;
                }
                iplSourceAdd(listenerSource_, simulator_);
            }
            iplSimulatorCommit(simulator_);
        }

        const int n = config_.frameSize;
        if (!check(iplAudioBufferAllocate(context_, 1, n, &monoIn_), "alloc monoIn") ||
            !check(iplAudioBufferAllocate(context_, 1, n, &directMono_), "alloc directMono") ||
            !check(iplAudioBufferAllocate(context_, 1, n, &reflectIn_), "alloc reflectIn") ||
            !check(iplAudioBufferAllocate(context_, 1, n, &reflectOut_), "alloc reflectOut") ||
            !check(iplAudioBufferAllocate(context_, 1, n, &reverbSend_), "alloc reverbSend") ||
            !check(iplAudioBufferAllocate(context_, 2, n, &mixStereo_), "alloc mixStereo") ||
            !check(iplAudioBufferAllocate(context_, 2, n, &master_), "alloc master")) {
            return false;
        }
        std::memset(monoIn_.data[0], 0, sizeof(float) * n);
        std::memset(reverbSend_.data[0], 0, sizeof(float) * n);
        std::memset(master_.data[0], 0, sizeof(float) * n);
        std::memset(master_.data[1], 0, sizeof(float) * n);
        interleaved_.assign(static_cast<size_t>(2 * n), 0.0f);

        if (config_.enableReflections) {
            if (!createReflectionEffect(&listenerReverb_, kListenerReverbSeed)) return false;
            listenerDecorrelator_.init(config_.sampleRate);
        }

        slots_.reserve(static_cast<size_t>(config_.maxSources));
        listener_ = makeCoords({0, 1.6f, 0}, {0, 0, -1}, {0, 1, 0});
        return true;
    }

    bool addStaticMesh(const IPLStaticMeshSettings& settings) {
        IPLStaticMesh mesh = nullptr;
        if (!check(iplStaticMeshCreate(scene_, const_cast<IPLStaticMeshSettings*>(&settings), &mesh),
                   "iplStaticMeshCreate")) {
            return false;
        }
        iplStaticMeshAdd(mesh, scene_);
        meshes_.push_back(mesh);
        sceneDirty_ = true;
        return true;
    }

    // Steam Audio picks the FDN delay lengths of each parametric reverb with rand() (+0..100
    // samples per delay line). Seeding it first makes the reverb of a slot the same in every
    // world and every run (simulating and rendering instances, tests), while slots still differ.
    bool createReflectionEffect(IPLReflectionEffect* effect, unsigned seed) {
        std::srand(seed);
        // Parametric reverb is mono-in / mono-out: it only writes channel 0.
        IPLReflectionEffectSettings reflectSettings{};
        reflectSettings.type = IPL_REFLECTIONEFFECTTYPE_PARAMETRIC;
        reflectSettings.irSize = irSize();
        reflectSettings.numChannels = 1;
        return check(iplReflectionEffectCreate(context_, &audioSettings_, &reflectSettings, effect),
                     "iplReflectionEffectCreate");
    }

    bool createSourceReverb(SourceState& src) {
        const auto slot = static_cast<unsigned>(&src - slots_.data());
        if (!createReflectionEffect(&src.reflection, kSourceReverbSeed + slot)) return false;
        src.decorrelator.init(config_.sampleRate);
        return true;
    }

    bool createSource(SourceState& src) {
        if (simulator_) {
            IPLSourceSettings sourceSettings{};
            sourceSettings.flags = simFlags();
            if (!check(iplSourceCreate(simulator_, &sourceSettings, &src.handle), "iplSourceCreate")) return false;
            iplSourceAdd(src.handle, simulator_);
            iplSimulatorCommit(simulator_);
        }

        IPLDirectEffectSettings directSettings{};
        directSettings.numChannels = 1;
        if (!check(iplDirectEffectCreate(context_, &audioSettings_, &directSettings, &src.direct),
                   "iplDirectEffectCreate")) {
            return false;
        }

        if (reverbMode_ == kReverbSource && !createSourceReverb(src)) return false;

        IPLBinauralEffectSettings binauralSettings{};
        binauralSettings.hrtf = hrtf_;
        return check(iplBinauralEffectCreate(context_, &audioSettings_, &binauralSettings, &src.binaural),
                     "iplBinauralEffectCreate");
    }

    void applyReverb(IPLReflectionEffect effect, const float* reverbTimes, IPLAudioBuffer& in) {
        IPLReflectionEffectParams reflectParams{};
        reflectParams.type = IPL_REFLECTIONEFFECTTYPE_PARAMETRIC;
        reflectParams.numChannels = 1;
        reflectParams.irSize = irSize();
        for (int i = 0; i < 3; ++i) {
            float t = std::max(reverbTimes[i], tuning_.reverbTimeFloor);
            if (tuning_.reverbTimeMax > 0.0f) t = std::min(t, tuning_.reverbTimeMax);
            reflectParams.reverbTimes[i] = t;
            reflectParams.eq[i] = 1.0f;  // only used by hybrid
        }
        iplReflectionEffectApply(effect, &reflectParams, &in, &reflectOut_, nullptr);
    }

    IPLSimulationFlags simFlags() const {
        return static_cast<IPLSimulationFlags>(
            IPL_SIMULATIONFLAGS_DIRECT | (config_.enableReflections ? IPL_SIMULATIONFLAGS_REFLECTIONS : 0));
    }

    IPLint32 irSize() const {
        return static_cast<IPLint32>(std::ceil(config_.reflectionDuration * config_.sampleRate));
    }

    IPLVector3 relativeDirection(const IPLVector3& position) const {
        const IPLVector3 d{position.x - listener_.origin.x, position.y - listener_.origin.y,
                           position.z - listener_.origin.z};
        if (!(length(d) > 1e-4f)) {
            return {0, 0, -1};  // source at the listener: avoid a NaN direction
        }
        IPLVector3 dir = iplCalculateRelativeDirection(context_, position, listener_.origin,
                                                       listener_.ahead, listener_.up);
        if (!normalize(dir)) dir = {0, 0, -1};
        return dir;
    }

    void addInto(float* L, float* R, int n) const {
        const float* l = mixStereo_.data[0];
        const float* r = mixStereo_.data[1];
        for (int i = 0; i < n; ++i) {
            L[i] += l[i];
            R[i] += r[i];
        }
    }

    // Marks the sources that run per-source reflections in this simulate(): all active ones
    // without a budget, else the next `budget` active ones after the cursor.
    void pickReflectionSources(bool enabled, int budget) {
        for (SourceState& src : slots_) src.reflectNow = false;
        if (!enabled || slots_.empty()) return;
        if (budget <= 0) {
            for (SourceState& src : slots_) src.reflectNow = src.live && src.active;
            return;
        }
        const size_t count = slots_.size();
        size_t cursor = reflectionCursor_ % count;
        int picked = 0;
        for (size_t k = 0; k < count && picked < budget; ++k) {
            SourceState& src = slots_[cursor];
            cursor = (cursor + 1) % count;
            if (src.live && src.active) {
                src.reflectNow = true;
                ++picked;
            }
        }
        reflectionCursor_ = cursor;
    }

    void releaseSource(SourceState& src) {
        if (src.binaural) iplBinauralEffectRelease(&src.binaural);
        if (src.reflection) iplReflectionEffectRelease(&src.reflection);
        if (src.direct) iplDirectEffectRelease(&src.direct);
        if (src.handle) {
            iplSourceRemove(src.handle, simulator_);
            iplSourceRelease(&src.handle);
        }
        src.binaural = nullptr;
        src.reflection = nullptr;
        src.direct = nullptr;
        src.handle = nullptr;
    }

    bool alive() {
        if (context_) return true;
        return fail("SteamAudioWorld has been destroyed");
    }

    bool requireSimulation(const char* what) {
        if (simulator_) return true;
        return fail(std::string(what) + ": simulation is disabled for this world");
    }

    static int makeId(int slot, int generation) { return (generation << kSlotBits) | slot; }

    // nullptr when `id` is not a live source of this world (no error message).
    SourceState* findSource(int id) {
        if (id < 0) return nullptr;
        const auto slot = static_cast<size_t>(id & kSlotMask);
        if (slot >= slots_.size()) return nullptr;
        SourceState& src = slots_[slot];
        if (!src.live || src.generation != ((id >> kSlotBits) & kGenerationMask) ||
            (id >> kSlotBits) > kGenerationMask) {
            return nullptr;
        }
        return &src;
    }

    SourceState* sourceAt(int id) {
        if (!alive()) return nullptr;
        SourceState* src = findSource(id);
        if (!src) fail("invalid source id " + std::to_string(id));
        return src;
    }

    WorldConfig config_;
    Tuning tuning_;
    std::string error_;
    int reverbMode_ = kReverbSource;
    bool sceneDirty_ = false;
    IPLContext context_ = nullptr;
    IPLHRTF hrtf_ = nullptr;
    IPLScene scene_ = nullptr;
    IPLSimulator simulator_ = nullptr;
    IPLSource listenerSource_ = nullptr;  // reflections-only source at the listener
    IPLReflectionEffect listenerReverb_ = nullptr;
    Decorrelator listenerDecorrelator_;
    SimParams listenerParams_;
    SimParams listenerSmooth_;
    bool listenerSmoothInit_ = false;
    IPLAudioSettings audioSettings_{};
    IPLCoordinateSpace3 listener_{};
    IPLAudioBuffer monoIn_{};
    IPLAudioBuffer directMono_{};
    IPLAudioBuffer reflectIn_{};
    IPLAudioBuffer reflectOut_{};
    IPLAudioBuffer reverbSend_{};  // listener mode: sum of the wet sends of this frame
    IPLAudioBuffer mixStereo_{};
    IPLAudioBuffer master_{};      // render(): sum of all sources + shared reverb
    std::vector<float> interleaved_;
    std::vector<float> packed_;
    std::vector<IPLStaticMesh> meshes_;
    std::vector<SourceState> slots_;
    std::vector<int> free_;  // removed slots, reused last-in first-out
    int numLive_ = 0;
    size_t reflectionCursor_ = 0;  // next slot for budgeted per-source reflections
};

#ifndef STEAMAUDIO_CAPI
namespace {

void throwIf(SteamAudioWorld& w, bool failed) {
    if (failed) throw std::runtime_error(w.lastError());
}

}  // namespace

EMSCRIPTEN_BINDINGS(steam_audio) {
    constant("ABI_VERSION", kAbiVersion);
    constant("PARAM_HEADER", kParamHeader);
    constant("PARAM_STRIDE", kParamStride);
    constant("UPDATE_STRIDE", kUpdateStride);
    constant("REVERB_OFF", static_cast<int>(kReverbOff));
    constant("REVERB_LISTENER", static_cast<int>(kReverbListener));
    constant("REVERB_SOURCE", static_cast<int>(kReverbSource));

    value_object<WorldConfig>("WorldConfig")
        .field("sampleRate", &WorldConfig::sampleRate)
        .field("frameSize", &WorldConfig::frameSize)
        .field("maxSources", &WorldConfig::maxSources)
        .field("enableSimulation", &WorldConfig::enableSimulation)
        .field("enableReflections", &WorldConfig::enableReflections)
        .field("reflectionDuration", &WorldConfig::reflectionDuration)
        .field("numRays", &WorldConfig::numRays)
        .field("numBounces", &WorldConfig::numBounces)
        .field("numDiffuseSamples", &WorldConfig::numDiffuseSamples)
        .field("numOcclusionSamples", &WorldConfig::numOcclusionSamples)
        .field("numTransmissionRays", &WorldConfig::numTransmissionRays)
        .field("reverbMode", &WorldConfig::reverbMode);

    value_object<Tuning>("Tuning")
        .field("minDistance", &Tuning::minDistance)
        .field("occlusionRadius", &Tuning::occlusionRadius)
        .field("distanceFloor", &Tuning::distanceFloor)
        .field("airFloorLow", &Tuning::airFloorLow)
        .field("airFloorMid", &Tuning::airFloorMid)
        .field("airFloorHigh", &Tuning::airFloorHigh)
        .field("transmissionFloor", &Tuning::transmissionFloor)
        .field("freqIndependentTransmission", &Tuning::freqIndependentTransmission)
        .field("reflectionsGain", &Tuning::reflectionsGain)
        .field("reflectionsFollowDistance", &Tuning::reflectionsFollowDistance)
        .field("reflectionsDistanceFloor", &Tuning::reflectionsDistanceFloor)
        .field("occludedWetBoost", &Tuning::occludedWetBoost)
        .field("reverbTimeFloor", &Tuning::reverbTimeFloor)
        .field("reverbWidth", &Tuning::reverbWidth)
        .field("directSmoothing", &Tuning::directSmoothing)
        .field("occlusionSmoothing", &Tuning::occlusionSmoothing)
        .field("reverbSmoothing", &Tuning::reverbSmoothing)
        .field("reflectionsFollowOcclusion", &Tuning::reflectionsFollowOcclusion)
        .field("reflectionsOcclusionFloor", &Tuning::reflectionsOcclusionFloor)
        .field("reverbTimeMax", &Tuning::reverbTimeMax)
        .field("normalizeDistance", &Tuning::normalizeDistance);

    function("defaultWorldConfig", +[]() { return WorldConfig{}; });
    function("defaultTuning", +[]() { return Tuning{}; });

    class_<SteamAudioWorld>("SteamAudioWorld")
        .constructor<const WorldConfig&>()
        .function("sampleRate", &SteamAudioWorld::sampleRate)
        .function("frameSize", &SteamAudioWorld::frameSize)
        .function("maxSources", &SteamAudioWorld::maxSources)
        .function("numSources", &SteamAudioWorld::numSources)
        .function("reverbMode", &SteamAudioWorld::reverbMode)
        .function("simulationEnabled", &SteamAudioWorld::simulationEnabled)
        .function("version", &SteamAudioWorld::version)
        .function("getTuning", &SteamAudioWorld::getTuning)
        .function("setTuning", &SteamAudioWorld::setTuning)
        .function("addBox", +[](SteamAudioWorld& w, float x0, float y0, float z0, float x1, float y1, float z1,
                                float aL, float aM, float aH, float sc, float tL, float tM, float tH, bool inward) {
            throwIf(w, !w.addBox(x0, y0, z0, x1, y1, z1, aL, aM, aH, sc, tL, tM, tH, inward));
        })
        .function("addMesh", +[](SteamAudioWorld& w, val v, val t, val mi, val m) {
            throwIf(w, !w.addMeshArrays(v, t, mi, m));
        })
        .function("commitScene", +[](SteamAudioWorld& w) { throwIf(w, !w.commitScene()); })
        .function("addSource", +[](SteamAudioWorld& w, float x, float y, float z) {
            const int id = w.addSource(x, y, z);
            throwIf(w, id < 0);
            return id;
        })
        .function("removeSource", +[](SteamAudioWorld& w, int id) { throwIf(w, !w.removeSource(id)); })
        .function("setListener", +[](SteamAudioWorld& w, float x, float y, float z, float ax, float ay, float az,
                                     float ux, float uy, float uz) {
            throwIf(w, !w.setListener(x, y, z, ax, ay, az, ux, uy, uz));
        })
        .function("setSourcePosition", +[](SteamAudioWorld& w, int id, float x, float y, float z) {
            throwIf(w, !w.setSourcePosition(id, x, y, z));
        })
        .function("setSourcePose", +[](SteamAudioWorld& w, int id, float x, float y, float z, float ax, float ay,
                                       float az, float ux, float uy, float uz) {
            throwIf(w, !w.setSourcePose(id, x, y, z, ax, ay, az, ux, uy, uz));
        })
        .function("setSourceActive", +[](SteamAudioWorld& w, int id, bool active) {
            throwIf(w, !w.setSourceActive(id, active));
        })
        .function("isSourceActive", +[](SteamAudioWorld& w, int id) {
            const int active = w.isSourceActive(id);
            throwIf(w, active < 0);
            return active == 1;
        })
        .function("resetSource", +[](SteamAudioWorld& w, int id) { throwIf(w, !w.resetSource(id)); })
        .function("setReverbMode", +[](SteamAudioWorld& w, int mode) { throwIf(w, !w.setReverbMode(mode)); })
        .function("simulate", +[](SteamAudioWorld& w, bool reflections, int budget) {
            throwIf(w, !w.simulate(reflections, budget));
        })
        .function("setSourceGain", +[](SteamAudioWorld& w, int id, float gain) { throwIf(w, !w.setSourceGain(id, gain)); })
        .function("render", +[](SteamAudioWorld& w) { throwIf(w, !w.render()); })
        .function("updateSources", +[](SteamAudioWorld& w, val records) {
            const std::vector<float> r = convertJSArrayToNumberVector<float>(records);
            if (r.size() % kUpdateStride) throw std::runtime_error("updateSources: size is not a multiple of UPDATE_STRIDE");
            const int applied = w.updateSources(r.data(), static_cast<int>(r.size() / kUpdateStride));
            throwIf(w, applied < 0);
            return applied;
        })
        .function("sourceInputView", +[](SteamAudioWorld& w, int id) {
            float* p = w.sourceInputData(id);
            throwIf(w, p == nullptr);
            return val(typed_memory_view(static_cast<size_t>(w.frameSize()), p));
        })
        .function("renderOutputView", +[](SteamAudioWorld& w, int channel) {
            const float* p = w.renderOutputData(channel);
            throwIf(w, p == nullptr);
            return val(typed_memory_view(static_cast<size_t>(w.frameSize()), p));
        })
        .function("getOcclusion", +[](SteamAudioWorld& w, int id) {
            const float occlusion = w.getOcclusion(id);
            throwIf(w, std::isnan(occlusion));
            return occlusion;
        })
        .function("paramsCapacity", &SteamAudioWorld::paramsCapacity)
        .function("exportParams", &SteamAudioWorld::exportParams)
        .function("importParams", +[](SteamAudioWorld& w, val packet) {
            const int matched = w.importParams(packet);
            throwIf(w, matched < 0);
            return matched;
        })
        .function("inputView", &SteamAudioWorld::inputView)
        .function("outputView", &SteamAudioWorld::outputView)
        .function("outputChannelView", &SteamAudioWorld::outputChannelView)
        .function("process", +[](SteamAudioWorld& w, int id) { throwIf(w, !w.process(id)); })
        .function("processReverb", +[](SteamAudioWorld& w) { throwIf(w, !w.processReverb()); })
        .function("destroy", &SteamAudioWorld::destroy)
        .function("isDestroyed", &SteamAudioWorld::isDestroyed);
}
#endif
