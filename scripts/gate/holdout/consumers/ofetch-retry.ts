import { ofetch } from 'ofetch';
type Options = NonNullable<Parameters<typeof ofetch>[1]>;
function delay(options: Options): number { return options.retryDelay ?? 500; }
