import type { Server } from 'socket.io';
export const attach = (io: Server, engine: unknown) => io.bind(engine);
