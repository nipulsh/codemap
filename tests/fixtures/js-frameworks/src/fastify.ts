import Fastify from 'fastify';
import { findUser } from './service';

const app = Fastify();

async function listUsers() {
  return findUser('all');
}

async function removeUser() {
  return findUser('gone');
}

async function usersPlugin(instance: any) {
  instance.get('/', listUsers);
}

app.get('/users', listUsers);
app.post('/users', { schema: {} }, async (_req, reply) => reply.send({ ok: true }));
app.route({ method: 'DELETE', url: '/users/:id', handler: removeUser });
app.register(async (instance) => {
  instance.get('/health', async () => 'ok');
}, { prefix: '/v1' });
app.register(usersPlugin, { prefix: '/people' });
