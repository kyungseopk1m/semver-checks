import type { ReleaseType } from 'semver';
export const types: Record<ReleaseType, number> = {
  major: 1, premajor: 2, minor: 3, preminor: 4, patch: 5, prepatch: 6, prerelease: 7,
};
