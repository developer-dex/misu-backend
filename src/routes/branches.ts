import { Router } from 'express';
import { z } from 'zod';
import { Branch } from '../models/Branch.js';
import { Product } from '../models/Product.js';
import { StallSession } from '../models/StallSession.js';
import { branchJson, type BranchDoc } from '../services/branches.js';
import { HttpError, idParam, money, objectId, parse } from '../utils/http.js';

export const branchesRouter = Router();

const name = z.string().trim().min(1, 'Name is required').max(40);

branchesRouter.get('/', async (_req, res) => {
  const branches = await Branch.find().sort({ sortOrder: 1, createdAt: 1 }).lean<BranchDoc[]>();
  res.json(branches.map(branchJson));
});

branchesRouter.post('/', async (req, res) => {
  const body = parse(z.object({ name }), req.body);
  const last = await Branch.findOne().sort({ sortOrder: -1 }).lean();
  const branch = await Branch.create({ name: body.name, sortOrder: (last?.sortOrder ?? 0) + 1 });
  res.status(201).json(branchJson(branch.toObject() as BranchDoc));
});

/** Renames a branch, or switches it off (hidden from Sell; its sales stay in the reports) and back on. */
branchesRouter.patch('/:id', async (req, res) => {
  const body = parse(z.object({ name: name.optional(), active: z.boolean().optional() }), req.body);
  const id = idParam(req);
  if (body.active === false) {
    const [others, running] = await Promise.all([
      Branch.countDocuments({ _id: { $ne: id }, active: true }),
      StallSession.exists({ branch: id, end: null }),
    ]);
    if (others === 0) throw new HttpError(409, 'Keep at least one branch on');
    if (running) throw new HttpError(409, 'Its stall clock is running. Stop it first.');
  }
  const branch = await Branch.findByIdAndUpdate(id, body, { new: true, runValidators: true }).lean<BranchDoc>();
  if (!branch) throw new HttpError(404, 'Branch not found');
  res.json(branchJson(branch));
});

/** Sets a flavour's price at this branch; null goes back to the menu price. Past orders keep their price. */
branchesRouter.put('/:id/prices', async (req, res) => {
  const body = parse(
    z.object({ productId: objectId, price: money.refine((n) => n > 0, 'Price must be more than ₹0').nullable() }),
    req.body,
  );
  const id = idParam(req);
  if (!(await Product.exists({ _id: body.productId }))) throw new HttpError(400, 'Unknown flavour');
  await Branch.updateOne({ _id: id }, { $pull: { prices: { product: body.productId } } });
  const branch =
    body.price === null
      ? await Branch.findById(id).lean<BranchDoc>()
      : await Branch.findByIdAndUpdate(id, { $push: { prices: { product: body.productId, price: body.price } } }, { new: true }).lean<BranchDoc>();
  if (!branch) throw new HttpError(404, 'Branch not found');
  res.json(branchJson(branch));
});
