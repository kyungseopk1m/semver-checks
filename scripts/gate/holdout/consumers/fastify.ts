import fastify from 'fastify';
const app = fastify({ logger: false });
app.get<{ Params: { id: string } }>('/items/:id', (req, reply) =>
  reply.code(200).send({ id: req.params.id }));
export const test = app.inject({ method: 'GET', url: '/items/1' });
