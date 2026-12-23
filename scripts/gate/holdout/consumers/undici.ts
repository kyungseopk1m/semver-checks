import { Agent, request, interceptors } from 'undici';
const client = new Agent({ connections: 2 });
export const result = request('https://example.org', { dispatcher: client });
export const failFast = interceptors.responseError({ throwOnError: true });
