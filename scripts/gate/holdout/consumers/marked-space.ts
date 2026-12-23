import type { Rules } from 'marked';
declare const partial: Omit<Rules['other'], 'multipleSpaceTabGlobal'>;
const extension: Rules['other'] = partial;
