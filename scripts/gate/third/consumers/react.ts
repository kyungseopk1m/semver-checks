import type { ComponentProps, ReactNode, RefObject } from 'react';
export const button: ComponentProps<'button'> = { type: 'button', onClick: e => e.currentTarget.focus() };
export function label(ref: RefObject<HTMLButtonElement | null>): ReactNode { return ref.current?.title; }
