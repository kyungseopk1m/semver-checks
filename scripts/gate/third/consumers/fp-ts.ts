import { option as O, either as E } from 'fp-ts';
export const read = (s: string): O.Option<string> => O.fromNullable(s.trim() || null);
export const parsed: E.Either<string, number> = E.map((s: string) => Number(s))(E.right('3'));
