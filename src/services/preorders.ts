import { randomInt } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { Types } from 'mongoose';
import { Branch } from '../models/Branch.js';
import { EventSale } from '../models/EventSale.js';
import { Preorder } from '../models/Preorder.js';
import { PreorderLink } from '../models/PreorderLink.js';
import { Product } from '../models/Product.js';
import { HttpError } from '../utils/http.js';
import { priceAt, type BranchDoc } from './branches.js';

// No 0/O, 1/I/L: easy to read out at the stall
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function randomText(length: number, alphabet = ALPHABET): string {
  let out = '';
  for (let i = 0; i < length; i++) out += alphabet[randomInt(alphabet.length)];
  return out;
}

/** A new pickup code, like "K7Q2PM". */
export const newCode = () => randomText(6);

/** How a typed code is stored: capitals, no spaces or dashes. */
export const cleanCode = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, '');

/** "ld-college-k7q2": readable, and hard to guess from the place name alone. */
export function newSlug(place: string): string {
  const base = place
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30);
  return `${base ? `${base}-` : ''}${randomText(5, 'abcdefghjkmnpqrstuvwxyz23456789')}`;
}

export type LinkDoc = {
  _id: Types.ObjectId;
  kind?: 'preorder' | 'stall';
  stock?: { product: Types.ObjectId; qty: number }[];
  place: string;
  slug: string;
  branch: Types.ObjectId;
  products: Types.ObjectId[];
  prices?: { product: Types.ObjectId; price: number }[];
  message: string;
  pickup: string;
  closesAt: Date | null;
  maxUnits: number | null;
  maxPerOrder: number;
  active: boolean;
  createdAt: Date;
};

/** Tiramisu already booked on a page (cancelled ones do not count). */
export async function bookedUnits(linkId: Types.ObjectId): Promise<number> {
  const [r] = await Preorder.aggregate<{ units: number }>([
    { $match: { link: linkId, status: { $ne: 'cancelled' } } },
    { $group: { _id: null, units: { $sum: { $sum: '$items.qty' } } } },
  ]);
  return r?.units ?? 0;
}

/** Why a page is not taking orders right now (switched off, past its closing time, all booked), or null when it is. */
export function closedReason(link: LinkDoc, booked: number, now = new Date()): 'off' | 'time' | 'full' | null {
  if (!link.active) return 'off';
  if (link.closesAt && link.closesAt <= now) return 'time';
  if (link.maxUnits !== null && booked >= link.maxUnits) return 'full';
  return null;
}

/** What a closed page says to the person ordering. */
export const CLOSED_MESSAGE = {
  off: 'Pre-orders on this page are closed.',
  time: 'Pre-orders on this page have closed.',
  full: 'Every tiramisu on this page is booked.',
} as const;

/** The flavours on a page, at the collecting branch's prices, in the page's order. Switched-off flavours are left out. */
export async function linkFlavours(link: LinkDoc) {
  const [branch, products] = await Promise.all([
    Branch.findById(link.branch).lean<BranchDoc>(),
    Product.find({ _id: { $in: link.products }, active: true }).lean(),
  ]);
  const byId = new Map(products.map((p) => [String(p._id), p]));
  return link.products
    .map((id) => byId.get(String(id)))
    .filter((p): p is NonNullable<typeof p> => Boolean(p))
    .map((p) => ({
      id: String(p._id),
      name: p.name,
      // The page's own price, else the branch's, else the menu's
      price: link.prices?.find((x) => String(x.product) === String(p._id))?.price ?? (branch ? priceAt(branch, p) : p.price),
    }));
}

type PreorderDoc = {
  _id: Types.ObjectId;
  link: Types.ObjectId;
  code: string;
  name: string;
  phone: string;
  note: string;
  items: { product: Types.ObjectId; name: string; unitPrice: number; qty: number }[];
  total: number;
  status: string;
  discount?: number | null;
  paid?: number | null;
  payment?: string | null;
  collectedAt?: Date | null;
  createdAt: Date;
};

export function preorderJson(p: PreorderDoc, place?: string) {
  return {
    id: String(p._id),
    linkId: String(p.link),
    ...(place !== undefined ? { place } : {}),
    code: p.code,
    name: p.name,
    phone: p.phone,
    note: p.note,
    items: p.items.map((i) => ({ productId: String(i.product), name: i.name, unitPrice: i.unitPrice, qty: i.qty })),
    total: p.total,
    status: p.status,
    discount: p.status === 'collected' ? (p.discount ?? 0) : 0,
    paid: p.status === 'collected' ? (p.paid ?? 0) : 0,
    payment: p.status === 'collected' ? (p.payment ?? null) : null,
    collectedAt: p.collectedAt ?? null,
    createdAt: p.createdAt,
  };
}

