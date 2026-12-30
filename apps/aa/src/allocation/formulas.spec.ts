import { parseFormula, suggestAmounts } from './formulas';

const members = (...sizes: unknown[]) =>
  sizes.map((size, i) => ({
    uuid: `b${i + 1}`,
    extras: { total_number_of_family_members: size },
  }));

const settings = {
  type: 'family_size',
  base_amount: 100,
  base_family_members: 4,
  extra_per_member: 10,
  extra_amount: 5,
};
const family = parseFormula(settings);
const equal = parseFormula({ type: 'equal' });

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
    expect(suggestAmounts(members(1, 5, 9), equal, 100)).toEqual({
      b1: 34,
      b2: 33,
      b3: 33,
    });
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

  it.each([
    ['family_size', { family_size: '6' }, 125],
    [
      'family_size over the older field',
      { family_size: 6, total_number_of_family_members: 9 },
      125,
    ],
    [
      'the older field when family_size is unusable',
      { family_size: '5-7', total_number_of_family_members: 6 },
      125,
    ],
    ['number_of_family_members', { number_of_family_members: '6' }, 125],
  ])('reads %s', (_, extras, amount) => {
    expect(suggestAmounts([{ uuid: 'b1', extras }], family)).toEqual({
      b1: amount,
    });
  });

  it('returns nothing for a group without members', () => {
    expect(suggestAmounts([], family)).toEqual({});
  });

  it('rejects settings that give a beneficiary nothing', () => {
    const nothing = parseFormula({
      ...settings,
      base_amount: 0,
      extra_amount: 0,
    });
    expect(codeOf(() => suggestAmounts(members(1), nothing))).toBe(
      'INVALID_ALLOCATION_FORMULA_SETTINGS'
    );
  });

  it.each([
    ['total below the member count', 2],
    ['a total that is not a whole number', 10.5],
    ['no total', undefined],
  ])('rejects an equal split with %s', (_, total) => {
    expect(codeOf(() => suggestAmounts(members(1, 1, 1), equal, total))).toBe(
      'ALLOCATION_TOTAL_TOO_SMALL'
    );
  });
});

describe('parseFormula', () => {
  // settings.add uppercases keys, and numbers may be typed as strings
  it('accepts uppercased keys and numeric strings', () => {
    const stored = parseFormula({
      TYPE: 'family_size',
      BASE_AMOUNT: '100',
      BASE_FAMILY_MEMBERS: '4',
      EXTRA_PER_MEMBER: '10',
      EXTRA_AMOUNT: '5',
    });
    expect(suggestAmounts(members(6), stored)).toEqual({ b1: 125 });
  });

  it('defaults extra_amount to 0', () => {
    const { extra_amount, ...rest } = settings;
    expect(suggestAmounts(members(6), parseFormula(rest))).toEqual({
      b1: 120,
    });
  });

  it.each([
    undefined,
    null,
    {},
    { type: 5 },
    { type: 'land_size' },
    { type: 'toString' },
  ])('splits equally for %p', (value) => {
    expect(suggestAmounts(members(1, 9), parseFormula(value), 10)).toEqual({
      b1: 5,
      b2: 5,
    });
  });

  it.each([
    ['base_amount', undefined],
    ['base_family_members', -1],
    ['extra_per_member', 2.5],
    ['extra_amount', 'abc'],
    ['base_amount', ''],
  ])('rejects %s = %p', (key, value) => {
    const formula = parseFormula({ ...settings, [key]: value });
    expect(codeOf(() => suggestAmounts(members(1), formula))).toBe(
      'INVALID_ALLOCATION_FORMULA_SETTINGS'
    );
  });
});
