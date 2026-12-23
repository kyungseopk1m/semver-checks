import { produce, enablePatches, produceWithPatches, applyPatches } from 'immer';
enablePatches();
const state = produce({ values: [1] }, draft => { draft.values.push(2); });
const [next, , undo] = produceWithPatches(state, draft => { draft.values.shift(); });
export const previous = applyPatches(next, undo);
