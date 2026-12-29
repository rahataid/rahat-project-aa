import { PayoutsService } from './payouts.service';

// a was allocated 70 and b 30 of 100. The methods under test only touch the
// collaborators below, so run them against a stub `this`.
const saved = { a: 70, b: 30 };

const members = [
  { beneficiaryId: 'a', beneficiary: { uuid: 'a', walletAddress: 'WA' } },
  { beneficiaryId: 'b', beneficiary: { uuid: 'b', walletAddress: 'WB' } },
];

const token = (
  allocations: unknown,
  ids: any[] = members,
  extra: Record<string, unknown> = {}
) => ({
  uuid: 'res-1',
  groupId: 'group-1',
  numberOfTokens: 100,
  allocations,
  isDisbursed: true,
  beneficiaryGroup: {
    name: 'Group A',
    beneficiaries: ids,
    _count: { beneficiaries: ids.length },
  },
  ...extra,
});

const redeem = (amount: number, status: string) => ({
  amount,
  status,
  isCompleted: status.endsWith('COMPLETED'),
});

const stub = (ctx: Record<string, unknown>) =>
  Object.setPrototypeOf(
    {
      logger: {
        log: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
        error: jest.fn(),
      },
      ...ctx,
    },
    PayoutsService.prototype
  );

const call = (method: string, ctx: unknown, ...args: unknown[]): Promise<any> =>
  (PayoutsService.prototype as any)[method].apply(ctx, args);

describe('payout amounts', () => {
  const details = (groupToken: unknown) =>
    call(
      'fetchBeneficiaryPayoutDetails',
      stub({
        findOne: jest.fn(async () => ({ beneficiaryGroupToken: groupToken })),
      }),
      'payout-1'
    );

  const incomplete = (groupToken: unknown, ids: string[]) =>
    call(
      'fetchBeneficiariesWithIncompleteRedeems',
      stub({
        prisma: {
          beneficiary: {
            findMany: jest.fn(async () =>
              ids.map((id) => ({
                uuid: id,
                walletAddress: `W${id.toUpperCase()}`,
              }))
            ),
          },
        },
      }),
      'payout-1',
      { beneficiaryGroupToken: groupToken }
    );

  const amounts = (rows: any[]) =>
    rows.map((r) => [r.walletAddress, r.amount]);

  it('pays each wallet its saved amount', async () => {
    expect(amounts(await details(token(saved)))).toEqual([
      ['WA', 70],
      ['WB', 30],
    ]);
  });

  it('splits equally when nothing is saved', async () => {
    expect(amounts(await details(token(null)))).toEqual([
      ['WA', 50],
      ['WB', 50],
    ]);
  });

  it('gives an incomplete redeem its saved amount', async () => {
    expect(amounts(await incomplete(token(saved), ['b']))).toEqual([['WB', 30]]);
  });

  it('splits incomplete redeems equally when nothing is saved', async () => {
    // c has left the group since: still the equal share, as before
    expect(amounts(await incomplete(token(null), ['b', 'c']))).toEqual([
      ['WB', 50],
      ['WC', 50],
    ]);
  });

  it('retries a failed redeem with the amount it was created with', async () => {
    const payload = await call(
      'createFailedRequestPayout',
      stub({
        beneficiaryService: {
          getBeneficiaryRedeem: jest.fn(async () => ({
            uuid: 'redeem-b',
            amount: 30,
            info: { offrampWalletAddress: 'OFF', offrampType: 'CIPS' },
            Beneficiary: { extras: {} },
          })),
        },
      }),
      'redeem-b'
    );

    expect(payload.amount).toBe(30);
  });
});

