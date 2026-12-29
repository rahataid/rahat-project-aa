import { GroupPurpose } from '@prisma/client';
import { BeneficiaryService } from './beneficiary.service';

jest.mock('../utils/web3', () => ({
  createContractInstance: jest.fn(async () => ({
    benTokens: { staticCall: jest.fn(async () => 0n) },
    decimals: { staticCall: jest.fn(async () => 0n) },
  })),
}));

const familySize = {
  type: 'family_size',
  base_amount: 100,
  base_family_members: 2,
  extra_per_member: 10,
};

// a has 3 members (110), b has none recorded (100), c has 4 (120)
const family = [
  { uuid: 'a', extras: { total_number_of_family_members: 3 } },
  { uuid: 'b', extras: null },
  { uuid: 'c', extras: { total_number_of_family_members: 4 } },
];

// reserveTokenToGroup only touches the collaborators below, so run it against
// a stub instead of building the whole service.
const reserve = async (
  input: Record<string, unknown>,
  opts: { setting?: unknown; members?: { uuid: string }[] } = {}
) => {
  const members = opts.members ?? [{ uuid: 'a' }, { uuid: 'b' }];
  const tx = {
    beneficiaryGroupTokens: {
      create: jest.fn(async (_args: any) => ({ uuid: 'res-1' })),
    },
    beneficiary: { updateMany: jest.fn(async (_args: any) => ({ count: 1 })) },
  };
  const ctx = {
    logger: { debug: jest.fn(), log: jest.fn(), warn: jest.fn() },
    prisma: {
      beneficiaryGroupTokens: { findFirst: jest.fn(async () => null) },
      beneficiaryGroups: {
        findUnique: jest.fn(async () => ({
          uuid: 'group-1',
          name: 'Group A',
          groupPurpose: GroupPurpose.BANK_TRANSFER,
        })),
      },
      beneficiaryToGroup: {
        findMany: jest.fn(async () =>
          members.map((beneficiary) => ({ beneficiary }))
        ),
      },
      $transaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
    },
    settingsService: {
      getPublic: jest.fn(async (name: string) => {
        if (name === 'ALLOCATION_FORMULA_SETTINGS' && opts.setting) {
          return { value: opts.setting };
        }
        throw new Error(`Public setting '${name}' not found`);
      }),
    },
    skipOldPayoutForRemaining: jest.fn(),
    checkIsTokenAlreadyAssigned: jest.fn(async () => ({ isAssignable: true })),
    getSponsorshipStatusForGroup: jest.fn(async () => ({
      isStellarChain: false,
    })),
    eventEmitter: { emit: jest.fn() },
    sseService: { publishEvent: jest.fn() },
  };
  const error = await (BeneficiaryService.prototype as any).reserveTokenToGroup
    .call(Object.setPrototypeOf(ctx, BeneficiaryService.prototype), {
      beneficiaryGroupId: 'group-1',
      title: 'Cash',
      totalTokensReserved: 100,
      isPayoutIntegrated: false,
      ...input,
    })
    .then(
      () => undefined,
      (e: any) => e
    );
  return { error, ctx, tx };
};

const list = (amounts: Record<string, number>) =>
  Object.entries(amounts).map(([beneficiaryId, amount]) => ({
    beneficiaryId,
    amount,
  }));

const latest = (uuids: string[], amount: number) => ({
  where: { uuid: { in: uuids } },
  data: { latestAssignedTokens: amount },
});

