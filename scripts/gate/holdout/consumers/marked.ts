import { marked, Renderer } from 'marked';
const renderer = new Renderer();
renderer.paragraph = ({ text }) => '<p>' + text + '</p>';
export const html: string = marked.parse('**hi**', { renderer, async: false });
