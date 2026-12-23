import type { Rules } from 'marked';
declare const partial: Omit<Rules['other'], 'listInterruptsParagraph'>;
const extension: Rules['other'] = partial;
