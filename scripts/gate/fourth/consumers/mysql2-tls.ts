import type { SslOptions } from 'mysql2';
export const cert = (ssl: SslOptions): string => ssl.pfx ?? '';
