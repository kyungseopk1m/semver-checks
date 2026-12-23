import { atom } from 'nanostores';
const count = atom(0);
count.set(count.get() + 1);
