import type { Map } from 'immutable';
export const update = (m: Map<string, number>, path: Iterable<string>) => m.setIn(path, 1);
