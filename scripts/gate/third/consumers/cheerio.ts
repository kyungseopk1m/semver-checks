import { load } from 'cheerio';
const $ = load('<a href="/">Home</a>');
export const links: string[] = $('a').map((_, el) => $(el).attr('href') ?? '').get();
export const text: string = $('a').first().text();
