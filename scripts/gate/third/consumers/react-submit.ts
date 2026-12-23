import type { SubmitEvent } from 'react';
declare const mock: Omit<SubmitEvent, 'submitter'>;
export const event: SubmitEvent = mock;
