import { QueryClient, QueryObserver } from '@tanstack/query-core';
const client = new QueryClient();
const observer = new QueryObserver(client, { queryKey: ['rows'], queryFn: async () => [1, 2] });
export const unsubscribe = observer.subscribe(result => result.data?.map(n => n + 1));
export const cached = client.getQueryData<number[]>(['rows']);
