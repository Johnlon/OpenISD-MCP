import { z } from "zod";
import { engine } from "./physics";

const positive = z.number().positive();
const order = z.number().int().min(1).max(24);
const family = z.enum(["butterworth", "linkwitzRiley", "bessel", "sos"]);
const pass = {
  family: family.optional().describe("Filter family. Use family or alignment."),
  alignment: family.optional(),
  order,
  fc: positive.optional().describe("Cutoff frequency in Hz. Use fc, cutoff_hz or frequency_hz."),
  cutoff_hz: positive.optional(),
  frequency_hz: positive.optional(),
  Q: positive.optional().describe("Required for a custom second-order section (sos)."),
};
const chain = { id: z.string().max(100).optional(), enabled: z.boolean().default(true) };
const eq = { fc: positive, Q: positive, gain: z.number() };

export const filterSchema = z.discriminatedUnion("type", [
  z.strictObject({ ...chain, type: z.literal("lowpass"), ...pass }),
  z.strictObject({ ...chain, type: z.literal("highpass"), ...pass }),
  z.strictObject({ ...chain, type: z.literal("allpass"), order, t: positive, Q: positive }),
  z.strictObject({ ...chain, type: z.literal("linkwitz"), f0: positive, Q0: positive, fp: positive, Qp: positive }),
  z.strictObject({ ...chain, type: z.literal("peaking"), ...eq }),
  z.strictObject({ ...chain, type: z.literal("peakHighpass"), fpk: positive, gainPk: z.number() }),
  z.strictObject({ ...chain, type: z.literal("staticGain"), gain: z.number() }),
  z.strictObject({ ...chain, type: z.literal("raisedCosine"), fc: positive, bwOct: positive, gain: z.number() }),
  z.strictObject({ ...chain, type: z.literal("lowshelf"), ...eq }),
  z.strictObject({ ...chain, type: z.literal("highshelf"), ...eq }),
]).transform((filter, ctx) => {
  if (filter.type !== "highpass" && filter.type !== "lowpass") return filter;
  const { family, alignment, fc, cutoff_hz, frequency_hz, Q, ...settings } = filter;
  const selectedFamily = family ?? alignment;
  const cutoff = fc ?? cutoff_hz ?? frequency_hz;
  if (!selectedFamily || (family && alignment && family !== alignment)) {
    ctx.addIssue({ code: "custom", path: ["family"], message: "Supply one filter family or matching family and alignment." });
    return z.NEVER;
  }
  if (cutoff === undefined || [fc, cutoff_hz, frequency_hz].some((value) => value !== undefined && value !== cutoff)) {
    ctx.addIssue({ code: "custom", path: ["fc"], message: "Supply a cutoff frequency. All supplied cutoff fields must agree." });
    return z.NEVER;
  }
  if (selectedFamily === "sos" && Q === undefined) {
    ctx.addIssue({ code: "custom", path: ["Q"], message: "Supply Q for a custom second-order section (sos)." });
    return z.NEVER;
  }
  // An unstated Q is the one a new filter of this type starts with in the app.
  const preset = engine.filters.default(settings.type);
  if (preset.type !== "lowpass" && preset.type !== "highpass") throw new Error(`No pass-filter preset for ${settings.type}.`);
  return { ...settings, family: selectedFamily, fc: cutoff, Q: Q ?? preset.Q };
});
