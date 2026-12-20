import express from 'express';
import { createOrder, listProducts } from './handlers';

const app = express();

app.get('/api/products', listProducts);
app.post('/api/orders', createOrder);

export default app;
