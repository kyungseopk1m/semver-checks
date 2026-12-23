import { EditorState } from '@codemirror/state';
export const length: number = EditorState.create({ doc: 'hello' }).doc.length;
