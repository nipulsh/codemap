import { createAsyncThunk, createSlice } from '@reduxjs/toolkit';

export const fetchProducts = createAsyncThunk('products/fetch', async () => {
  const res = await fetch('/api/products');
  return res.json();
});

const productsSlice = createSlice({
  name: 'products',
  initialState: { items: [] as Array<{ id: string }>, loading: false },
  reducers: {
    setProducts(state, action) {
      state.items = action.payload;
    },
    removeProduct(state, action) {
      state.items = state.items.filter((p) => p.id !== action.payload);
    },
  },
  extraReducers: (builder) => {
    builder.addCase(fetchProducts.fulfilled, (state, action) => {
      state.items = action.payload;
      state.loading = false;
    });
  },
});

export const { setProducts, removeProduct } = productsSlice.actions;
export default productsSlice.reducer;
