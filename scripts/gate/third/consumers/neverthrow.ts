import { ok, err, ResultAsync, type Result } from 'neverthrow';
const parse = (n: number): Result<number, string> => n >= 0 ? ok(n) : err('negative');
export const result: number = parse(3).map(n => n + 1).unwrapOr(0);
export const task = ResultAsync.fromPromise(Promise.resolve(3), String).andThen(parse);
