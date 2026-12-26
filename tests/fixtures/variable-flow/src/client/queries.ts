import { useQuery, useQueryClient } from '@tanstack/react-query';

export function useProducts() {
  return useQuery({
    queryKey: ['products'],
    queryFn: () => fetch('/api/products').then((r) => r.json()),
  });
}

export function useRefreshProducts() {
  const queryClient = useQueryClient();
  return {
    refresh: () => queryClient.invalidateQueries({ queryKey: ['products'] }),
    drop: () => queryClient.removeQueries({ queryKey: ['products'] }),
    put: (rows: unknown[]) => queryClient.setQueryData(['products'], rows),
  };
}
