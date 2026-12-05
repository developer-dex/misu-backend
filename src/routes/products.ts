import { Router } from 'express';
import { z } from 'zod';
import { Order } from '../models/Order.js';
import { Product } from '../models/Product.js';
import { priceAt, resolveBranch } from '../services/branches.js';
import { HttpError, idParam, money, parse } from '../utils/http.js';

export const productsRouter = Router();

const toJson = (p: { _id: unknown; name: string; price: number; active: boolean; sortOrder: number }) => ({
  id: String(p._id),
  name: p.name,
  price: p.price,
  active: p.active,
  sortOrder: p.sortOrder,
});

/** The menu. With ?branch=<id>, each price is what the flavour sells for at that branch. */
productsRouter.get('/', async (req, res) => {
  const [products, branch] = await Promise.all([
    Product.find().sort({ sortOrder: 1, createdAt: 1 }).lean(),
    req.query.branch ? resolveBranch(req.query.branch) : null,
  ]);
  res.json(products.map((p) => toJson(branch ? { ...p, price: priceAt(branch, p) } : p)));
});

productsRouter.post('/', async (req, res) => {
  const body = parse(
    z.object({
      name: z.string().trim().min(1, 'Name is required').max(60),
      price: money,
    }),
    req.body,
  );
  const last = await Product.findOne().sort({ sortOrder: -1 }).lean();
  const product = await Product.create({ ...body, sortOrder: (last?.sortOrder ?? 0) + 1 });
  res.status(201).json(toJson(product));
});

productsRouter.patch('/:id', async (req, res) => {
  const body = parse(
    z.object({
      name: z.string().trim().min(1, 'Name is required').max(60).optional(),
      price: money.optional(),
      active: z.boolean().optional(),
    }),
    req.body,
  );
  const product = await Product.findByIdAndUpdate(idParam(req), body, { new: true, runValidators: true });
  if (!product) throw new HttpError(404, 'Flavour not found');
  // A new name is a correction, so past orders show it too; their prices stay as sold
  if (body.name) {
    await Order.updateMany(
      { 'items.product': product._id },
      { $set: { 'items.$[i].name': product.name } },
      { arrayFilters: [{ 'i.product': product._id }] },
    );
  }
  res.json(toJson(product));
});
