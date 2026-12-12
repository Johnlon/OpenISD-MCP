import type { Design } from "./projects";

type Filter = NonNullable<Design["filters"]>[number];
type Polynomial = [number, number, number];

function section(numerator: Polynomial, denominator: Polynomial) {
  // Coefficients are in descending powers of s, with s = (1 - z^-1)/(1 + z^-1).
  const convert = ([p2, p1, p0]: Polynomial) => [p2 + p1 + p0, 2 * (p0 - p2), p2 - p1 + p0];
  const [a0, a1, a2] = convert(denominator);
  const [b0, b1, b2] = convert(numerator);
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

function coefficients(filter: Filter, sampleRate_hz: number) {
  const warp = (f: number) => Math.tan(Math.PI * f / sampleRate_hz);
  const nyquist = sampleRate_hz / 2;
  if (filter.type === "staticGain") {
    return [{ b0: 10 ** (filter.gain / 20), b1: 0, b2: 0, a1: 0, a2: 0 }];
  }
  if (filter.type === "linkwitz") {
    if (Math.max(filter.f0, filter.fp) >= nyquist) return null;
    const w0 = warp(filter.f0);
    const wp = warp(filter.fp);
    return [section([1, w0 / filter.Q0, w0 ** 2], [1, wp / filter.Qp, wp ** 2])];
  }
  if (!("fc" in filter) || filter.fc >= nyquist) return null;
  const w = warp(filter.fc);
  const w2 = w ** 2;
  if (filter.type === "lowpass" || filter.type === "highpass") {
    if (filter.family === "bessel") return null;
    const low = filter.type === "lowpass";
    const secondOrder = (Q: number) => section(low ? [0, 0, w2] : [1, 0, 0], [1, w / Q, w2]);
    if (filter.family === "sos") return [secondOrder(filter.Q)];
    const order = filter.family === "linkwitzRiley" ? filter.order / 2 : filter.order;
    const sections = Array.from({ length: Math.floor(order / 2) }, (_, i) =>
      secondOrder(1 / (2 * Math.sin(Math.PI * (2 * i + 1) / (2 * order)))));
    if (order % 2) {
      const b0 = (low ? w : 1) / (1 + w);
      sections.push({ b0, b1: low ? b0 : -b0, b2: 0, a1: (w - 1) / (w + 1), a2: 0 });
    }
    return filter.family === "linkwitzRiley" ? [...sections, ...sections] : sections;
  }
  if (filter.type === "peaking") {
    const A = 10 ** (filter.gain / 20);
    return [section([1, Math.max(1, A) * w / filter.Q, w2], [1, Math.max(1, 1 / A) * w / filter.Q, w2])];
  }
  if (filter.type === "lowshelf" || filter.type === "highshelf") {
    const A = 10 ** (filter.gain / 40);
    const ww = Math.sqrt(A) * w / filter.Q;
    return filter.type === "lowshelf"
      ? [section([A, A * ww, A * A * w2], [A, ww, w2])]
      : [section([A * A, A * ww, A * w2], [1, ww, A * w2])];
  }
  return null;
}

export function dspSettings(filters: readonly Filter[], sampleRate_hz: number) {
  const enabled = filters.map((filter, index) => ({ filter, index })).filter(({ filter }) => filter.enabled);
  const stages = enabled.map(({ filter, index }) => ({ index, type: filter.type, sections: coefficients(filter, sampleRate_hz) }));
  const unsupported = stages.filter(({ sections }) => sections === null).map(({ index, type }) => ({ index, type }));
  return {
    sampleRate_hz, convention: "y[n] = b0 x[n] + b1 x[n-1] + b2 x[n-2] - a1 y[n-1] - a2 y[n-2]",
    stages: unsupported.length ? null : stages, unsupported,
  };
}
