import express from 'express';
import { connectExpressToCodeMap } from '../../../src/runtime/client/index.ts';
import { getOrderHandler } from './handlers.ts';

export const app = express();

// Must run before routes are registered so the middleware wraps them.
export const codemap = connectExpressToCodeMap(app);

app.get('/orders/:id', getOrderHandler);
