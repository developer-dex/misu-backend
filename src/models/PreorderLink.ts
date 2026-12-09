import { Schema, model } from 'mongoose';

export const EVENT_KINDS = ['preorder', 'stall'] as const;

/**
 * An event, kept apart from the stall's own sales. Two kinds:
 * - 'preorder': a shareable page (/order/<slug>) where people at one place book tiramisu ahead
 * - 'stall': a stall held somewhere, with `stock` taken along and sold on the event's own page
 * Prices are its own `prices`, else the prices of `branch`.
 */
const preorderLinkSchema = new Schema(
  {
    kind: { type: String, enum: EVENT_KINDS, default: 'preorder' },
    place: { type: String, required: true, trim: true, maxlength: 60 },
    // Stall events: how many of each flavour were taken along
    stock: {
      type: [new Schema({ product: { type: Schema.Types.ObjectId, ref: 'Product', required: true }, qty: { type: Number, required: true, min: 0 } }, { _id: false })],
      default: [],
    },
    slug: { type: String, required: true, unique: true },
    branch: { type: Schema.Types.ObjectId, ref: 'Branch', required: true },
    // Flavours on this page, in this order
    products: { type: [{ type: Schema.Types.ObjectId, ref: 'Product' }], default: [] },
    // This page's own price for a flavour; a flavour not listed costs what it does at `branch`
    prices: {
      type: [new Schema({ product: { type: Schema.Types.ObjectId, ref: 'Product', required: true }, price: { type: Number, required: true, min: 0 } }, { _id: false })],
      default: [],
    },
    // A line or two for the people ordering
    message: { type: String, trim: true, maxlength: 500, default: '' },
    // When and where to collect, as written on the page
    pickup: { type: String, trim: true, maxlength: 300, default: '' },
    // Orders stop at this time; null = until it is switched off
    closesAt: { type: Date, default: null },
    // Most tiramisu taken through this page in all; null = no limit
    maxUnits: { type: Number, min: 1, default: null },
    // Most tiramisu in one order
    maxPerOrder: { type: Number, min: 1, max: 50, default: 10 },
    active: { type: Boolean, default: true },
  },
  { timestamps: true },
);

export const PreorderLink = model('PreorderLink', preorderLinkSchema);
