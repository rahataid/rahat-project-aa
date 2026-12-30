// Family size is stored as `family_size`, the same key the core (rahat-platform,
// libs/sdk/src/utils/family-size.ts) uses. Keep the two in step.
export const FAMILY_SIZE_KEY = 'family_size';

const ALIASES = [
  'familysize',
  'totalnumberoffamilymembers',
  'numberoffamilymembers',
  'totalfamilymembers',
  'nooffamilymembers',
  'familymemberssize',
  'familymembers',
  'householdsize',
];

const simplify = (key: string) => key.toLowerCase().replace(/[^a-z0-9]/g, '');

const toSize = (value: unknown) => {
  const size =
    typeof value === 'number' || typeof value === 'string'
      ? Number(value)
      : NaN;
  return Number.isInteger(size) && size > 0 ? size : undefined;
};

// The first whole number above 0 found under any of the names.
export function readFamilySize(extras: unknown): number | undefined {
  const bySimpleKey = new Map(
    Object.entries(extras ?? {}).map(([key, value]) => [simplify(key), value])
  );
  return ALIASES.map((alias) => toSize(bySimpleKey.get(alias))).find(Boolean);
}

// Keeps the family size under FAMILY_SIZE_KEY alone. Only the names that hold a
// size are replaced; every other entry is left as it is.
export function withFamilySize<T>(extras: T): T {
  const size = readFamilySize(extras);
  if (!size) return extras;

  const others = Object.entries(extras as Record<string, unknown>).filter(
    ([key, value]) => !ALIASES.includes(simplify(key)) || !toSize(value)
  );
  const stored = { ...Object.fromEntries(others), [FAMILY_SIZE_KEY]: size };
  return stored as unknown as T;
}
