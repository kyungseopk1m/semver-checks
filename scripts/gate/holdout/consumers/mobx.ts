import { makeAutoObservable, autorun, runInAction } from 'mobx';
class Counter {
  count = 0;
  constructor() { makeAutoObservable(this); }
  get double() { return this.count * 2; }
}
const counter = new Counter();
export const stop = autorun(() => { counter.double.toFixed(); });
runInAction(() => { counter.count++; });
