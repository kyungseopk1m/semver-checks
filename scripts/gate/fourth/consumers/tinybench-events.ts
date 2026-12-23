import type { BenchEvents } from 'tinybench';
export const labels: Record<BenchEvents, string> = {
  abort: 'stop', add: '+', complete: 'done', cycle: 'tick', error: 'fail',
  remove: '-', reset: 'reset', start: 'run', warmup: 'warm',
};
