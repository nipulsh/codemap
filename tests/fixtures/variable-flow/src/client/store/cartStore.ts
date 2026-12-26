import { create } from 'zustand';

export const useCartStore = create<{ items: string[]; add: (id: string) => void; clear: () => void }>((set, get) => ({
  items: [],
  add: (id) => set({ items: [...get().items, id] }),
  clear: () => set({ items: [] }),
}));
