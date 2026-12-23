import type { App } from 'vue';
export function configure(app: App) { app.config.unwrapInjectedRef = true; }
