import { parse } from 'postcss';
parse('a {}').walkDecls(d => { d.value = 'inherit'; });
