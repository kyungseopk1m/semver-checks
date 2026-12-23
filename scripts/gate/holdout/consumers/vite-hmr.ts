import type { HMRPayload } from 'vite';
export const patch = (event: HMRPayload) =>
  event.type === 'update' ? event.updates.map(update => update.url) : [];
