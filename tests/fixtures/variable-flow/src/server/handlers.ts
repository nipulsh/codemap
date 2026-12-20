declare const prisma: any;

export async function listProducts(_req: any, res: any) {
  const rows = await prisma.product.findMany();
  res.json(rows);
}

export async function createOrder(req: any, res: any) {
  const items = req.body;
  await prisma.order.create({ data: { items } });
  res.status(201).end();
}
