import type { Configuration, Compiler, Stats } from 'webpack';
export const config: Configuration = {
  mode: 'production', entry: './index.js', output: { filename: '[name].js' },
  plugins: [{ apply(compiler: Compiler) {
    compiler.hooks.done.tap('summary', (stats: Stats) => console.log(stats.hasErrors(), stats.toString('minimal')));
  } }],
};
