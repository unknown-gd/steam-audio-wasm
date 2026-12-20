import { createSteamAudioWorld, ReverbMode } from '../js/steam-audio.js';

// Both ends of the packet channel must agree on whose reflections to use.
export function createDemoWorld(module, options) {
  return createSteamAudioWorld(module, {
    ...options,
    reverbMode: ReverbMode.listener,
  });
}
