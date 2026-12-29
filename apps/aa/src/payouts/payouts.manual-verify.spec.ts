import { PayoutsService } from './payouts.service';

// Manual bank transfer verification moves real tokens: each matched person must
// get their own amount. Runs verifyManualPayout against a stub `this`.
const PAYOUT = '123e4567-e89b-12d3-a456-426614174000';
const OFFICER = `G${'A'.repeat(55)}`;

const person = (id: string) => ({
  uuid: id,
  walletAddress: `W${id}`,
  phone: `phone-${id}`,
  extras: {},
});

const setup = ({
  allocations = null as unknown,
  numberOfTokens = 100,
  members = ['a', 'b'],
  open = ['a', 'b'],
  chain = 'evm',
} = {}) => {
  const add = jest.fn(async () => ({ id: 1 }));
  const update = jest.fn(async () => ({}));
  const create = jest.fn(async () => ({}));

  const service = Object.setPrototypeOf(
    {
      logger: {
        log: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
        error: jest.fn(),
      },
      approvalsService: { assertRunnable: jest.fn() },
      prisma: {
        payouts: {
          findUnique: jest.fn(async () => ({
            beneficiaryGroupToken: {
              numberOfTokens,
              allocations,
              isDisbursed: true,
              beneficiaryGroup: {
                beneficiaries: members.map((id) => ({ beneficiaryId: id })),
              },
            },
          })),
        },
        beneficiary: { findMany: jest.fn(async () => open.map(person)) },
        beneficiaryRedeem: {
          findFirst: jest.fn(async ({ where }) =>
            where.status === 'FIAT_TRANSACTION_INITIATED'
              ? { uuid: `redeem-${where.beneficiaryWalletAddress}` }
              : null
          ),
          update,
          create,
        },
      },
      settingService: {
        getPublic: jest.fn(async () => ({ value: { type: chain } })),
      },
      getFieldOfficerWalletAddress: jest.fn(async () => OFFICER),
      checkAndCompletePayout: jest.fn(),
      batchTransferQueue: { add },
    },
    PayoutsService.prototype
  ) as PayoutsService;

  // one "completed" row per given person, matched on phone number
  const verify = (ids = open) =>
    service.verifyManualPayout(
      PAYOUT,
      Object.fromEntries(
        ids.map((id, i) => [
          i,
          {
            'Transaction Status': 'completed',
            'Phone Number': `phone-${id}`,
          } as any,
        ])
      ),
      'phoneNumber'
    );

  const transfers = () =>
    (add.mock.calls[0] as any)[1].transfers.map((t: any) => [
      t.beneficiaryWalletAddress,
      t.amount,
    ]);

  const completed = () =>
    update.mock.calls.map((c: any) => [c[0].where.uuid, c[0].data.amount]);

  return { verify, add, update, create, transfers, completed };
};

const CANNOT_CALCULATE = {
  error: { code: 'PAYOUT_VERIFY_CANNOT_CALCULATE_TOKEN_AMOUNT' },
};

describe('verifyManualPayout amounts', () => {
  const allocations = { a: 70, b: 30 };

  it('queues each saved amount on EVM', async () => {
    const t = setup({ allocations });
    await t.verify();
    expect(t.transfers()).toEqual([
      ['Wa', '70'],
      ['Wb', '30'],
    ]);
  });

  it('records each saved amount on Stellar', async () => {
    const t = setup({ allocations, chain: 'stellar' });
    await t.verify();
    expect(t.completed()).toEqual([
      ['redeem-Wa', 70],
      ['redeem-Wb', 30],
    ]);
    expect(t.add).not.toHaveBeenCalled();
  });

  describe.each(['evm', 'stellar'])('a matched wallet on %s', (chain) => {
    it.each([
      ['no saved amount', { a: 70 }],
      ['a zero amount', { a: 70, b: 0 }],
      ['a negative amount', { a: 70, b: -30 }],
    ])('with %s stops before anything moves', async (_, saved) => {
      const t = setup({ allocations: saved, chain });
      await expect(t.verify()).rejects.toMatchObject(CANNOT_CALCULATE);
      expect(t.add).not.toHaveBeenCalled();
      expect(t.update).not.toHaveBeenCalled();
      expect(t.create).not.toHaveBeenCalled();
    });
  });

  it('is not blocked by someone without an amount who is not in the file', async () => {
    const t = setup({ allocations: { a: 70 } });
    await t.verify(['a']);
    expect(t.transfers()).toEqual([['Wa', '70']]);
  });

  it('pays someone who has left the group their saved amount', async () => {
    const t = setup({ allocations, members: ['b'] });
    await t.verify();
    expect(t.transfers()).toEqual([
      ['Wa', '70'],
      ['Wb', '30'],
    ]);
  });

  it('still verifies when everyone has left the group', async () => {
    const t = setup({ allocations, members: [] });
    await t.verify();
    expect(t.transfers()).toEqual([
      ['Wa', '70'],
      ['Wb', '30'],
    ]);
  });

  describe('without saved amounts', () => {
    const three = { members: ['a', 'b', 'c'], open: ['a', 'b', 'c'] };

    it('queues the unrounded equal share on EVM', async () => {
      const t = setup(three);
      await t.verify();
      const share = '33.333333333333336';
      expect(t.transfers()).toEqual([
        ['Wa', share],
        ['Wb', share],
        ['Wc', share],
      ]);
    });

    it('records the truncated equal share on Stellar', async () => {
      const t = setup({ ...three, chain: 'stellar' });
      await t.verify();
      expect(t.completed()).toEqual([
        ['redeem-Wa', 33],
        ['redeem-Wb', 33],
        ['redeem-Wc', 33],
      ]);
    });

    it('divides by the current members, also for someone who left', async () => {
      const t = setup({ members: ['b', 'c'], open: ['a'] });
      await t.verify();
      expect(t.transfers()).toEqual([['Wa', '50']]);
    });

    it('fails as before when the group has no members', async () => {
      const t = setup({ members: [] });
      await expect(t.verify()).rejects.toMatchObject({
        error: {
          ...CANNOT_CALCULATE.error,
          message:
            'Payout verification failed: Cannot calculate token amount - no beneficiaries found',
        },
      });
      expect(t.add).not.toHaveBeenCalled();
    });
  });
});