/** A stall event's takings and what is left of each flavour taken along. */
async function stallJson(link: LinkDoc) {
  const [sum, byProduct] = await Promise.all([
    EventSale.aggregate<{ orders: number; units: number; total: number; discount: number; cash: number; online: number }>([
      { $match: { event: link._id } },
      {
        $group: {
          _id: null,
          orders: { $sum: 1 },
          units: { $sum: { $sum: '$items.qty' } },
          total: { $sum: '$total' },
          discount: { $sum: '$discount' },
          cash: { $sum: { $cond: [{ $eq: ['$payment', 'cash'] }, '$total', 0] } },
          online: { $sum: { $cond: [{ $eq: ['$payment', 'online'] }, '$total', 0] } },
        },
      },
    ]),
    EventSale.aggregate<{ _id: Types.ObjectId; sold: number }>([
      { $match: { event: link._id } },
      { $unwind: '$items' },
      { $group: { _id: '$items.product', sold: { $sum: '$items.qty' } } },
    ]),
  ]);
  const s = sum[0] ?? { orders: 0, units: 0, total: 0, discount: 0, cash: 0, online: 0 };
  return {
    // Flavour id → how many were taken along
    stock: Object.fromEntries((link.stock ?? []).map((x) => [String(x.product), x.qty])),
    // Flavour id → how many were sold
    sold: Object.fromEntries(byProduct.map((x) => [String(x._id), x.sold])),
    sales: { orders: s.orders, units: s.units, total: s.total, discount: s.discount, cash: s.cash, online: s.online },
  };
}

export async function linkJson(link: LinkDoc) {
  const kind = link.kind ?? 'preorder';
  const [counts, booked] = await Promise.all([
    Preorder.aggregate<{ _id: string; orders: number; units: number; total: number; paid: number; discount: number; cash: number; online: number }>([
      { $match: { link: link._id } },
      {
        $group: {
          _id: '$status',
          orders: { $sum: 1 },
          units: { $sum: { $sum: '$items.qty' } },
          total: { $sum: '$total' },
          paid: { $sum: { $ifNull: ['$paid', 0] } },
          discount: { $sum: { $ifNull: ['$discount', 0] } },
          cash: { $sum: { $cond: [{ $eq: ['$payment', 'cash'] }, '$paid', 0] } },
          online: { $sum: { $cond: [{ $eq: ['$payment', 'online'] }, '$paid', 0] } },
        },
      },
    ]),
    bookedUnits(link._id),
  ]);
  const by = (s: string) => counts.find((c) => c._id === s) ?? { orders: 0, units: 0, total: 0, paid: 0, discount: 0, cash: 0, online: 0 };
  const done = by('collected');
  return {
    id: String(link._id),
    kind,
    place: link.place,
    slug: link.slug,
    branchId: String(link.branch),
    productIds: link.products.map(String),
    // Flavour id → this page's own price
    prices: Object.fromEntries((link.prices ?? []).map((p) => [String(p.product), p.price])),
    message: link.message,
    pickup: link.pickup,
    closesAt: link.closesAt,
    maxUnits: link.maxUnits,
    maxPerOrder: link.maxPerOrder,
    active: link.active,
    open: closedReason(link, booked) === null,
    createdAt: link.createdAt,
    pending: { orders: by('pending').orders, units: by('pending').units, total: by('pending').total },
    // Money taken for this page: after discounts, split by how it was paid
    collected: { orders: done.orders, units: done.units, paid: done.paid, discount: done.discount, cash: done.cash, online: done.online },
    cancelled: { orders: by('cancelled').orders },
    // The flavours on sale, at this event's prices
    flavours: await linkFlavours(link),
    ...(kind === 'stall' ? await stallJson(link) : {}),
  };
}

/** Reads a page by its link; a missing one is a plain "not found". */
export async function findLink(slug: string): Promise<LinkDoc> {
  // Only pre-order events have a page for customers
  const link = await PreorderLink.findOne({ slug: String(slug).toLowerCase(), kind: { $ne: 'stall' } }).lean<LinkDoc>();
  if (!link) throw new HttpError(404, 'This pre-order link does not exist. Check the link you were sent.');
  return link;
}

// Bookings from one network: enough for a hostel sharing one Wi-Fi, too few to flood the list
const WINDOW_MS = 60 * 60 * 1000;
const MAX_PER_WINDOW = 30;
const hits = new Map<string, { count: number; resetAt: number }>();

export function preorderLimiter(req: Request, _res: Response, next: NextFunction): void {
  const key = req.ip ?? 'unknown';
  const now = Date.now();
  const entry = hits.get(key);
  if (!entry || entry.resetAt <= now) {
    hits.set(key, { count: 1, resetAt: now + WINDOW_MS });
    if (hits.size > 10_000) for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
  } else if (++entry.count > MAX_PER_WINDOW) {
    throw new HttpError(429, 'Too many pre-orders from this network. Try again in an hour.');
  }
  next();
}
