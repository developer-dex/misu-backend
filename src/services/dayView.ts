import { DayLog } from '../models/DayLog.js';
import { ON_HOLD, Order } from '../models/Order.js';
import { Product } from '../models/Product.js';
import { StallSession } from '../models/StallSession.js';
import { priceAt, type BranchDoc } from './branches.js';
import { ordersBySession, sessionJson, totalMs } from './sessions.js';
import { summarise } from './totals.js';

export function orderJson(o: {
  _id: unknown;
  createdAt?: Date;
  items: { product: unknown; name: string; unitPrice: number; qty: number }[];
  subtotal: number;
  discount: number;
  total: number;
  payment?: string | null;
  note?: string | null;
  session?: unknown;
  branch?: unknown;
  source?: string | null;
  day?: string;
  customer?: { name?: string | null; phone?: string | null } | null;
  paidAt?: Date | null;
}) {
  return {
    id: String(o._id),
    createdAt: o.createdAt,
    items: o.items.map((i) => ({ productId: String(i.product), name: i.name, unitPrice: i.unitPrice, qty: i.qty })),
    subtotal: o.subtotal,
    discount: o.discount,
    total: o.total,
    // null while the order is on hold
    payment: o.payment ?? null,
    day: o.day,
    customer: o.customer?.name ? { name: o.customer.name, phone: o.customer.phone ?? '' } : null,
    paidAt: o.paidAt ?? null,
    note: o.note ?? '',
    sessionId: o.session ? String(o.session) : null,
    branchId: o.branch ? String(o.branch) : null,
    source: o.source === 'summary' ? 'summary' : 'live',
  };
}

/** Everything the Sell screen needs for one day at one branch. */
export async function buildDayView(day: string, branch: BranchDoc) {
  const at = { branch: branch._id };
  const [products, log, orders, sessions, held] = await Promise.all([
    Product.find().sort({ sortOrder: 1, createdAt: 1 }).lean(),
    DayLog.findOne({ day, ...at }).lean(),
    Order.find({ day, ...at }).sort({ createdAt: -1 }).lean(),
    StallSession.find({ day, ...at }).sort({ start: 1 }).lean(),
    // Every order still waiting to be paid for at this branch, from any day, so it can be settled from here
    Order.find({ ...ON_HOLD, ...at }).sort({ createdAt: 1 }).lean(),
  ]);

  const prepared = new Map((log?.prepared ?? []).map((p) => [String(p.product), p.qty]));
  const totals = summarise(orders);
  const bySession = ordersBySession(orders);
  const sessionList = sessions.map((s, i) => sessionJson(s, bySession.get(String(s._id)) ?? [], i + 1));

  const byProduct = products
    .filter((p) => p.active || totals.unitsByProduct.has(String(p._id)) || totals.heldByProduct.has(String(p._id)) || prepared.has(String(p._id)))
    .map((p) => {
      const id = String(p._id);
      return {
        productId: id,
        name: p.name,
        // What it sells for at this branch today
        price: priceAt(branch, p),
        sold: totals.unitsByProduct.get(id) ?? 0,
        // Set aside for on-hold orders: not sold yet, but no longer on the tray
        held: totals.heldByProduct.get(id) ?? 0,
        prepared: prepared.has(id) ? prepared.get(id)! : null,
      };
    });

  return {
    day,
    branchId: String(branch._id),
    branchName: branch.name,
    off: log?.off ?? false,
    serverTime: new Date().toISOString(),
    sessions: sessionList,
    currentSession: sessionList.find((s) => s.running) ?? null,
    running: sessionList.some((s) => s.running),
    workedMs: totalMs(sessions),
    byProduct,
    summary: {
      orderCount: totals.orderCount,
      units: totals.units,
      gross: totals.gross,
      discount: totals.discount,
      net: totals.net,
      cash: totals.cash,
      online: totals.online,
      heldCount: totals.heldCount,
      heldTotal: totals.heldTotal,
    },
    orders: orders.map(orderJson),
    held: held.map(orderJson),
  };
}
