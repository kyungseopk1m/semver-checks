import { addDays, parseISO, format, differenceInDays } from 'date-fns';
const base = parseISO('2024-01-01');
export const label: string = format(addDays(base, 7), 'yyyy-MM-dd');
export const days: number = differenceInDays(new Date(), base);
