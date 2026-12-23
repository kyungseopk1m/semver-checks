import { createListenerMiddleware } from '@reduxjs/toolkit';
const counts = { effect: 0, predicate: 0 };
export const middleware = createListenerMiddleware({
  onError(_error, info) { counts[info.raisedBy]++; },
});
