import type { Property, PrivateIdentifier } from 'estree';
export const key = (node: PrivateIdentifier): Property['key'] => node;
