import { cart } from './cart';

export function zeroQuantities() {
  for (const line of cart) {
    line.qty = 0;
  }
}

export function setQty(id: string, qty: number) {
  cart.find((i) => i.id === id)!.qty = qty;
}

export function swapFirstTwo() {
  [cart[0], cart[1]] = [cart[1], cart[0]];
}

export function emptyCart() {
  cart.length = 0;
}
