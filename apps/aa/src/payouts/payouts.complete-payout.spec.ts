import { PayoutsService } from './payouts.service';

describe('PayoutsService completePayout token return', () => {
  let prisma: any;
  let chain: any;
  let service: any;

  const member = (w: string) => ({
    beneficiaryId: `b-${w}`,
    beneficiary: { walletAddress: w },
  });

  const run = async (token: Record<string, unknown>) => {
    prisma.payouts.findUnique.mockResolvedValue({
      uuid: 'p1',
      status: 'PENDING',
      extras: null,
      beneficiaryRedeem: [
        { uuid: 'r1', beneficiaryWalletAddress: 'W1', status: 'COMPLETED' },
      ],
      beneficiaryGroupToken: { isDisbursed: true, groupId: 'g1', ...token },
    });
    await service.completePayout('p1');
    return chain.queueReturnTokens.mock.calls[0][0];
  };

  beforeEach(() => {
    prisma = {
      $transaction: jest.fn(async (fn: any) => fn(prisma)),
      payouts: { findUnique: jest.fn(), update: jest.fn() },
      beneficiaryRedeem: { updateMany: jest.fn() },
      // W4 joined after the reservation. GONE was removed on the platform, but
      // AA keeps the membership row
      beneficiaryToGroup: {
        findMany: jest.fn().mockResolvedValue(['W1', 'W2', 'W3', 'W4', 'GONE'].map(member)),
      },
    };
    chain = { queueReturnTokens: jest.fn() };
    service = Object.create(PayoutsService.prototype);
    Object.assign(service, {
      prisma,
      moduleRef: { get: () => chain },
      approvalsService: { findLive: jest.fn() },
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    });
  });

  it('returns each unpaid wallet its own saved amount', async () => {
    await expect(
      run({
        numberOfTokens: 155,
        allocations: { 'b-W1': 50, 'b-W2': 70, 'b-W3': 30, 'b-GONE': 5 },
      })
    ).resolves.toStrictEqual({
      payoutUuid: 'p1',
      wallets: ['W2', 'W3', 'W4', 'GONE'],
      amountByWallet: { W2: 70, W3: 30, GONE: 5 },
    });
  });

  it('keeps the equal split for a reservation without saved amounts', async () => {
    await expect(
      run({ numberOfTokens: 40, allocations: null })
    ).resolves.toStrictEqual({
      payoutUuid: 'p1',
      wallets: ['W2', 'W3', 'W4', 'GONE'],
      amountPerWallet: 8,
    });
  });
});
