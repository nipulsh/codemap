export class CartService {
  private items: string[] = [];

  add(id: string) {
    this.items.push(id);
  }

  clear() {
    this.items = [];
  }

  count() {
    return this.items.length;
  }
}

export class OtherService {
  private items: string[] = [];

  add(id: string) {
    this.items.push(id);
  }
}
