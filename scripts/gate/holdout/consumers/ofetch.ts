import { ofetch } from 'ofetch';
const api = ofetch.create({ baseURL: '/api', retry: 1 });
export const load = (id: string): Promise<{ id: string }> =>
  api<{ id: string }>('/items', { query: { id } });
