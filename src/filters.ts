import { z } from "zod";

const positive = z.number().positive();
const order = z.number().int().min(1).max(24);
const pass = {
  family: z.enum(["butterworth", "linkwitzRiley", "bessel", "sos"]),
  order, fc: positive, Q: positive,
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
]);
