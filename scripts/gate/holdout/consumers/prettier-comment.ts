import { util } from 'prettier';
export const attach = (node: object, comment: object): void =>
  util.addLeadingComment(node, comment);
