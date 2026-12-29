import { GroupPurpose } from '@prisma/client';
import { BeneficiaryService } from './beneficiary.service';

const user = { id: 7, name: 'Asha', email: 'asha@example.com' };

const payload = (overrides: Record<string, unknown> = {}) => ({
  beneficiaryGroupId: 'group-1',
  title: 'Cash',
  numberOfTokens: 10,
  totalTokensReserved: 100,
  isPayoutIntegrated: false,
  user,
  ...overrides,
});

// reserveTokenToGroup only touches the collaborators below, so run it against
// a stub instead of building the whole service.
const reserve = async (
  input: Record<string, unknown>,
  opts: { disburseOnCreate?: boolean; request?: { uuid: string } | null } = {}
) => {
  const request = 'request' in opts ? opts.request : { uuid: 'req-1' };
  const tx = {
    beneficiaryGroupTokens: {
      create: jest.fn(async () => ({ uuid: 'res-1' })),
    },
    beneficiary: { updateMany: jest.fn() },
  };
  let committed = false;
  let notifiedAfterCommit: boolean | undefined;
  const ctx = {
    logger: { debug: jest.fn(), log: jest.fn(), warn: jest.fn() },
    prisma: {
      beneficiaryGroupTokens: { findFirst: jest.fn(async () => null) },
      beneficiaryToGroup: {
        findMany: jest.fn(async () => [{ beneficiary: { uuid: 'b1' } }]),
      },
      beneficiaryGroups: {
        findUnique: jest.fn(async () => ({
          uuid: 'group-1',
          name: 'Group A',
          groupPurpose: GroupPurpose.BANK_TRANSFER,
        })),
      },
      $transaction: jest.fn(async (fn: (t: typeof tx) => Promise<unknown>) => {
        const out = await fn(tx);
        committed = true;
        return out;
      }),
    },
    settingsService: {
      getPublic: jest.fn(async (name: string) => {
        if (
          name === 'DISBURSED_ON_CREATE' &&
          opts.disburseOnCreate !== undefined
        ) {
          return { value: opts.disburseOnCreate };
        }
        throw new Error(`Public setting '${name}' not found`);
      }),
    },
    checkIsTokenAlreadyAssigned: jest.fn(async () => ({ isAssignable: true })),
    getSponsorshipStatusForGroup: jest.fn(async () => ({
      isStellarChain: false,
    })),
    eventEmitter: { emit: jest.fn() },
    sseService: { publishEvent: jest.fn(async () => undefined) },
    payoutService: { create: jest.fn() },
    approvalsService: {
      createRequest: jest.fn(async () => request),
      notifyCreated: jest.fn(async () => {
        notifiedAfterCommit = committed;
      }),
    },
  };
  const result = await (
    BeneficiaryService.prototype as any
  ).reserveTokenToGroup.call(
    // the prototype gives the stub the private helpers
    Object.setPrototypeOf(ctx, BeneficiaryService.prototype),
    input
  );
  return { result, ctx, tx, notifiedAfterCommit: () => notifiedAfterCommit };
};

describe('BeneficiaryService.reserveTokenToGroup approval request', () => {
  it('opens a disbursement approval request for the new reservation in the same transaction', async () => {
    const { result, ctx, tx, notifiedAfterCommit } = await reserve(payload());

    expect(ctx.approvalsService.createRequest).toHaveBeenCalledWith(
      { entityType: 'DISBURSEMENT', entityUuid: 'res-1', requestedBy: user },
      tx
    );
    expect(ctx.approvalsService.notifyCreated).toHaveBeenCalledWith({
      uuid: 'req-1',
    });
    expect(notifiedAfterCommit()).toBe(true);
    expect(result).toMatchObject({ status: 'success', pendingApproval: true });
  });

  it('opens no request when no signed-in user reserved the funds', async () => {
    const { result, ctx } = await reserve(payload({ user: undefined }));

    expect(ctx.approvalsService.createRequest).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: 'success', pendingApproval: false });
  });

  it('opens no request when the project disburses on create', async () => {
    const { result, ctx } = await reserve(payload(), {
      disburseOnCreate: true,
    });

    expect(ctx.approvalsService.createRequest).not.toHaveBeenCalled();
    expect(result).toMatchObject({ pendingApproval: false });
  });

  it('reports no pending approval when approval is off for disbursements', async () => {
    const { result, ctx } = await reserve(payload(), {
      disburseOnCreate: false,
      request: null,
    });

    expect(ctx.approvalsService.createRequest).toHaveBeenCalled();
    expect(ctx.approvalsService.notifyCreated).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: 'success', pendingApproval: false });
  });
});
