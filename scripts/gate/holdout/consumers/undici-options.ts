import { interceptors } from 'undici';
type Options = NonNullable<Parameters<typeof interceptors.responseError>[0]>;
export const shouldThrow = (options: Options): boolean => options.throwOnError;
