import { parseDocument, stringify, isMap } from 'yaml';
const doc = parseDocument('name: demo');
if (isMap(doc.contents)) doc.set('value', 1);
export const text: string = stringify(doc.toJS());
