import type { ServerOptions } from 'vite';
type Watch = NonNullable<ServerOptions['watch']>;
const config: Watch = { ignored: ['vendor/**'], usePolling: true };
declare const existing: Watch;
const enabled: boolean | undefined = existing.usePolling;
