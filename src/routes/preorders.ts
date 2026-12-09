import { Router } from 'express';
import { z } from 'zod';
import { Branch } from '../models/Branch.js';
import { EventSale } from '../models/EventSale.js';
import { Preorder } from '../models/Preorder.js';
import { EVENT_KINDS, PreorderLink } from '../models/PreorderLink.js';
import { Product } from '../models/Product.js';
import { cleanCode, linkFlavours, linkJson, newSlug, preorderJson, type LinkDoc } from '../services/preorders.js';
import { HttpError, idParam, money, objectId, parse } from '../utils/http.js';

/** Pre-order pages and the bookings made on them, for the stall. */
export const preordersRouter = Router();

const linkInput = z.object({
  kind: z.enum(EVENT_KINDS).default('preorder'),
  place: z.string().trim().min(1, 'Enter the event or place').max(60),
  // Stall events: flavour id → how many are taken along
  stock: z.record(objectId, z.coerce.number().int().min(0).max(100_000)).default({}),
  branchId: objectId,
  productIds: z.array(objectId).min(1, 'Pick at least one flavour').max(30),
  // Flavour id → this page's own price; a flavour left out costs its branch price
  prices: z.record(objectId, money).default({}),
  message: z.string().trim().max(500).default(''),
  pickup: z.string().trim().max(300).default(''),
  closesAt: z.coerce.date().nullable().default(null),
  maxUnits: z.coerce.number().int().min(1).max(100_000).nullable().default(null),
  maxPerOrder: z.coerce.number().int().min(1).max(50).default(10),
  active: z.boolean().default(true),
});

async function checkRefs(body: { branchId?: string; productIds?: string[] }) {
  if (body.branchId && !(await Branch.exists({ _id: body.branchId }))) throw new HttpError(400, 'Branch not found');
  if (body.productIds && (await Product.countDocuments({ _id: { $in: body.productIds } })) !== new Set(body.productIds).size) {
    throw new HttpError(400, 'Unknown flavour');
  }
}

const toDoc = (b: Partial<z.infer<typeof linkInput>>) => {
  const { branchId, productIds, prices, stock, ...rest } = b;
  return {
    ...rest,
    ...(stock ? { stock: Object.entries(stock).map(([product, qty]) => ({ product, qty })) } : {}),
    ...(branchId ? { branch: branchId } : {}),
    ...(productIds ? { products: [...new Set(productIds)] } : {}),
    ...(prices ? { prices: Object.entries(prices).map(([product, price]) => ({ product, price })) } : {}),
  };
};

preordersRouter.get('/links', async (_req, res) => {
  const links = await PreorderLink.find().sort({ active: -1, createdAt: -1 }).lean<LinkDoc[]>();
  res.json(await Promise.all(links.map(linkJson)));
});

preordersRouter.post('/links', async (req, res) => {
  const body = parse(linkInput, req.body);
  await checkRefs(body);
  const link = await PreorderLink.create({ ...toDoc(body), slug: newSlug(body.place) });
  res.status(201).json(await linkJson(link.toObject() as LinkDoc));
});

preordersRouter.patch('/links/:id', async (req, res) => {
  const body = parse(linkInput.partial(), req.body);
  // partial() keeps the defaults; only what was sent may change, and the kind never does
  const sent = Object.fromEntries(Object.entries(body).filter(([k]) => k in (req.body ?? {}) && k !== 'kind'));
  await checkRefs(sent);
  const link = await PreorderLink.findByIdAndUpdate(idParam(req), toDoc(sent), { new: true, runValidators: true }).lean<LinkDoc>();
  if (!link) throw new HttpError(404, 'Pre-order page not found');
  res.json(await linkJson(link));
});

/** Only a page nobody has booked on can be deleted; otherwise switch it off. */
preordersRouter.delete('/links/:id', async (req, res) => {
  const id = idParam(req);
  if (await Preorder.exists({ link: id })) throw new HttpError(400, 'People have booked on this page. Switch it off instead.');
  if (await EventSale.exists({ event: id })) throw new HttpError(400, 'This event has sales, so it cannot be deleted.');
  const link = await PreorderLink.findByIdAndDelete(id);
  if (!link) throw new HttpError(404, 'Pre-order page not found');
  res.status(204).end();
});

preordersRouter.get('/links/:id/orders', async (req, res) => {
  const link = await PreorderLink.findById(idParam(req), { place: 1 }).lean();
  if (!link) throw new HttpError(404, 'Pre-order page not found');
  const orders = await Preorder.find({ link: link._id }).sort({ createdAt: -1 }).lean();
  res.json(orders.map((o) => preorderJson(o, link.place)));
});

/** Finds a booking by the code the customer shows at the stall. */
preordersRouter.get('/code/:code', async (req, res) => {
  const code = cleanCode(String(req.params.code));
  if (code.length < 4) throw new HttpError(400, 'Enter the pre-order code');
  const p = await Preorder.findOne({ code }).lean();
  if (!p) throw new HttpError(404, `No pre-order with code ${code}`);
  const link = await PreorderLink.findById(p.link, { place: 1 }).lean();
  res.json(preorderJson(p, link?.place ?? ''));
});

