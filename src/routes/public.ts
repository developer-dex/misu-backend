import { Router } from 'express';
import { z } from 'zod';
import { Preorder } from '../models/Preorder.js';
import { CLOSED_MESSAGE, bookedUnits, closedReason, findLink, linkFlavours, newCode, preorderJson, preorderLimiter } from '../services/preorders.js';
import { HttpError, objectId, parse } from '../utils/http.js';

/** The pre-order pages anyone with the link can open: no login. Only what the page needs is sent. */
export const publicRouter = Router();

publicRouter.get('/preorder/:slug', async (req, res) => {
  const link = await findLink(String(req.params.slug));
  const booked = await bookedUnits(link._id);
  const closed = closedReason(link, booked);
  res.json({
    place: link.place,
    message: link.message,
    pickup: link.pickup,
    closesAt: link.closesAt,
    maxPerOrder: link.maxPerOrder,
    // Tiramisu still free to book; null = no limit
    left: link.maxUnits === null ? null : Math.max(0, link.maxUnits - booked),
    closed,
    flavours: closed ? [] : await linkFlavours(link),
  });
});

const bookingInput = z.object({
  name: z.string().trim().min(2, 'Enter your name').max(60),
  // Indian mobile: 10 digits, optionally with +91 or 0 in front
  phone: z
    .string()
    .transform((v) => v.replace(/[\s\-()]/g, '').replace(/^(\+91|91|0)(?=\d{10}$)/, ''))
    .pipe(z.string().regex(/^[6-9]\d{9}$/, 'Enter a 10-digit mobile number')),
  note: z.string().trim().max(200).default(''),
  items: z
    .array(z.object({ productId: objectId, qty: z.coerce.number().int().min(1).max(50) }))
    .min(1, 'Pick at least one tiramisu')
    .max(20),
  clientId: z.string().trim().min(8).max(64).optional(),
  // Left empty by people; filled in by bots that fill every box
  website: z.string().max(200).optional(),
});

publicRouter.post('/preorder/:slug', preorderLimiter, async (req, res) => {
  const link = await findLink(String(req.params.slug));
  const body = parse(bookingInput, req.body);

  // Already booked by an earlier try whose answer never arrived
  if (body.clientId) {
    const again = await Preorder.findOne({ clientId: body.clientId, link: link._id }).lean();
    if (again) return void res.json(preorderJson(again, link.place));
  }
  if (body.website) throw new HttpError(400, 'Could not place the pre-order');

  const booked = await bookedUnits(link._id);
  const closed = closedReason(link, booked);
  if (closed) throw new HttpError(409, CLOSED_MESSAGE[closed]);

  const qtyById = new Map<string, number>();
  for (const i of body.items) qtyById.set(i.productId, (qtyById.get(i.productId) ?? 0) + i.qty);
  const flavours = await linkFlavours(link);
  const items = [...qtyById].map(([id, qty]) => {
    const f = flavours.find((x) => x.id === id);
    if (!f) throw new HttpError(400, 'That flavour is not on this page any more. Refresh the page.');
    return { product: id, name: f.name, unitPrice: f.price, qty };
  });
  const units = items.reduce((s, i) => s + i.qty, 0);
  if (units > link.maxPerOrder) throw new HttpError(400, `You can book up to ${link.maxPerOrder} tiramisu in one order`);
  if (link.maxUnits !== null && booked + units > link.maxUnits) {
    throw new HttpError(409, `Only ${Math.max(0, link.maxUnits - booked)} tiramisu are left to book`);
  }
  const total = Math.round(items.reduce((s, i) => s + i.unitPrice * i.qty, 0) * 100) / 100;

  // A code is random; on the rare clash with an existing one, draw again
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const p = await Preorder.create({ link: link._id, code: newCode(), name: body.name, phone: body.phone, note: body.note, items, total, clientId: body.clientId });
      return void res.status(201).json(preorderJson(p.toObject(), link.place));
    } catch (err) {
      if ((err as { code?: number; keyPattern?: Record<string, unknown> }).code !== 11000) throw err;
      const pattern = (err as { keyPattern?: Record<string, unknown> }).keyPattern ?? {};
      // Two tries of the same booking arrived together: the other one saved it
      if ('clientId' in pattern) {
        const first = await Preorder.findOne({ clientId: body.clientId }).lean();
        if (first) return void res.json(preorderJson(first, link.place));
      }
    }
  }
  throw new HttpError(500, 'Could not place the pre-order. Try again.');
});
