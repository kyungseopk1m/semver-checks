import type { Lexer } from 'graphql';
declare const mock: Omit<Lexer, '_maxComments' | '_commentCount'>;
const lexer: Lexer = mock;
