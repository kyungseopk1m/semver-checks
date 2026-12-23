import type { IComputedValue } from 'mobx';
export function reset(value: IComputedValue<number>) { value.set(0); }