describe('payout totals', () => {
  const findOne = (
    groupToken: unknown,
    redeems: unknown[],
    type = 'FSP'
  ): Promise<any> =>
    call(
      'findOne',
      stub({
        prisma: {
          payouts: {
            findUnique: jest.fn(async () => ({
              uuid: 'payout-1',
              type,
              extras: {},
              beneficiaryGroupToken: groupToken,
              beneficiaryRedeem: redeems,
            })),
          },
        },
        syncPayoutStatus: jest.fn(),
        calculatePayoutCompletionGap: jest.fn(async () => 'N/A'),
        calculateGroupGap: jest.fn(async () => null),
        resolveActivationTime: jest.fn(async () => null),
        beneficiaryService: {
          getFailedBeneficiaryRedeemByPayoutUUID: jest.fn(async () => []),
        },
      }),
      'payout-1'
    );

  const findAll = async (
    groupToken: unknown,
    redeems: unknown[],
    { type = 'FSP', status = 'PENDING', cached = null as unknown } = {}
  ) => {
    const findMany = jest.fn(async (_query: any) => [
      {
        uuid: 'payout-1',
        type,
        status,
        extras: {},
        beneficiaryGroupToken: groupToken,
        beneficiaryRedeem: redeems,
      },
    ]);
    const result = await call(
      'findAll',
      stub({
        prisma: { payouts: { findMany, count: jest.fn(async () => 1) } },
        redisService: { get: jest.fn(async () => cached) },
        syncPayoutStatus: jest.fn(),
      }),
      {}
    );
    return { row: result.data[0], query: findMany.mock.calls[0][0] };
  };

  // only b has been paid so far
  const fsp = [
    redeem(30, 'TOKEN_TRANSACTION_COMPLETED'),
    redeem(30, 'FIAT_TRANSACTION_COMPLETED'),
    redeem(70, 'FIAT_TRANSACTION_FAILED'),
  ];
  const vendor = [redeem(30, 'COMPLETED'), redeem(70, 'PENDING')];

  it.each([
    ['FSP', fsp],
    ['VENDOR', vendor],
  ])('%s: sums the paid amounts', async (type, redeems) => {
    expect((await findOne(token(saved), redeems, type)).totalSuccessAmount).toBe(
      30
    );
    expect(
      (await findAll(token(saved), redeems, { type })).row.totalSuccessAmount
    ).toBe(30);
  });

  it('shows the reserved total once completed', async () => {
    const done = [
      redeem(70, 'TOKEN_TRANSACTION_COMPLETED'),
      redeem(70, 'FIAT_TRANSACTION_COMPLETED'),
      redeem(30, 'TOKEN_TRANSACTION_COMPLETED'),
      redeem(30, 'FIAT_TRANSACTION_COMPLETED'),
    ];
    expect((await findOne(token(saved), done)).totalSuccessAmount).toBe(100);
    expect(
      (await findAll(token(saved), done, { status: 'COMPLETED' })).row
        .totalSuccessAmount
    ).toBe(100);
  });

  it('ignores the progress cache, which counts failed transfers too', async () => {
    const cached = { totalSuccessAmount: 100 };
    expect(
      (await findAll(token(saved), fsp, { cached })).row.totalSuccessAmount
    ).toBe(30);
    expect(
      (await findAll(token(null), fsp, { cached })).row.totalSuccessAmount
    ).toBe(100);
  });

  it('keeps the equal share when nothing is saved', async () => {
    const three = [...members, { beneficiaryId: 'c', beneficiary: {} }];
    const one = [redeem(33, 'FIAT_TRANSACTION_COMPLETED')];
    expect((await findOne(token(null, three), one)).totalSuccessAmount).toBe(
      100 / 3
    );
    expect(
      (await findAll(token(null, three), one)).row.totalSuccessAmount
    ).toBe(100 / 3);
  });

  it('loads and returns allocations', async () => {
    const { row, query } = await findAll(token(saved), fsp);
    const select = query.include.beneficiaryGroupToken.select;
    expect(select.allocations).toBe(true);
    expect(select.beneficiaryGroup.select.tokensReserved.select.allocations).toBe(
      true
    );
    expect(query.include.beneficiaryRedeem.select.amount).toBe(true);
    expect(row.beneficiaryGroupToken.allocations).toEqual(saved);
    expect(row.beneficiaryRedeem).toBeUndefined();

    const one = await call(
      'getOne',
      stub({
        findOne: jest.fn(async () => ({
          beneficiaryGroupToken: token(saved),
          beneficiaryRedeem: [],
        })),
      }),
      'payout-1'
    );
    expect(one.beneficiaryGroupToken.allocations).toEqual(saved);
  });
});

