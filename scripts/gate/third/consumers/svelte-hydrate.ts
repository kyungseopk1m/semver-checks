import { hydrate, type Component } from 'svelte';
declare const View: Component<{ name: string }>;
export const view = hydrate(View, { target: document.body, props: { name: 'ok' } });
