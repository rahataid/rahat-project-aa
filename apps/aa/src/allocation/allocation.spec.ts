import { getAllocations } from './allocation';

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