/** One page with everything for its selling screen: the link and its bookings. */
preordersRouter.get('/links/:id', async (req, res) => {
  const link = await PreorderLink.findById(idParam(req)).lean<LinkDoc>();
  if (!link) throw new HttpError(404, 'Pre-order page not found');
  res.json(await linkJson(link));
});

/** Collects a booking: the customer showed their code and paid, after any discount. */
preordersRouter.post('/orders/:id/collect', async (req, res) => {
  const { discount, payment } = parse(z.object({ discount: money.default(0), payment: z.enum(['cash', 'online'], { message: 'Choose cash or online' }) }), req.body);
  const id = idParam(req);
  const booking = await Preorder.findById(id, { total: 1, status: 1, code: 1 }).lean();
  if (!booking) throw new HttpError(404, 'Pre-order not found');
  if (discount > booking.total) throw new HttpError(400, 'Discount is more than the order total');
  // Only a waiting booking, so two phones cannot both collect it
  const p = await Preorder.findOneAndUpdate(
    { _id: id, status: 'pending' },
    { status: 'collected', discount, paid: Math.round((booking.total - discount) * 100) / 100, payment, collectedAt: new Date() },
    { new: true },
  ).lean();
  if (!p) throw new HttpError(400, booking.status === 'collected' ? `${booking.code} was already collected` : `${booking.code} was cancelled`);
  res.json(preorderJson(p));
});

/** Cancel a booking, bring it back, or undo a collection (back to waiting, nothing paid). */
preordersRouter.patch('/orders/:id', async (req, res) => {
  const { status } = parse(z.object({ status: z.enum(['pending', 'cancelled']) }), req.body);
  const p = await Preorder.findByIdAndUpdate(idParam(req), { status, discount: 0, paid: 0, payment: null, collectedAt: null }, { new: true }).lean();
  if (!p) throw new HttpError(404, 'Pre-order not found');
  res.json(preorderJson(p));
});

// ---------- Stall events: selling from the stock taken along ----------

function saleJson(s: { _id: unknown; items: { product: unknown; name: string; unitPrice: number; qty: number }[]; subtotal: number; discount: number; total: number; payment: string; createdAt: Date }) {
  return {
    id: String(s._id),
    items: s.items.map((i) => ({ productId: String(i.product), name: i.name, unitPrice: i.unitPrice, qty: i.qty })),
    subtotal: s.subtotal,
    discount: s.discount,
    total: s.total,
    payment: s.payment,
    createdAt: s.createdAt,
  };
}

async function stallEvent(id: string) {
  const link = await PreorderLink.findById(id).lean<LinkDoc>();
  if (!link) throw new HttpError(404, 'Event not found');
  if (link.kind !== 'stall') throw new HttpError(400, 'This is not a stall event');
  return link;
}

preordersRouter.get('/links/:id/sales', async (req, res) => {
  const link = await stallEvent(idParam(req));
  const sales = await EventSale.find({ event: link._id }).sort({ createdAt: -1 }).lean();
  res.json(sales.map(saleJson));
});

const saleInput = z.object({
  items: z
    .array(z.object({ productId: objectId, qty: z.coerce.number().int().min(1).max(500) }))
    .min(1, 'Pick at least one tiramisu')
    .max(20),
  discount: money.default(0),
  payment: z.enum(['cash', 'online'], { message: 'Choose cash or online' }),
  clientId: z.string().trim().min(8).max(64).optional(),
});

/** Records a sale at a stall event and returns the event with its new figures. */
preordersRouter.post('/links/:id/sales', async (req, res) => {
  const link = await stallEvent(idParam(req));
  const body = parse(saleInput, req.body);

  // Already saved by an earlier try whose answer never arrived
  if (body.clientId && (await EventSale.exists({ clientId: body.clientId }))) return void res.json(await linkJson(link));

  const qtyById = new Map<string, number>();
  for (const i of body.items) qtyById.set(i.productId, (qtyById.get(i.productId) ?? 0) + i.qty);
  // Priced here at this event's prices, so the phone cannot set them
  const flavours = await linkFlavours(link);
  const items = [...qtyById].map(([id, qty]) => {
    const f = flavours.find((x) => x.id === id);
    if (!f) throw new HttpError(400, 'That flavour is not on sale at this event');
    return { product: id, name: f.name, unitPrice: f.price, qty };
  });
  const subtotal = items.reduce((s, i) => s + i.unitPrice * i.qty, 0);
  if (body.discount > subtotal) throw new HttpError(400, 'Discount is more than the order total');

  try {
    await EventSale.create({
      event: link._id,
      items,
      subtotal,
      discount: body.discount,
      total: Math.round((subtotal - body.discount) * 100) / 100,
      payment: body.payment,
      clientId: body.clientId,
    });
  } catch (err) {
    // Two tries of the same sale arrived together: the other one saved it
    if ((err as { code?: number }).code !== 11000) throw err;
  }
  res.status(201).json(await linkJson(link));
});

preordersRouter.delete('/sales/:id', async (req, res) => {
  const sale = await EventSale.findByIdAndDelete(idParam(req)).lean();
  if (!sale) throw new HttpError(404, 'Sale not found');
  const link = await PreorderLink.findById(sale.event).lean<LinkDoc>();
  res.json(link ? await linkJson(link) : null);
});
