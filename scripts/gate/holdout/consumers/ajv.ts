import { Ajv, type JSONSchemaType } from 'ajv';
type Data = { id: number };
const schema: JSONSchemaType<Data> = { type: 'object', properties: { id: { type: 'number' } }, required: ['id'] };
const validate = new Ajv().compile(schema);
export const id = (value: unknown) => validate(value) ? value.id : null;
