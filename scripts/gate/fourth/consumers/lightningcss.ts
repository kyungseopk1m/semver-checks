import { transform } from 'lightningcss';
export const css = transform({ filename: 'a.css', code: Buffer.from('a {}') }).code;
