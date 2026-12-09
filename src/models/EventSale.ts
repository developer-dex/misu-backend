import { Schema, model } from 'mongoose';

/**
 * A sale at a stall event (a stall held somewhere for a day, with stock taken along).
 * Kept apart from the stall's own orders: it never counts in Sell, Reports or Till now.
 */
const eventSaleSchema = new Schema(
  {
    event: { type: Schema.Types.ObjectId, ref: 'PreorderLink', required: true, index: true },
    items: {
      type: [
        new Schema(
          {
            product: { type: Schema.Types.ObjectId, ref: 'Product', required: true },
            name: { type: String, required: true },
            unitPrice: { type: Number, required: true, min: 0 },
            qty: { type: Number, required: true, min: 1 },
          },
          { _id: false },
        ),
      ],
      required: true,
    },
    subtotal: { type: Number, required: true, min: 0 },
    discount: { type: Number, default: 0, min: 0 },
    total: { type: Number, required: true, min: 0 },
    payment: { type: String, enum: ['cash', 'online'], required: true },
    // Made by the phone for each sale, so a save retried after a dropped connection is not counted twice
    clientId: { type: String },
  },
  { timestamps: true },
);

eventSaleSchema.index({ clientId: 1 }, { unique: true, partialFilterExpression: { clientId: { $type: 'string' } } });

export const EventSale = model('EventSale', eventSaleSchema);
