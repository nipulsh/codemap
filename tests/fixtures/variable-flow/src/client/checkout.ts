import { cart, type Item } from './cart';

async function submitOrder(items: Item[]) {
  await fetch('/api/orders', { method: 'POST', body: JSON.stringify(items) });
}

export function checkout() {
  if (cart.length === 0) {
    return;
  }
  return submitOrder(cart);
}
