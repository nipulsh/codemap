import { formatTitle } from '../utils/format';

export function Banner({ title }: { title: string }) {
  return <h1>{formatTitle(title)}</h1>;
}
