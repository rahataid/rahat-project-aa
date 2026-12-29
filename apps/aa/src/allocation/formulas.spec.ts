import { parseFormula, suggestAmounts, AllocationFormula } from './formulas';

const members = (...sizes: unknown[]) =>
  sizes.map((size, i) => ({
    uuid: `b${i + 1}`,
    extras: { total_number_of_family_members: size },
  }));

const family: AllocationFormula = {
  type: 'family_size',
  baseAmount: 100,
  baseFamilyMembers: 4,
  extraPerMember: 10,
  extraAmount: 5,
};

const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (e: any) {
    return e.getError().code;
  }
  return undefined;
};

describe('suggestAmounts', () => {
  it('splits a total equally, leftovers in member order', () => {
    expect(
      suggestAmounts(members(1, 5, 9), { type: 'equal' }, 100)
    ).toEqual({ b1: 34, b2: 33, b3: 33 });
  });

  it('adds extra for every member above the base family', () => {
    expect(suggestAmounts(members(6, '5', 4), family)).toEqual({
      b1: 125,
      b2: 115,
      b3: 105,
    });
  });

  it('does not reduce a family smaller than the base', () => {
    expect(suggestAmounts(members(1), family)).toEqual({ b1: 105 });
  });

  it('treats a missing or invalid family size as the base family', () => {
    const list = [
      ...members(0, -2, 'abc', 0.5, 'Infinity'),
      { uuid: 'b6' },
      { uuid: 'b7', extras: null },
    ];
    expect(Object.values(suggestAmounts(list, family))).toEqual(
      Array(7).fill(105)
    );
  });

  it('returns nothing for a group without members', () => {
    expect(suggestAmounts([], family)).toEqual({});
  });

  it('rejects settings that give a beneficiary nothing', () => {
    expect(
      codeOf(() =>
        suggestAmounts(members(1), {
          ...family,
          baseAmount: 0,
          extraAmount: 0,
        })
      )
    ).toBe('INVALID_ALLOCATION_FORMULA_SETTINGS');
  });

  it.each([
    ['total below the member count', 2],
    ['a total that is not a whole number', 10.5],
    ['no total', undefined],
  ])('rejects an equal split with %s', (_, total) => {
    expect(
      codeOf(() =>
        suggestAmounts(members(1, 1, 1), { type: 'equal' }, total)
      )
    ).toBe('ALLOCATION_TOTAL_TOO_SMALL');
  });
});

describe('parseFormula', () => {
  const stored = {
    type: 'family_size',
    base_amount: 100,
    base_family_members: 4,
    extra_per_member: 10,
    extra_amount: 5,
  };

  it('reads the family size parameters', () => {
    expect(parseFormula(stored)).toEqual(family);
  });

  // settings.add uppercases keys, and numbers may be typed as strings
  it('accepts uppercased keys and numeric strings', () => {
    expect(
      parseFormula({
        TYPE: 'family_size',
        BASE_AMOUNT: '100',
        BASE_FAMILY_MEMBERS: '4',
        EXTRA_PER_MEMBER: '10',
        EXTRA_AMOUNT: '5',
      })
    ).toEqual(family);
  });

  it('defaults extra_amount to 0', () => {
    const { extra_amount, ...rest } = stored;
    expect(parseFormula(rest)).toEqual({ ...family, extraAmount: 0 });
  });

  it('needs no parameters for equal', () => {
    expect(parseFormula({ type: 'equal' })).toEqual({ type: 'equal' });
  });

  it.each([null, {}, { type: 5 }, { type: 'land_size' }])(
    'rejects the type in %p',
    (value) => {
      expect(codeOf(() => parseFormula(value))).toBe(
        'UNKNOWN_ALLOCATION_FORMULA'
      );
    }
  );

  it.each([
    ['base_amount', undefined],
    ['base_family_members', -1],
    ['extra_per_member', 2.5],
    ['extra_amount', 'abc'],
    ['base_amount', ''],
  ])('rejects %s = %p', (key, value) => {
    expect(codeOf(() => parseFormula({ ...stored, [key]: value }))).toBe(
      'INVALID_ALLOCATION_FORMULA_SETTINGS'
    );
  });
});