describe('BeneficiaryService.reserveTokenToGroup allocations', () => {
  it('saves the computed amounts and each latest assigned amount', async () => {
    const { error, ctx, tx } = await reserve(
      {
        allocations: list({ c: 120, a: 110, b: 100 }),
        totalTokensReserved: 330,
      },
      { setting: familySize, members: family }
    );

    expect(error).toBeUndefined();
    expect(tx.beneficiaryGroupTokens.create.mock.calls[0][0].data).toEqual({
      title: 'Cash',
      groupId: 'group-1',
      numberOfTokens: 330,
      allocations: { a: 110, b: 100, c: 120 },
    });
    expect(tx.beneficiary.updateMany.mock.calls).toEqual([
      [latest(['a'], 110)],
      [latest(['b'], 100)],
      [latest(['c'], 120)],
    ]);
    // same members, same order as the suggest action
    expect(ctx.prisma.beneficiaryToGroup.findMany).toHaveBeenCalledWith({
      where: { groupId: 'group-1', beneficiary: { deletedAt: null } },
      select: { beneficiary: { select: { uuid: true, extras: true } } },
      orderBy: { id: 'asc' },
    });
  });

  it('splits the reserved total for the equal formula, one update per amount', async () => {
    const { error, tx } = await reserve(
      { allocations: list({ a: 34, b: 33, c: 33 }) },
      { members: family }
    );

    expect(error).toBeUndefined();
    expect(
      tx.beneficiaryGroupTokens.create.mock.calls[0][0].data.allocations
    ).toEqual({ a: 34, b: 33, c: 33 });
    expect(tx.beneficiary.updateMany.mock.calls).toEqual([
      [latest(['a'], 34)],
      [latest(['b', 'c'], 33)],
    ]);
  });

  it.each([
    [
      'an amount is stale',
      { allocations: list({ a: 120, b: 100, c: 120 }) },
      340,
    ],
    [
      'the total is not the sum of the amounts',
      { allocations: list({ a: 110, b: 100, c: 120 }) },
      300,
    ],
  ])('saves nothing when %s', async (_case, input, totalTokensReserved) => {
    const { error, ctx } = await reserve(
      { ...input, totalTokensReserved, skipOldPayoutForRemaining: true },
      { setting: familySize, members: family }
    );

    expect(error.getError()).toMatchObject({ code: 'ALLOCATIONS_OUTDATED' });
    expect(ctx.prisma.$transaction).not.toHaveBeenCalled();
    expect(ctx.skipOldPayoutForRemaining).not.toHaveBeenCalled();
  });

  it('writes no allocations without a list, and keeps the equal share as latest', async () => {
    const { error, ctx, tx } = await reserve(
      {},
      // the formula must not matter when no list is sent
      { setting: familySize }
    );

    expect(error).toBeUndefined();
    expect(tx.beneficiaryGroupTokens.create.mock.calls[0][0].data).toEqual({
      title: 'Cash',
      groupId: 'group-1',
      numberOfTokens: 100,
    });
    expect(tx.beneficiary.updateMany.mock.calls).toEqual([
      [latest(['a', 'b'], 50)],
    ]);
    expect(ctx.settingsService.getPublic).not.toHaveBeenCalledWith(
      'ALLOCATION_FORMULA_SETTINGS'
    );
  });

  it('rounds the latest amount down, as the token balance update does', async () => {
    const { tx } = await reserve({}, { members: family });

    expect(tx.beneficiary.updateMany.mock.calls).toEqual([
      [latest(['a', 'b', 'c'], 33)],
    ]);
  });
});

describe('BeneficiaryService.findTokenDetails', () => {
  it('returns the latest assigned amount beside the running total', async () => {
    const findUnique = jest.fn(async () => ({
      benTokens: 175,
      latestAssignedTokens: 75,
      BeneficiaryRedeem: [],
    }));
    const result = await BeneficiaryService.prototype.findTokenDetails.call(
      {
        logger: { debug: jest.fn() },
        prisma: {
          setting: { findUnique: jest.fn(async () => ({ value: {} })) },
          beneficiary: { findUnique },
        },
      },
      { uuid: 'a' }
    );

    expect(result).toMatchObject({
      assignedToken: 175,
      latestAssignedToken: 75,
    });
    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({ latestAssignedTokens: true }),
      })
    );
  });
});
