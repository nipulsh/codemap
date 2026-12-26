import { useDispatch, useSelector } from 'react-redux';
import { removeProduct, setProducts } from '../store/productsSlice';
import { useCartStore } from '../store/cartStore';

export function Header() {
  const dispatch = useDispatch();
  const items = useSelector((state: any) => state.products.items);
  const count = useCartStore((s) => s.items.length);
  const clear = () => dispatch(setProducts([]));
  const drop = (id: string) => dispatch(removeProduct(id));
  return <header onClick={clear} onDoubleClick={() => drop('1')}>{items.length + count}</header>;
}
