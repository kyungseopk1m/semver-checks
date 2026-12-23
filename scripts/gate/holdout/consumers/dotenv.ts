import { parse, populate } from 'dotenv';
const env: Record<string, string> = {};
export const updated = populate(env, parse('PORT=8080'));
