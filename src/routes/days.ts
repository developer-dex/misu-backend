import { Router } from 'express';
import { z } from 'zod';
import { DayLog, clearDayOff } from '../models/DayLog.js';
import { Order } from '../models/Order.js';
import { Product } from '../models/Product.js';
import { StallSession } from '../models/StallSession.js';
import { resolveBranch } from '../services/branches.js';
import { buildDayEntry, clearDayEntry, saveDayEntry } from '../services/dayEntry.js';
import { buildDayView } from '../services/dayView.js';
import { todayInBusinessZone } from '../utils/dates.js';
import { HttpError, dayString, money, objectId, parse } from '../utils/http.js';

export const daysRouter = Router();

function dayParam(value: unknown): string {
  return parse(dayString, value);
}

// Every route here is for one branch, named by ?branch=<id> (the first branch when missing)
const branchOf = (req: { query: Record<string, unknown> }) => resolveBranch(req.query.branch);

/**
 * The day the Sell screen should open on: the day whose session is still running at this
 * branch (so a stall that runs past midnight keeps its orders on the day it started),
 * otherwise the date the device sends.
 */
daysRouter.get('/current', async (req, res) => {
  const requested = req.query.date ? dayParam(req.query.date) : todayInBusinessZone();
  const branch = await branchOf(req);
  const open = await StallSession.findOne({ end: null, branch: branch._id }).lean();
  res.json(await buildDayView(open?.day ?? requested, branch));
});

daysRouter.get('/:day', async (req, res) => {
  res.json(await buildDayView(dayParam(req.params.day), await branchOf(req)));
});

/** Starts this branch's stall clock: a new session in the log. */
daysRouter.post('/:day/session/start', async (req, res) => {
  const day = dayParam(req.params.day);
  const branch = await branchOf(req);
  if (!branch.active) throw new HttpError(400, `${branch.name} is switched off in Settings`);
  const open = await StallSession.findOne({ end: null, branch: branch._id }).lean();
  if (open) {
    throw new HttpError(409, open.day === day ? 'The clock is already running' : `The clock for ${open.day} is still running. Stop it first.`);
  }
  await Promise.all([
    StallSession.create({ day, branch: branch._id, start: new Date(), startedBy: req.user?.username ?? null }),
    clearDayOff(day, branch._id),
  ]);
  res.json(await buildDayView(day, branch));
});

/** Marks a day as one the stall stayed closed, or takes that back. */
daysRouter.put('/:day/off', async (req, res) => {
  const day = dayParam(req.params.day);
  const branch = await branchOf(req);
  const { off } = parse(z.object({ off: z.boolean() }), req.body);
  if (off) {
    const at = { day, branch: branch._id };
    const [orders, sessions] = await Promise.all([Order.countDocuments(at), StallSession.countDocuments(at)]);
    if (orders > 0) throw new HttpError(409, 'This day has sales, so it cannot be a day off');
    if (sessions > 0) throw new HttpError(409, 'The stall clock ran this day, so it cannot be a day off');
  }
  await DayLog.updateOne({ day, branch: branch._id }, { $set: { off } }, { upsert: true });
  res.json(await buildDayView(day, branch));
});

/** Stops this branch's running session for this day. */
daysRouter.post('/:day/session/stop', async (req, res) => {
  const day = dayParam(req.params.day);
  const branch = await branchOf(req);
  const result = await StallSession.updateOne(
    { day, branch: branch._id, end: null },
    { $set: { end: new Date(), stoppedBy: req.user?.username ?? null } },
  );
  if (result.matchedCount === 0) throw new HttpError(409, 'The clock is not running');
  res.json(await buildDayView(day, branch));
});

daysRouter.put('/:day/prepared', async (req, res) => {
  const day = dayParam(req.params.day);
  const branch = await branchOf(req);
  const { items } = parse(
    z.object({
      items: z
        .array(z.object({ productId: objectId, qty: z.coerce.number().int().min(0).max(10_000) }))
        .max(50),
    }),
    req.body,
  );
  const known = await Product.countDocuments({ _id: { $in: items.map((i) => i.productId) } });
  if (known !== new Set(items.map((i) => i.productId)).size) throw new HttpError(400, 'Unknown flavour');
  await DayLog.updateOne(
    { day, branch: branch._id },
    { $set: { prepared: items.map((i) => ({ product: i.productId, qty: i.qty })) } },
    { upsert: true },
  );
  res.json(await buildDayView(day, branch));
});

/* ---------- Past days: a whole day's sales typed in at once ---------- */

const lines = z
  .array(z.object({ productId: objectId, qty: z.coerce.number().int().min(0).max(10_000) }))
  .max(50);

const sale = z.object({ items: lines.default([]), discount: money.default(0) });

const dayEntryInput = z
  .object({
    opened: z.coerce.date().nullable().default(null),
    closed: z.coerce.date().nullable().default(null),
    cash: sale.default({ items: [], discount: 0 }),
    online: sale.default({ items: [], discount: 0 }),
    prepared: lines.nullable().default(null),
    prices: z
      .array(z.object({ productId: objectId, price: money.refine((n) => n > 0, 'Price must be more than ₹0') }))
      .max(50)
      .default([]),
  })
  .refine((b) => (b.opened === null) === (b.closed === null), 'Enter both the opening and the closing time, or neither')
  .refine((b) => !b.opened || !b.closed || b.closed > b.opened, 'Closing time must be after opening time')
  .refine((b) => !b.opened || !b.closed || b.closed.getTime() - b.opened.getTime() <= 24 * 3_600_000, 'The stall can be open for 24 hours at most');

function pastDayParam(value: unknown): string {
  const day = dayParam(value);
  if (day > todayInBusinessZone()) throw new HttpError(400, 'That day has not happened yet');
  return day;
}

daysRouter.get('/:day/entry', async (req, res) => {
  res.json(await buildDayEntry(dayParam(req.params.day), await branchOf(req)));
});

/** Saves (or replaces) the typed-in totals for a day. */
daysRouter.put('/:day/entry', async (req, res) => {
  const day = pastDayParam(req.params.day);
  res.json(await saveDayEntry(day, await branchOf(req), parse(dayEntryInput, req.body), req.user?.username ?? null));
});

daysRouter.delete('/:day/entry', async (req, res) => {
  res.json(await clearDayEntry(dayParam(req.params.day), await branchOf(req)));
});
