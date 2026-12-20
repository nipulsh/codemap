import { useEffect, useState } from 'react';
import { ProductTable } from './ProductTable';

interface Product {
  id: string;
  price: number;
}

export function ProductList() {
  const [products, setProducts] = useState<Product[]>([]);

  useEffect(() => {
    async function load() {
      const res = await fetch('/api/products');
      const data = await res.json();
      setProducts(data);
    }
    load();
  }, []);

  const remove = (id: string) => setProducts((prev) => prev.filter((p) => p.id !== id));

  return (
    <div>
      <button onClick={() => remove('1')}>x</button>
      <ProductTable items={products} onChange={setProducts} />
    </div>
  );
}

export function OtherList() {
  const products: Product[] = [];
  products.push({ id: '2', price: 1 });
  return products.length;
}
