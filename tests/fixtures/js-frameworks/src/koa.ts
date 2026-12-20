import Router from '@koa/router';
import { findUser } from './service';

const router = new Router({ prefix: '/api' });

function getItem(ctx: any) {
  ctx.body = findUser(ctx.params.id);
}

router.get('/items/:id', getItem);
router.post('/items', (ctx) => {
  ctx.body = { created: true };
});

const admin = new Router();
admin.prefix('/admin');
admin.delete('/items/:id', getItem);
