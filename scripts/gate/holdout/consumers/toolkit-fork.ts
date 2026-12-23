import type { ForkedTaskAPI } from '@reduxjs/toolkit';
declare const stub: Omit<ForkedTaskAPI, 'fork'>;
const api: ForkedTaskAPI = stub;
