import { BeneficiaryService } from './beneficiary.service';

describe('BeneficiaryService.benTokensUpdate', () => {
  let prisma: any;

  const run = async (allocations: unknown, members: string[]) => {
    prisma = {
      beneficiaryGroups: {
        findUnique: jest.fn().mockResolvedValue({
          tokensReserved: [
            { isDisbursed: false, numberOfTokens: 100, allocations },
          ],
          beneficiaries: members.map((beneficiaryId) => ({ beneficiaryId })),
        }),
      },
      beneficiary: { updateMany: jest.fn((args) => args) },
      $transaction: jest.fn(),
    };

    await BeneficiaryService.prototype.benTokensUpdate.call(
      { prisma, logger: { log: jest.fn(), debug: jest.fn(), warn: jest.fn() } },
      { groupUuid: 'group-1' }
    );

    return prisma.beneficiary.updateMany.mock.calls.map(([{ where, data }]) => [
      where.uuid.in,
      data.benTokens.increment,
    ]);
  };

  it('increments each member by the saved amount', async () => {
    expect(await run({ a: 70, b: 30 }, ['a', 'b'])).toEqual([
      [['a'], 70],
      [['b'], 30],
    ]);
  });

  it('writes one update per distinct amount in one transaction', async () => {
    expect(await run({ a: 40, b: 20, c: 40 }, ['a', 'b', 'c'])).toEqual([
      [['a', 'c'], 40],
      [['b'], 20],
    ]);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.$transaction.mock.calls[0][0]).toHaveLength(2);
  });

  it('skips a member who joined later and one who left', async () => {
    expect(await run({ a: 70, b: 30 }, ['a', 'c'])).toEqual([[['a'], 70]]);
  });

  it('keeps the floored equal split without saved amounts', async () => {
    expect(await run(null, ['a', 'b', 'c'])).toEqual([[['a', 'b', 'c'], 33]]);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
