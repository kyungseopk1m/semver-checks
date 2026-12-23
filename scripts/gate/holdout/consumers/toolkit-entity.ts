import type { EntitySelectors } from '@reduxjs/toolkit';
type Selectors = EntitySelectors<{id: number}, unknown, number>;
declare const stub: Omit<Selectors, 'selectByIds'>;
const selectors: Selectors = stub;
