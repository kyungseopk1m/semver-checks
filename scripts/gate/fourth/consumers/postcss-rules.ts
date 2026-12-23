import type { Root } from 'postcss';
export function selectors(root: Root) {
  root.walkRules(rule => { console.log(rule.selector); });
}
