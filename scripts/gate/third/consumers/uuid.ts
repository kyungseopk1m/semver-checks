import { v4, parse, stringify, validate, version } from 'uuid';
const id = v4();
const bytes: Uint8Array = parse(id);
export const valid: boolean = validate(stringify(bytes)) && version(id) === 4;
