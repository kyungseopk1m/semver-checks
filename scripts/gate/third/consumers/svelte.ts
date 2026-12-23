import { tick, onMount } from 'svelte';
import { writable, derived, get } from 'svelte/store';
const count = writable(1);
const doubled = derived(count, value => value * 2);
onMount(() => count.subscribe(() => { void tick(); }));
export const value: number = get(doubled);
