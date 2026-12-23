import type { FastifyInstance } from 'fastify';
declare const stub: Omit<FastifyInstance, 'query'>;
const api: FastifyInstance = stub;
