import { Editor, Extension, type JSONContent } from '@tiptap/core';
const addon = Extension.create({ name: 'example', addOptions() { return { enabled: true }; } });
export function document(editor: Editor): JSONContent {
  editor.commands.setContent('<p>hello</p>');
  return editor.getJSON();
}
export const extensions = [addon];
