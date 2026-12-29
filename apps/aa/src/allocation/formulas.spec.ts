import { suggestAmounts } from './formulas';

const members = (...sizes: unknown[]) =>
  sizes.map((size, i) => ({
    uuid: `b${i + 1}`,
    extras: { total_number_of_family_members: size },
  }));

const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (e: any) {
    return e.getError().code;
  }
  return undefined;
};

describe('suggestAmounts', () => {
  it('splits equally in whole numbers, leftovers in member order', () => {
    expect(suggestAmounts(members(1, 5, 9), 'equal', 100)).toEqual({
      b1: 34,
      b2: 33,
      b3: 33,
    });
  });

  it('splits by family size', () => {
    expect(suggestAmounts(members(3, '1'), 'family_size', 100)).toEqual({
      b1: 75,
      b2: 25,
    });
  });

  it('gives leftovers to the largest fractions first', () => {
    // shares 1.67, 3.33, 5
    expect(suggestAmounts(members(1, 2, 3), 'family_size', 10)).toEqual({
      b1: 2,
      b2: 3,
      b3: 5,
    });
  });

  it('counts a missing or invalid family size as 1', () => {
    const list = [
      ...members(0, -2, 'abc', 0.5),
      { uuid: 'b5' },
      { uuid: 'b6', extras: null },
    ];
    expect(Object.values(suggestAmounts(list, 'family_size', 60))).toEqual(
      Array(6).fill(10)
    );
  });

  it('counts a non-finite family size as 1', () => {
    expect(
      suggestAmounts(members('Infinity', '1e999', 2), 'family_size', 40)
    ).toEqual({ b1: 10, b2: 10, b3: 20 });
  });

  it('returns nothing for a group without members', () => {
    expect(suggestAmounts([], 'family_size', 100)).toEqual({});
  });

  it('rejects an unknown formula', () => {
    expect(
      codeOf(() => suggestAmounts(members(1), 'land_size' as any, 100))
    ).toBe('UNKNOWN_ALLOCATION_FORMULA');
  });

  it.each([
    ['total below the member count', members(1, 1, 1), 'equal', 2],
    ['a share that rounds to 0', members(100, 1), 'family_size', 10],
    ['a total that is not a whole number', members(1, 1), 'equal', 10.5],
  ] as const)('rejects %s', (_, list, type, total) => {
    expect(codeOf(() => suggestAmounts(list, type, total))).toBe(
      'ALLOCATION_TOTAL_TOO_SMALL'
    );
  });
});
