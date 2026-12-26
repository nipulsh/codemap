import type { Application } from 'express';
import { findUser } from './service';

function getOrder() {
  return findUser('order');
}

export function registerOrders(app: Application) {
  app.get('/orders', getOrder);
  app.all('/orders/audit', getOrder);
}

export function registerLoose(server) {
  server.post('/loose', (req, res) => res.send(findUser('loose')));
}
