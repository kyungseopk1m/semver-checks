import type { Alias } from 'yaml';
function convert(alias: Alias): {} | null { return alias.toJSON(); }
