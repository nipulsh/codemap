import { Hono } from 'hono';
import { findUser } from './service';

const app = new Hono();
const api = new Hono();

api.get('/ping', (c) => c.text('pong'));
api.post('/users/:id', (c) => c.json(findUser(c.req.param('id'))));
app.route('/api', api);
app.get('/', (c) => c.text('hi'));

export default app;
