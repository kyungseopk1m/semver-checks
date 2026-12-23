import type { VirtualElement } from '@floating-ui/dom';
export const rects = (el: VirtualElement) => el.getClientRects?.();
export const virtual: VirtualElement = { getBoundingClientRect: () => new DOMRect() };
