// Limit review-only grading to a complete readonly numeric semver record.
// A change to any other member, modifier or primitive remains significant.
function versionParts(text: string): Map<string, string> | undefined {
  if (!text.startsWith('{') || !text.endsWith('}')) return;
  const parts = new Map<string, string>();
  for (const member of text.slice(1, -1).split(';')) {
    if (!member.trim()) continue;
    const match = /^readonly (major|minor|patch): (number|0|[1-9]\d*)$/.exec(member.trim());
    if (!match || parts.has(match[1])) return;
    parts.set(match[1], match[2]);
  }
  return parts.size === 3 ? parts : undefined;
}

export function versionLiteralUpdate(before: string, after: string): boolean {
  const oldParts = versionParts(before);
  const newParts = versionParts(after);
  if (!oldParts || !newParts) return false;
  return [...oldParts].every(([key, value]) => (value === 'number') === (newParts.get(key) === 'number'));
}
