import type { App } from 'vue';
declare const mock: Omit<App, 'runWithContext'>;
export const app: App = mock;
