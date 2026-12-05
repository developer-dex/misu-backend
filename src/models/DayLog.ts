import { Schema, model } from 'mongoose';

/** A day at one branch: how many of each flavour were made there. Clock runs are in StallSession. */
const preparedSchema = new Schema(
  {
    product: { type: Schema.Types.ObjectId, ref: 'Product', required: true },
    qty: { type: Number, required: true, min: 0 },
  },
  { _id: false },
);

const dayLogSchema = new Schema(
  {
    day: { type: String, required: true },
    branch: { type: Schema.Types.ObjectId, ref: 'Branch', required: true },
    prepared: { type: [preparedSchema], default: [] },
    // The stall stayed closed this day
    off: { type: Boolean, default: false },
  },
  { timestamps: true },
);

dayLogSchema.index({ day: 1, branch: 1 }, { unique: true });

export const DayLog = model('DayLog', dayLogSchema);

/** Selling or opening on a day marked off means it was not off after all (at that branch). */
export async function clearDayOff(day: string, branch: unknown): Promise<void> {
  await DayLog.updateOne({ day, branch, off: true }, { $set: { off: false } });
}
