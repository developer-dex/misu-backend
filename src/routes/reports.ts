import { Router } from 'express';
import { z } from 'zod';
import { DayLog } from '../models/DayLog.js';
import { Order, PAYMENT_METHODS } from '../models/Order.js';
import { Product } from '../models/Product.js';
import { Purchase } from '../models/Purchase.js';
import { StallSession } from '../models/StallSession.js';
import { Usage } from '../models/Usage.js';
import { MIN_RATE_MS, totalMs } from '../services/sessions.js';
import { branchFilter } from '../services/branches.js';
import { summarise } from '../services/totals.js';
import { eachDay } from '../utils/dates.js';
import { HttpError, dayString, parse } from '../utils/http.js';

export const reportsRouter = Router();

/**
 * Everything so far, whatever the dates: all money taken, all money spent on
 * purchases, and the difference. Purchases rather than ingredients used, so
 * the profit is the plain cash picture: what came in minus what went out.
 * With ?month=2026-11 it is the same summary for that one month.
 */
reportsRouter.get('/all-time', async (req, res) => {
  const { month } = parse(z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use a month like 2026-11').optional() }), req.query);
  // Days are stored as "2026-11-05", so a month is every day from its 1st to its 31st as text
  const inMonth = month ? { $gte: `${month}-01`, $lte: `${month}-31` } : null;
  // ?branch=<id> narrows the sales to one branch. Purchases are shared by every branch, so with one
  // branch picked there is no spend or profit to show
  const branch = await branchFilter(req.query.branch);
  const [sales, purchases] = await Promise.all([
    Order.aggregate<{ sold: number; cash: number; online: number; discount: number; discountOrders: number; units: number; orderCount: number; first: string }>([
      // Orders on hold are not paid yet
      { $match: { payment: { $in: [...PAYMENT_METHODS] }, ...(inMonth ? { day: inMonth } : {}), ...(branch ? { branch: branch._id } : {}) } },
      {
        $group: {
          _id: null,
          sold: { $sum: '$total' },
          // Split as everywhere else: cash is cash, anything else counts as online
          cash: { $sum: { $cond: [{ $eq: ['$payment', 'cash'] }, '$total', 0] } },
          online: { $sum: { $cond: [{ $eq: ['$payment', 'cash'] }, 0, '$total'] } },
          // Money knocked off orders, and on how many orders
          discount: { $sum: { $ifNull: ['$discount', 0] } },
          discountOrders: { $sum: { $cond: [{ $gt: [{ $ifNull: ['$discount', 0] }, 0] }, 1, 0] } },
          units: { $sum: { $sum: '$items.qty' } },
          orderCount: { $sum: 1 },
          first: { $min: '$day' },
        },
      },
    ]),
    branch ? Promise.resolve([]) : Purchase.aggregate<{ spent: number; first: string }>([
      ...(inMonth ? [{ $match: { date: inMonth } }] : []),
      { $group: { _id: null, spent: { $sum: '$amount' }, first: { $min: '$date' } } },
    ]),
  ]);
  const round = (n: number | undefined) => Math.round((n ?? 0) * 100) / 100;
  const sold = round(sales[0]?.sold);
  const spent = round(purchases[0]?.spent);
  const firsts = [sales[0]?.first, purchases[0]?.first].filter((d): d is string => Boolean(d));

  res.json({
    month: month ?? null,
    branchId: branch ? String(branch._id) : null,
    // The first day with a sale or purchase (within the month, when one is picked)
    since: firsts.length ? firsts.sort()[0] : null,
    sold,
    cash: round(sales[0]?.cash),
    online: round(sales[0]?.online),
    discount: round(sales[0]?.discount),
    discountOrders: sales[0]?.discountOrders ?? 0,
    spent,
    profit: round(sold - spent),
    units: sales[0]?.units ?? 0,
    orderCount: sales[0]?.orderCount ?? 0,
  });
});

/**
 * Sales, spend and stall hours between two dates (both included).
 * Profit here is takings minus purchases in the same dates, so it swings on
 * the days a big stock-up happens; the longer the range, the fairer it is.
 */
reportsRouter.get('/', async (req, res) => {
  const { from, to } = parse(z.object({ from: dayString, to: dayString }), req.query);
  if (from > to) throw new HttpError(400, 'Start date is after end date');
  // ?branch=<id> narrows the sales, "made" counts and stall hours to one branch. Purchases and
  // ingredients used are shared by every branch, so they are never split.
  const branch = await branchFilter(req.query.branch);
  const sales = { day: { $gte: from, $lte: to }, ...(branch ? { branch: branch._id } : {}) };

  const [products, orders, purchases, logs, sessions, usage] = await Promise.all([
    Product.find().sort({ sortOrder: 1, createdAt: 1 }).lean(),
    Order.find(sales).lean(),
    Purchase.find({ date: { $gte: from, $lte: to } }).lean(),
    DayLog.find(sales).lean(),
    StallSession.find(sales).lean(),
    Usage.find({ date: { $gte: from, $lte: to } }, { date: 1, cost: 1 }).lean(),
  ]);

  const ordersByDay = new Map<string, typeof orders>();
  for (const o of orders) ordersByDay.set(o.day, [...(ordersByDay.get(o.day) ?? []), o]);
  const spendByDay = new Map<string, number>();
  for (const p of purchases) spendByDay.set(p.date, (spendByDay.get(p.date) ?? 0) + p.amount);
  const logsByDay = new Map<string, typeof logs>();
  for (const l of logs) logsByDay.set(l.day, [...(logsByDay.get(l.day) ?? []), l]);
  const usedByDay = new Map<string, number>();
  for (const u of usage) usedByDay.set(u.date, (usedByDay.get(u.date) ?? 0) + u.cost);
  const sessionsByDay = new Map<string, typeof sessions>();
  for (const s of sessions) sessionsByDay.set(s.day, [...(sessionsByDay.get(s.day) ?? []), s]);

  const days = eachDay(from, to).map((day) => {
    const s = summarise(ordersByDay.get(day) ?? []);
    const dayLogs = logsByDay.get(day) ?? [];
    // Made at every branch in the filter, added up
    const prepared = dayLogs.flatMap((l) => l.prepared);
    return {
      day,
      orderCount: s.orderCount,
      units: s.units,
      unitsByProduct: Object.fromEntries(s.unitsByProduct),
      prepared: prepared.length ? prepared.reduce((sum, p) => sum + p.qty, 0) : null,
      gross: s.gross,
      discount: s.discount,
      net: s.net,
      cash: s.cash,
      online: s.online,
      spend: spendByDay.get(day) ?? 0,
      usedCost: usedByDay.get(day) ?? 0,
      sessionCount: sessionsByDay.get(day)?.length ?? 0,
      workedMs: totalMs(sessionsByDay.get(day) ?? []),
      // Sales typed in afterwards on Past days, rather than rung up order by order
      entered: (ordersByDay.get(day) ?? []).some((o) => o.source === 'summary'),
      // A day off when a branch marked it so and nothing happened at any branch in the filter
      off: dayLogs.some((l) => l.off) && s.orderCount === 0 && !(sessionsByDay.get(day)?.length ?? 0),
    };
  });

  const all = summarise(orders);
  const spend = purchases.reduce((sum, p) => sum + p.amount, 0);
  const usedCost = usage.reduce((sum, u) => sum + u.cost, 0);
  // Cost per tiramisu only from days where both the usage and the number made were entered
  const costedDays = days.filter((d) => d.usedCost > 0 && d.prepared);
  const costedMade = costedDays.reduce((sum, d) => sum + (d.prepared ?? 0), 0);
  const costedUsed = costedDays.reduce((sum, d) => sum + d.usedCost, 0);
  const totalWorked = days.reduce((sum, d) => sum + d.workedMs, 0);
  const unitsWhileClocked = days.filter((d) => d.workedMs > 0).reduce((sum, d) => sum + d.units, 0);

  const spendByItem = new Map<string, number>();
  for (const p of purchases) spendByItem.set(p.item, (spendByItem.get(p.item) ?? 0) + p.amount);

  // Money in and out, split by how it was paid. Purchases saved before cash or
  // online was asked have no payment, so they are kept apart as unmarked.
  const purchasesBy = (payment: string | null) => purchases.filter((p) => (p.payment ?? null) === payment);
  const ordersBy = (payment: string) => orders.filter((o) => o.payment === payment).length;
  const byPayment = {
    cash: { sold: all.cash, orders: ordersBy('cash'), spent: 0, purchases: 0 },
    online: { sold: all.online, orders: ordersBy('online'), spent: 0, purchases: 0 },
    unmarked: { spent: 0, purchases: 0 },
  };
  for (const [key, payment] of [['cash', 'cash'], ['online', 'online'], ['unmarked', null]] as const) {
    const list = purchasesBy(payment);
    byPayment[key].spent = list.reduce((sum, p) => sum + p.amount, 0);
    byPayment[key].purchases = list.length;
  }

  const revenueByProduct = new Map<string, number>();
  for (const o of orders) {
    if (!o.payment) continue; // on hold
    for (const i of o.items) {
      const id = String(i.product);
      revenueByProduct.set(id, (revenueByProduct.get(id) ?? 0) + i.unitPrice * i.qty);
    }
  }

  res.json({
    from,
    to,
    branchId: branch ? String(branch._id) : null,
    totals: {
      orderCount: all.orderCount,
      units: all.units,
      gross: all.gross,
      discount: all.discount,
      net: all.net,
      cash: all.cash,
      online: all.online,
      spend,
      // Cost of the ingredients actually used: the fairer cost to set against takings
      usedCost,
      usageLogged: usage.length > 0,
      costPerTiramisu: costedMade > 0 ? costedUsed / costedMade : null,
      profit: all.net - (usage.length > 0 ? usedCost : spend),
      workedMs: totalWorked,
      stallDays: days.filter((d) => d.workedMs > 0 || d.orderCount > 0).length,
      daysOff: days.filter((d) => d.off).length,
      // Only days with the clock used count, so a day without timing does not inflate the rate
      unitsPerHour: totalWorked >= MIN_RATE_MS ? unitsWhileClocked / (totalWorked / 3_600_000) : null,
    },
    products: products
      .filter((p) => p.active || all.unitsByProduct.has(String(p._id)))
      .map((p) => ({
        productId: String(p._id),
        name: p.name,
        units: all.unitsByProduct.get(String(p._id)) ?? 0,
        gross: revenueByProduct.get(String(p._id)) ?? 0,
      })),
    byPayment,
    spendByItem: [...spendByItem.entries()]
      .map(([item, amount]) => ({ item, amount }))
      .sort((a, b) => b.amount - a.amount),
    days,
  });
});
