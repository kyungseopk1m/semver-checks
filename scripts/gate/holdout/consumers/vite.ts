import { defineConfig, type Plugin } from 'vite';
const plugin: Plugin = { name: 'banner', transform(code) { return '// banner\n' + code; } };
export default defineConfig({ plugins: [plugin], server: { port: 3100 } });
