import { Schema, model } from 'mongoose';

export const PREORDER_STATUSES = ['pending', 'collected', 'cancelled'] as const;
export type PreorderStatus = (typeof PREORDER_STATUSES)[number];

/**
 * A booking made on a pre-order page. Nothing is paid when booking: the customer shows their code,
 * and it is collected on that page's own selling screen with any discount, paid cash or online.
 * Pre-order money is kept apart from the stall's takings and reports.
 */
const preorderSchema = new Schema(
  {
    link: { type: Schema.Types.ObjectId, ref: 'PreorderLink', required: true, index: true },
    // What the customer shows at the stall
    code: { type: String, required: true, unique: true },
    name: { type: String, required: true, trim: true, maxlength: 60 },
    phone: { type: String, required: true, trim: true, maxlength: 20 },
    note: { type: String, trim: true, maxlength: 200, default: '' },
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
    total: { type: Number, required: true, min: 0 },
    status: { type: String, enum: PREORDER_STATUSES, default: 'pending', index: true },
    // Filled in when collected
    discount: { type: Number, min: 0, default: 0 },
    // What was paid: total less discount
    paid: { type: Number, min: 0, default: 0 },
    payment: { type: String, enum: ['cash', 'online', null], default: null },
    collectedAt: { type: Date, default: null },
    // Made by the customer's phone, so a retried submit does not book twice
    clientId: { type: String },
  },
  { timestamps: true },
);

preorderSchema.index({ clientId: 1 }, { unique: true, partialFilterExpression: { clientId: { $type: 'string' } } });

export const Preorder = model('Preorder', preorderSchema);
