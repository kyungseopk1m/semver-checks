import type { Rules } from 'marked';
declare const partial: Omit<Rules['other'], 'tableHeader'>;
const extension: Rules['other'] = partial;