describe('downloadPayoutLogs budget', () => {
  const budgets = async (allocations: unknown) => {
    const findUnique = jest.fn(async (_query: any) => ({
      type: 'FSP',
      beneficiaryGroupToken: token(allocations),
      beneficiaryRedeem: [],
    }));
    const rows = await call(
      'downloadPayoutLogs',
      stub({
        prisma: { payouts: { findUnique } },
        getFilteredFspRedeems: jest.fn(async () => [
          redeem(70, 'FIAT_TRANSACTION_FAILED'),
          redeem(30, 'FIAT_TRANSACTION_COMPLETED'),
        ]),
      }),
      'payout-1'
    );
    expect(
      findUnique.mock.calls[0][0].include.beneficiaryGroupToken.select
        .allocations
    ).toBe(true);
    return rows.map((r: any) => r['Actual Budget']);
  };

  it('uses the redeem amount when amounts are saved', async () => {
    expect(await budgets(saved)).toEqual([70, 30]);
  });

  it('keeps the equal share when nothing is saved', async () => {
    expect(await budgets(null)).toEqual([50, 50]);
  });
});

describe('payout created notification', () => {
  const description = async (allocations: unknown) => {
    const emit = jest.fn();
    const prisma = {
      beneficiaryGroupTokens: {
        findFirst: jest.fn(async () => token(allocations)),
      },
      payouts: { findFirst: jest.fn(async () => null) },
      $transaction: jest.fn(async () => ({
        payout: { uuid: 'payout-1', type: 'FSP' },
        approval: null,
      })),
    };
    await call(
      'create',
      stub({
        prisma,
        appService: { getSettings: jest.fn(async () => ({ value: {} })) },
        configService: { get: jest.fn(() => 'project-1') },
        validateGroupPurposeForPayoutType: jest.fn(),
        eventEmitter: { emit },
      }),
      { groupId: 'res-1', type: 'FSP', payoutProcessorId: 'cips' }
    );
    return emit.mock.calls[0][1].payload.description;
  };

  it('states the total when amounts are saved', async () => {
    expect(await description(saved)).toContain(
      'with 2 beneficiaries with Rs 100 in total'
    );
  });

  it('keeps the per-person wording when nothing is saved', async () => {
    expect(await description(null)).toContain(
      'with 2 beneficiaries with Rs 50 each'
    );
  });
});

