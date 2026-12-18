import type { Design } from "./projects";
import { engine } from "./physics";

type Filter = NonNullable<Design["filters"]>[number];
export function dspSettings(filters: readonly Filter[], sampleRate_hz: number) {
  const enabled = filters.map((filter, index) => ({ filter, index })).filter(({ filter }) => filter.enabled);
  const stages = enabled.map(({ filter, index }) => ({ index, type: filter.type, sections: engine.filters.digitalSections(filter, sampleRate_hz) }));
  const unsupported = stages.filter(({ sections }) => sections === null).map(({ index, type }) => ({ index, type }));
  return {
    sampleRate_hz, convention: "y[n] = b0 x[n] + b1 x[n-1] + b2 x[n-2] - a1 y[n-1] - a2 y[n-2]",
    stages: unsupported.length ? null : stages, unsupported,
  };
}
