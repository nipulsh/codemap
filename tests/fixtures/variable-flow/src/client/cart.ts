export interface Item {
  id: string;
  qty: number;
}

export const MAX_ITEMS = 20;
export const LABELS = { empty: 'Cart is empty' };

export let cart: Item[] = [];
const cartMeta: { coupon?: string } = {};

export function addToCart(item: Item) {
  cart.push(item);
}

export function removeFromCart(id: string) {
  const index = cart.findIndex((i) => i.id === id);
  if (index >= 0) {
    cart.splice(index, 1);
  }
}

export function clearCart() {
  cart = [];
  delete cartMeta.coupon;
}

export function bumpAll() {
  cart.forEach((i) => {
    i.qty += 1;
  });
}

export function aliasAndCopy(extra: Item) {
  const same = cart;
  same.push(extra);
  const snapshot = [...cart];
  snapshot.push(extra);
}

function shadow(cart: Item[]) {
  cart.push({ id: 'x', qty: 1 });
}

export function useShadow() {
  shadow([]);
}
