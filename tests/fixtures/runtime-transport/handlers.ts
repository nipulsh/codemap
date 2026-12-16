import type { Request, Response } from 'express';
import { loadOrder } from './orders.ts';

export async function getOrderHandler(req: Request, res: Response): Promise<void> {
  const order = await loadOrder(String(req.params.id));
  res.status(200).json(order);
}
