import { buildSchema, graphql, parse, validate, type ExecutionResult } from 'graphql';
const schema = buildSchema('type Query { title: String }');
const source = '{ title }';
export const errors = validate(schema, parse(source));
export const result: Promise<ExecutionResult> = graphql({ schema, source });
