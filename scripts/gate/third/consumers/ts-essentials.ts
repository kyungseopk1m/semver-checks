import type { DeepPartial, DeepReadonly, RequiredKeys } from 'ts-essentials';
type Profile = { id: string; user?: { name: string; active: boolean } };
export const patch: DeepPartial<Profile> = { user: { active: true } };
export const key: RequiredKeys<Profile> = 'id';
export const read = (profile: DeepReadonly<Profile>): string => profile.id;
