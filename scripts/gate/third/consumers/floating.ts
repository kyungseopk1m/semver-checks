import { computePosition, offset, flip, shift, autoUpdate } from '@floating-ui/dom';
export function attach(trigger: HTMLElement, menu: HTMLElement) {
  return autoUpdate(trigger, menu, async () => {
    const { x, y } = await computePosition(trigger, menu, { middleware: [offset(4), flip(), shift()] });
    menu.style.transform = `translate(${x}px, ${y}px)`;
  });
}
