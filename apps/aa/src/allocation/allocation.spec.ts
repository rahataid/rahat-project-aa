import { assertAllocationsMatch, getAllocations } from './allocation';

describe('getAllocations', () => {
  it('splits equally when nothing is saved', () => {
    const out = getAllocations({ numberOfTokens: 100, allocations: null }, [
      'a',
      'b',
      'c',
      'd',
    ]);
    expect([...out.values()]).toEqual([25, 25, 25, 25]);
  });

  it('keeps the unrounded equal share, as today', () => {
    expect(
      getAllocations({ numberOfTokens: 100 }, ['a', 'b', 'c']).get('a')
    ).toBeCloseTo(33.333, 2);
  });

  it('returns saved amounts, and 0 for a member not in the list', () => {
    const allocations = { a: 70, b: 30 };
    const out = getAllocations({ numberOfTokens: 100, allocations }, [
      'a',
      'b',
      'z',
    ]);
    expect(Object.fromEntries(out)).toEqual({ a: 70, b: 30, z: 0 });
  });

  it('returns an empty map for an empty group', () => {
    expect(getAllocations({ numberOfTokens: 100 }, []).size).toBe(0);
  });
});

describe('assertAllocationsMatch', () => {
  const expected = { a: 75, b: 25 };
  const a = { beneficiaryId: 'a', amount: 75 };
  const b = { beneficiaryId: 'b', amount: 25 };

  it('accepts the computed list in any order', () => {
    expect(() => assertAllocationsMatch([b, a], expected)).not.toThrow();
  });

  it.each([
    ['a member is missing', [a]],
    ['a member appears twice', [a, a]],
    ['there is an extra member', [a, b, { beneficiaryId: 'z', amount: 1 }]],
    ['a stranger replaces a member', [a, { ...b, beneficiaryId: 'z' }]],
    [
      'the amounts differ but keep the total',
      [
        { ...a, amount: 70 },
        { ...b, amount: 30 },
      ],
    ],
    ['the value is not a list', {} as any],
    ['an entry is empty', [a, null as any]],
  ])('rejects when %s', (_case, input) => {
    let error: any;
    try {
      assertAllocationsMatch(input, expected);
    } catch (e) {
      error = e;
    }
    expect(error?.getError()).toEqual({
      message: expect.any(String),
      code: 'ALLOCATIONS_OUTDATED',
    });
  });

  it('rejects an empty list for a group without members', () => {
    expect(() => assertAllocationsMatch([], {})).toThrow();
  });
});
