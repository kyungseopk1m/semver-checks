import { object, string } from 'yup';
export const name: string = object({ name: string().required() }).validateSync({}).name;
