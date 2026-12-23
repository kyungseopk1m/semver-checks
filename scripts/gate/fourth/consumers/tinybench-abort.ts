import { Bench } from 'tinybench';
new Bench().addEventListener('abort', e => { const task: undefined = e.task; });
