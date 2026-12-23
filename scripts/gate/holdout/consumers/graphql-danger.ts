import { DangerousChangeType } from 'graphql';
type Labels = Record<keyof typeof DangerousChangeType, string>;
declare const current: Omit<Labels, 'INPUT_FIELD_DEFAULT_VALUE_CHANGE'>;
const labels: Labels = current;