// c joined after the amounts were saved, so c is never paid
describe('members with no saved amount', () => {
  const late = {
    beneficiaryId: 'c',
    beneficiary: { uuid: 'c', walletAddress: 'WC' },
  };
  const withLate = (allocations: unknown) =>
    token(allocations, [...members, late]);

  // token + fiat legs for a and b, nothing for c
  const paidAB = [70, 70, 30, 30].map((amount, i) =>
    redeem(
      amount,
      i % 2 ? 'FIAT_TRANSACTION_COMPLETED' : 'TOKEN_TRANSACTION_COMPLETED'
    )
  );
  const manualAB = [
    redeem(70, 'FIAT_TRANSACTION_COMPLETED'),
    redeem(30, 'FIAT_TRANSACTION_COMPLETED'),
  ];

  const payout = (
    allocations: unknown,
    redeems: unknown[],
    extra: Record<string, unknown> = {}
  ) => ({
    uuid: 'payout-1',
    type: 'FSP',
    status: 'PENDING',
    extras: {},
    beneficiaryGroupToken: withLate(allocations),
    beneficiaryRedeem: redeems,
    ...extra,
  });

  const manual = {
    payoutProcessorId: 'manual-bank-transfer',
    extras: { paymentProviderType: 'manual_bank_transfer' },
  };

  const queued = async (allocations: unknown) =>
    (
      await call(
        'fetchBeneficiaryPayoutDetails',
        stub({
          findOne: jest.fn(async () => ({
            beneficiaryGroupToken: withLate(allocations),
          })),
        }),
        'payout-1'
      )
    ).map((r: any) => r.walletAddress);

  it('is not queued', async () => {
    expect(await queued(saved)).toEqual(['WA', 'WB']);
  });

  it('is still queued when nothing is saved', async () => {
    expect(await queued(null)).toEqual(['WA', 'WB', 'WC']);
  });

  const viaRedeemWrite = async (row: any) => {
    const findUnique = jest.fn(async (_query: any) => row);
    const syncPayoutStatus = jest.fn();
    await call(
      'checkAndCompletePayout',
      stub({ prisma: { payouts: { findUnique } }, syncPayoutStatus }),
      'payout-1'
    );
    const select =
      findUnique.mock.calls[0][0].include.beneficiaryGroupToken.select;
    expect(select.allocations).toBe(true);
    expect(select.beneficiaryGroup.select.beneficiaries).toEqual({
      select: { beneficiaryId: true },
    });
    return syncPayoutStatus.mock.calls[0][1];
  };

  const viaList = async (row: any) => {
    const findMany = jest.fn(async (_query: any) => [row]);
    const syncPayoutStatus = jest.fn();
    const result = await call(
      'findAll',
      stub({
        prisma: { payouts: { findMany, count: jest.fn(async () => 1) } },
        redisService: { get: jest.fn() },
        syncPayoutStatus,
      }),
      {}
    );
    const group =
      findMany.mock.calls[0][0].include.beneficiaryGroupToken.select
        .beneficiaryGroup;
    expect(group.select.beneficiaries).toEqual({
      select: { beneficiaryId: true },
    });
    // member ids are loaded for counting only
    expect(
      result.data[0].beneficiaryGroupToken.beneficiaryGroup.beneficiaries
    ).toBeUndefined();
    return {
      status: syncPayoutStatus.mock.calls[0][1],
      total: result.data[0].totalSuccessAmount,
    };
  };

  const viaDetail = async (row: any) => {
    const syncPayoutStatus = jest.fn();
    const result = await call(
      'findOne',
      stub({
        prisma: { payouts: { findUnique: jest.fn(async () => row) } },
        syncPayoutStatus,
        calculatePayoutCompletionGap: jest.fn(async () => 'N/A'),
        calculateGroupGap: jest.fn(async () => null),
        resolveActivationTime: jest.fn(async () => null),
        beneficiaryService: {
          getFailedBeneficiaryRedeemByPayoutUUID: jest.fn(async () => []),
        },
      }),
      'payout-1'
    );
    return { status: syncPayoutStatus.mock.calls[0][1], result };
  };

  it.each([
    ['online', paidAB, {}],
    ['manual', manualAB, manual],
    [
      'vendor',
      [redeem(70, 'COMPLETED'), redeem(30, 'COMPLETED')],
      { type: 'VENDOR' },
    ],
  ])(
    '%s payout completes without them on every path',
    async (_name, redeems, extra) => {
      const row = () => payout(saved, redeems, extra);
      expect(await viaRedeemWrite(row())).toBe('COMPLETED');
      expect(await viaList(row())).toEqual({ status: 'COMPLETED', total: 100 });
      const { status, result } = await viaDetail(row());
      expect(status).toBe('COMPLETED');
      expect(result).toMatchObject({
        isCompleted: true,
        totalSuccessRequests: 2,
        totalSuccessAmount: 100,
      });
    }
  );

  it.each([
    ['nothing is saved', null, 'FSP'],
    ['nothing is saved on a VENDOR payout', null, 'VENDOR'],
  ])('is still counted when %s', async (_name, allocations, type) => {
    const redeems =
      type === 'FSP'
        ? paidAB
        : [redeem(70, 'COMPLETED'), redeem(30, 'COMPLETED')];
    const row = () => payout(allocations, redeems, { type });
    expect(await viaRedeemWrite(row())).toBe('PENDING');
    expect((await viaList(row())).status).toBe('PENDING');
    const { status, result } = await viaDetail(row());
    expect(status).toBe('PENDING');
    expect(result.isCompleted).toBe(false);
  });
});

describe('a member who left the group', () => {
  it('keeps their saved amount on an open redeem', async () => {
    const rows = await call(
      'fetchBeneficiariesWithIncompleteRedeems',
      stub({
        prisma: {
          beneficiary: {
            findMany: jest.fn(async () => [{ uuid: 'b', walletAddress: 'WB' }]),
          },
        },
      }),
      'payout-1',
      { beneficiaryGroupToken: token(saved, [members[0]]) }
    );
    expect(rows.map((r: any) => r.amount)).toEqual([30]);
  });
});
