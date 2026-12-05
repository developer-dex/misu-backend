import { Schema, model } from 'mongoose';

/**
 * A place MISU sells from. Every sale, "made" count and clock run belongs to one.
 * Flavours are shared; a branch can sell one at its own price (`prices`), otherwise
 * at the flavour's menu price.
 */
const branchPriceSchema = new Schema(
  {
    product: { type: Schema.Types.ObjectId, ref: 'Product', required: true },
    price: { type: Number, required: true, min: 0 },
  },
  { _id: false },
);

const branchSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 40 },
    active: { type: Boolean, default: true },
    sortOrder: { type: Number, default: 0 },
    prices: { type: [branchPriceSchema], default: [] },
  },
  { timestamps: true },
);

branchSchema.index({ name: 1 }, { unique: true, collation: { locale: 'en', strength: 2 } });

export const Branch = model('Branch', branchSchema);
