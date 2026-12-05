import { Types } from 'mongoose';
import { Branch } from '../models/Branch.js';
import { DayLog } from '../models/DayLog.js';
import { Order } from '../models/Order.js';
import { StallSession } from '../models/StallSession.js';
import { HttpError, objectId, parse } from '../utils/http.js';

export type BranchDoc = {
  _id: Types.ObjectId;
  name: string;
  active: boolean;
  sortOrder: number;
  prices: { product: Types.ObjectId; price: number }[];
};

export const DEFAULT_BRANCH_NAME = 'Main';

/** The first branch in the list: used when a request names none (an app from before branches). */
async function defaultBranch(): Promise<BranchDoc> {
  const branch =
    (await Branch.findOne({ active: true }).sort({ sortOrder: 1, createdAt: 1 }).lean<BranchDoc>()) ??
    (await Branch.findOne().sort({ sortOrder: 1, createdAt: 1 }).lean<BranchDoc>());
  if (!branch) throw new HttpError(500, 'No branch yet');
  return branch;
}

/** The branch a request is for (`?branch=` or `branch` in the body); the first branch when it names none. */
export async function resolveBranch(value: unknown): Promise<BranchDoc> {
  if (value === undefined || value === null || value === '') return defaultBranch();
  const id = parse(objectId, value);
  const branch = await Branch.findById(id).lean<BranchDoc>();
  if (!branch) throw new HttpError(404, 'Branch not found');
  return branch;
}

/** An optional branch filter for reports: null means every branch. */
export async function branchFilter(value: unknown): Promise<BranchDoc | null> {
  return value === undefined || value === '' || value === 'all' ? null : resolveBranch(value);
}

/** What a flavour sells for at a branch: its own price there, else the menu price. */
export function priceAt(branch: Pick<BranchDoc, 'prices'>, product: { _id: unknown; price: number }): number {
  return branch.prices.find((p) => String(p.product) === String(product._id))?.price ?? product.price;
}

export function branchJson(b: BranchDoc) {
  return {
    id: String(b._id),
    name: b.name,
    active: b.active,
    // Flavour id → this branch's own price; a flavour not listed sells at its menu price
    prices: Object.fromEntries(b.prices.map((p) => [String(p.product), p.price])),
  };
}

/**
 * Before branches, everything was one stall. Makes that stall the first branch ("Main") and puts
 * every sale, "made" count and clock run without a branch into it. Safe to run every start.
 */
export async function ensureBranches(): Promise<void> {
  let main = await Branch.findOne().sort({ sortOrder: 1, createdAt: 1 }).lean();
  if (!main) {
    main = (await Branch.create({ name: DEFAULT_BRANCH_NAME, sortOrder: 1 })).toObject();
    console.log(`Created the first branch, "${DEFAULT_BRANCH_NAME}"`);
  }
  const missing = { $or: [{ branch: { $exists: false } }, { branch: null }] };
  // The raw collections: the schemas now require a branch
  const [orders, logs, sessions] = await Promise.all([
    Order.collection.updateMany(missing, { $set: { branch: main._id } }),
    DayLog.collection.updateMany(missing, { $set: { branch: main._id } }),
    StallSession.collection.updateMany(missing, { $set: { branch: main._id } }),
  ]);
  const moved = orders.modifiedCount + logs.modifiedCount + sessions.modifiedCount;
  if (moved) console.log(`Put ${orders.modifiedCount} orders, ${logs.modifiedCount} day logs and ${sessions.modifiedCount} sessions into "${main.name}"`);
  // One day log per day became one per day per branch
  await DayLog.collection.dropIndex('day_1').catch(() => {});
  await DayLog.syncIndexes();
}
