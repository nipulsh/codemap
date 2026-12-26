interface Product {
  id: string;
  price: number;
}

export function ProductTable({ items, onChange }: { items: Product[]; onChange: (next: Product[]) => void }) {
  items.sort((a, b) => a.price - b.price);
  const reset = () => onChange([]);
  return <ul onClick={reset}>{items.map((p) => <li key={p.id}>{p.price}</li>)}</ul>;
}
