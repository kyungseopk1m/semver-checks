import type { FastifyErrorCodes } from 'fastify';
type Handlers = Record<keyof FastifyErrorCodes, () => void>;
declare const existing: Omit<Handlers, 'FST_ERR_LOG_INVALID_LOG_CONTROLLER'>;
const exhaustive: Handlers = existing;
