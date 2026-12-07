import type { FilterOptions } from "shoukaku";
import type { PlayerState } from "./state.js";

export const FILTER_NAMES: string[] = [
  "bassboost",
  "treble",
  "nightcore",
  "vaporwave",
  "8d",
  "karaoke",
  "tremolo",
  "vibrato",
  "rotation",
  "distortion",
  "lowpass",
  "highpass",
  "mono",
  "normalize",
];

export const EQ_PRESETS: Record<string, readonly number[]> = {
  flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  bass: [0.2, 0.16, 0.12, 0.06, 0.02, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  treble: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0.03, 0.08, 0.12, 0.16, 0.18, 0.2],
  pop: [
    0.06, 0.09, 0.06, 0, -0.04, -0.04, 0, 0.04, 0.08, 0.1, 0.09, 0.06, 0.04,
    0.04, 0.03,
  ],
  rock: [
    0.12, 0.09, 0.06, 0.02, -0.04, -0.06, -0.03, 0.03, 0.08, 0.12, 0.13, 0.11,
    0.08, 0.06, 0.05,
  ],
  jazz: [
    0.06, 0.04, 0.02, 0.04, 0.07, 0.08, 0.06, 0.02, 0, 0.03, 0.06, 0.07, 0.05,
    0.03, 0.02,
  ],
  electronic: [
    0.16, 0.14, 0.08, 0.02, -0.04, -0.06, 0, 0.04, 0.08, 0.1, 0.12, 0.14, 0.15,
    0.12, 0.08,
  ],
  classical: [
    0.04, 0.03, 0.02, 0, 0, -0.02, -0.02, 0, 0.02, 0.04, 0.06, 0.08, 0.1, 0.09,
    0.08,
  ],
  vocal: [
    -0.06, -0.05, -0.03, 0, 0.05, 0.1, 0.14, 0.14, 0.1, 0.06, 0.03, 0.02, 0,
    -0.02, -0.04,
  ],
  soft: [
    0.04, 0.03, 0.02, 0.01, 0, 0, -0.02, -0.03, -0.04, -0.05, -0.06, -0.08,
    -0.09, -0.1, -0.12,
  ],
};

export function audioFilters(
  state: Pick<PlayerState, "filters" | "tuning">,
): FilterOptions {
  const f = new Set(state.filters);
  const options: FilterOptions = {};
  const gains = Array.from({ length: 15 }, (_, band) => {
    let gain = state.tuning.equalizer?.[band] ?? 0;
    if (f.has("bassboost") && band <= 3) gain += (4 - band) * 0.045;
    if (f.has("treble") && band >= 10) gain += (band - 9) * 0.035;
    if (f.has("highpass") && band <= 5) gain -= (6 - band) * 0.05;
    return { band, gain: Math.max(-0.25, Math.min(0.25, gain)) };
  });
  const maxBoost = Math.max(0, ...gains.map((b) => b.gain));
  if (gains.some((b) => b.gain !== 0)) {
    options.equalizer = gains;
  }
  const normalize = f.has("normalize") || state.tuning.normalize === true;
  if (maxBoost > 0 || normalize) {
    // Scale filter gain conservatively to preserve headroom when EQ boosts or normalize ceiling are active.
    options.volume = normalize
      ? Math.max(
          0.45,
          Math.min(0.85, Number((0.85 - maxBoost * 1.35).toFixed(3))),
        )
      : 0.65;
  }
  const scale = f.has("nightcore") ? 1.18 : f.has("vaporwave") ? 0.85 : 1;
  if (
    scale !== 1 ||
    state.tuning.pitch ||
    state.tuning.speed ||
    state.tuning.rate
  ) {
    options.timescale = {
      pitch: state.tuning.pitch ?? scale,
      speed: state.tuning.speed ?? scale,
      rate: state.tuning.rate ?? 1,
    };
  }
  if (f.has("8d") || f.has("rotation"))
    options.rotation = { rotationHz: f.has("8d") ? 0.2 : 0.1 };
  if (f.has("karaoke"))
    options.karaoke = {
      level: 0.8,
      monoLevel: 0.8,
      filterBand: 220,
      filterWidth: 100,
    };
  if (f.has("tremolo")) options.tremolo = { frequency: 4, depth: 0.35 };
  if (f.has("vibrato")) options.vibrato = { frequency: 4, depth: 0.25 };
  if (f.has("distortion")) {
    options.distortion = {
      sinOffset: 0,
      sinScale: 0.1,
      cosOffset: 0,
      cosScale: 0,
      tanOffset: 0,
      tanScale: 0,
      offset: 0,
      scale: 0.75,
    };
    options.volume = Math.min(options.volume ?? 1, 0.6);
  }
  if (f.has("lowpass")) options.lowPass = { smoothing: 18 };
  if (f.has("mono")) {
    options.channelMix = {
      leftToLeft: 0.5,
      leftToRight: 0.5,
      rightToLeft: 0.5,
      rightToRight: 0.5,
    };
  }
  return options;
}
