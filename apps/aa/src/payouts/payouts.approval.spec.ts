import { RpcException } from '@nestjs/microservices';
import { PayoutMode, PayoutType } from '@prisma/client';
import { isPayoutClosed } from '../utils/getBeneficiaryRedemStatus';
import { PayoutsService } from './payouts.service';

const PAYOUT_UUID = '6c6b7b8a-3a55-4d0b-9c1e-1f5a8f0e2d11';

const pending = () =>
  new RpcException({
    message: 'This payout is waiting for approval',
    code: 'PAYOUT_ERR_APPROVAL_PENDING',
  });

const errorCode = (code: string) => ({
  error: expect.objectContaining({ code }),
});

describe('PayoutsService approval gates', () => {
  let prisma: any;
  let vendors: any;
  let offramp: any;
  let stellarTransfer: any;
  let approvals: any;
  let service: PayoutsService;

  const groupToken = (overrides: Record<string, unknown> = {}) => ({
    uuid: 'gt-1',
    groupId: 'group-1',
    numberOfTokens: 100,
    isDisbursed: true,
    beneficiaryGroup: {
      name: 'Ward 4',
      groupPurpose: 'GENERAL',
      beneficiaries: [{ id: 1 }],
    },
    ...overrides,
  });

  beforeEach(() => {
    prisma = {
      $transaction: jest.fn(async (fn: any) => fn(prisma)),
      beneficiaryGroupTokens: { findFirst: jest.fn() },
      payouts: {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn(),
        create: jest.fn().mockImplementation(async ({ data }: any) => ({
          uuid: PAYOUT_UUID,
          type: data.type,
          mode: data.mode,
          payoutProcessorId: data.payoutProcessorId,
        })),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    vendors = {
      findOne: jest.fn(),
      processVendorOnlinePayout: jest.fn().mockResolvedValue({}),
      processVendorOfflinePayout: jest.fn().mockResolvedValue({}),
    };
    offramp = {
      addToManualPayoutQueue: jest.fn().mockResolvedValue({}),
      getOfframpWalletAddress: jest.fn().mockResolvedValue('0xofframp'),
    };
    stellarTransfer = {
      addBulkToTokenTransferQueue: jest.fn().mockResolvedValue({}),
    };
    approvals = {
      createRequest: jest.fn().mockResolvedValue(null),
      notifyCreated: jest.fn().mockResolvedValue(undefined),
      assertRunnable: jest.fn().mockResolvedValue(undefined),
      isBlocked: jest.fn().mockResolvedValue(false),
      claimExecution: jest.fn().mockResolvedValue(true),
      releaseExecution: jest.fn().mockResolvedValue(undefined),
      findLive: jest.fn().mockResolvedValue(null),
      closeRequest: jest.fn().mockResolvedValue(undefined),
    };

    service = new PayoutsService(
      {} as any,
      prisma,
      vendors,
      offramp,
      stellarTransfer,
      { emit: jest.fn() } as any,
      { get: jest.fn().mockReturnValue('project-1') } as any,
      {
        getSettings: jest
          .fn()
          .mockResolvedValue({ value: { project_name: 'Project' } }),
      } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      approvals
    );
  });

  describe('create', () => {
    const user = { id: 7, name: 'Asha', email: 'asha@example.com' };
    const vendorDto = {
      groupId: 'gt-1',
      type: PayoutType.VENDOR,
      mode: PayoutMode.ONLINE,
      user,
    } as any;
    const manualDto = {
      groupId: 'gt-1',
      type: PayoutType.FSP,
      mode: PayoutMode.ONLINE,
      payoutProcessorId: 'manual-bank-transfer',
      user,
    } as any;

    it('defers a vendor payout start while approval is required', async () => {
      prisma.beneficiaryGroupTokens.findFirst.mockResolvedValue(groupToken());
      approvals.createRequest.mockResolvedValue({ uuid: 'apr-1' });

      await service.create(vendorDto);

      expect(vendors.processVendorOnlinePayout).not.toHaveBeenCalled();
      expect(approvals.createRequest).toHaveBeenCalledWith(
        { entityType: 'PAYOUT', entityUuid: PAYOUT_UUID, requestedBy: user },
        prisma
      );
      expect(approvals.notifyCreated).toHaveBeenCalledWith({ uuid: 'apr-1' });
    });

    it('defers a manual bank transfer while approval is required', async () => {
      prisma.beneficiaryGroupTokens.findFirst.mockResolvedValue(
        groupToken({
          beneficiaryGroup: {
            name: 'Ward 4',
            groupPurpose: 'BANK_TRANSFER',
            beneficiaries: [{ id: 1 }],
          },
        })
      );
      approvals.createRequest.mockResolvedValue({ uuid: 'apr-1' });

      await service.create(manualDto);

      expect(offramp.addToManualPayoutQueue).not.toHaveBeenCalled();
    });

    it('starts a vendor payout as today when approval is off', async () => {
      prisma.beneficiaryGroupTokens.findFirst.mockResolvedValue(groupToken());

      await service.create(vendorDto);

      expect(vendors.processVendorOnlinePayout).toHaveBeenCalled();
      expect(approvals.notifyCreated).not.toHaveBeenCalled();
    });

    it('creates the payout and its request in one transaction', async () => {
      prisma.beneficiaryGroupTokens.findFirst.mockResolvedValue(groupToken());

      await service.create(vendorDto);

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    });

    it("uses the caller's transaction when one is passed", async () => {
      const tx = {
        beneficiaryGroupTokens: {
          findFirst: jest.fn().mockResolvedValue(
            groupToken({ isDisbursed: false })
          ),
        },
        payouts: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockResolvedValue({
            uuid: PAYOUT_UUID,
            type: 'VENDOR',
            mode: 'ONLINE',
          }),
        },
      };

      await service.create(vendorDto, tx as any);

      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(approvals.createRequest).toHaveBeenCalledWith(
        expect.objectContaining({ entityUuid: PAYOUT_UUID }),
        tx
      );
    });

    it('allows a new payout when the previous one was rejected', async () => {
      prisma.beneficiaryGroupTokens.findFirst.mockResolvedValue(groupToken());

      await service.create(vendorDto);

      expect(prisma.payouts.findFirst).toHaveBeenCalledWith({
        where: {
          beneficiaryGroupToken: { uuid: 'gt-1' },
          status: { notIn: ['COMPLETED', 'REJECTED'] },
        },
      });
    });
  });

  describe('triggerPayout', () => {
    beforeEach(() => {
      jest.spyOn(service as any, 'verifyOtp').mockResolvedValue(undefined);
      jest.spyOn(service, 'findOne').mockResolvedValue({
        uuid: PAYOUT_UUID,
        type: 'FSP',
        payoutProcessorId: 'khalti',
        isPayoutTriggered: false,
        extras: { paymentProviderType: 'khalti' },
        beneficiaryGroupToken: {
          isDisbursed: true,
          beneficiaryGroup: { name: 'Ward 4' },
        },
      } as any);
      jest
        .spyOn(service, 'fetchBeneficiaryPayoutDetails')
        .mockResolvedValue([] as any);
    });

    it('refuses an unapproved payout', async () => {
      approvals.assertRunnable.mockRejectedValue(pending());

      await expect(
        service.triggerPayout(PAYOUT_UUID, { email: 'a@b.c' }, '123456')
      ).rejects.toMatchObject(errorCode('PAYOUT_ERR_APPROVAL_PENDING'));
      expect(approvals.claimExecution).not.toHaveBeenCalled();
      expect(stellarTransfer.addBulkToTokenTransferQueue).not.toHaveBeenCalled();
    });

    it('claims the approved run before queueing transfers', async () => {
      await service.triggerPayout(PAYOUT_UUID, { email: 'a@b.c' }, '123456');

      expect(approvals.claimExecution).toHaveBeenCalledWith(
        'PAYOUT',
        PAYOUT_UUID
      );
      expect(stellarTransfer.addBulkToTokenTransferQueue).toHaveBeenCalled();
    });

    it('reports a payout already triggered when the run is taken', async () => {
      approvals.claimExecution.mockResolvedValue(false);

      await expect(
        service.triggerPayout(PAYOUT_UUID, { email: 'a@b.c' }, '123456')
      ).rejects.toMatchObject(errorCode('PAYOUT_ERR_ALREADY_TRIGGERED'));
      expect(stellarTransfer.addBulkToTokenTransferQueue).not.toHaveBeenCalled();
    });

    it('releases the claim when the trigger throws', async () => {
      const boom = new Error('queue down');
      stellarTransfer.addBulkToTokenTransferQueue.mockRejectedValue(boom);

      await expect(
        service.triggerPayout(PAYOUT_UUID, { email: 'a@b.c' }, '123456')
      ).rejects.toBe(boom);
      expect(approvals.releaseExecution).toHaveBeenCalledWith(
        'PAYOUT',
        PAYOUT_UUID,
        boom
      );
    });
  });

  describe('onTokenDisbursed', () => {
    const disbursed = (payout: Record<string, unknown>) =>
      prisma.beneficiaryGroupTokens.findFirst.mockResolvedValue(
        groupToken({
          payout: {
            uuid: PAYOUT_UUID,
            type: 'VENDOR',
            mode: 'ONLINE',
            status: 'NOT_STARTED',
            extras: null,
            ...payout,
          },
        })
      );

    it('does not start a payout waiting for approval', async () => {
      disbursed({});
      approvals.isBlocked.mockResolvedValue(true);

      await service.onTokenDisbursed({ groupUuid: 'group-1' });

      expect(prisma.payouts.updateMany).not.toHaveBeenCalled();
      expect(vendors.processVendorOnlinePayout).not.toHaveBeenCalled();
    });

    it('does not start a rejected payout', async () => {
      disbursed({ extras: { rejectedBy: 'lead@example.com' } });

      await service.onTokenDisbursed({ groupUuid: 'group-1' });

      expect(prisma.payouts.updateMany).not.toHaveBeenCalled();
    });

    it('does not start a payout whose approved run is taken', async () => {
      disbursed({});
      approvals.claimExecution.mockResolvedValue(false);

      await service.onTokenDisbursed({ groupUuid: 'group-1' });

      expect(vendors.processVendorOnlinePayout).not.toHaveBeenCalled();
    });

    it('starts an approved payout', async () => {
      disbursed({});

      await service.onTokenDisbursed({ groupUuid: 'group-1' });

      expect(approvals.claimExecution).toHaveBeenCalledWith(
        'PAYOUT',
        PAYOUT_UUID
      );
      expect(vendors.processVendorOnlinePayout).toHaveBeenCalled();
    });

    it('releases the claim when the start throws', async () => {
      disbursed({});
      vendors.processVendorOnlinePayout.mockRejectedValue(new Error('down'));

      await service.onTokenDisbursed({ groupUuid: 'group-1' });

      expect(approvals.releaseExecution).toHaveBeenCalledWith(
        'PAYOUT',
        PAYOUT_UUID,
        expect.any(Error)
      );
      expect(prisma.payouts.update).toHaveBeenCalledWith({
        where: { uuid: PAYOUT_UUID },
        data: { status: 'NOT_STARTED' },
      });
    });
  });

  describe('onApprovalCompleted', () => {
    const event = { approvalUuid: 'apr-1', entityUuid: PAYOUT_UUID };
    const payoutRow = (overrides: Record<string, unknown> = {}) => ({
      uuid: PAYOUT_UUID,
      type: 'VENDOR',
      mode: 'ONLINE',
      status: 'NOT_STARTED',
      payoutProcessorId: null,
      extras: null,
      beneficiaryGroupToken: groupToken(),
      ...overrides,
    });

    it('ignores disbursement approvals', async () => {
      await service.onApprovalCompleted({
        ...event,
        entityType: 'DISBURSEMENT',
      } as any);

      expect(prisma.payouts.findUnique).not.toHaveBeenCalled();
    });

    it('starts a vendor payout once', async () => {
      prisma.payouts.findUnique.mockResolvedValue(payoutRow());
      approvals.claimExecution
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);

      await service.onApprovalCompleted({ ...event, entityType: 'PAYOUT' });
      await service.onApprovalCompleted({ ...event, entityType: 'PAYOUT' });

      expect(vendors.processVendorOnlinePayout).toHaveBeenCalledTimes(1);
    });

    it('leaves a vendor payout for token disbursal when tokens have not landed', async () => {
      prisma.payouts.findUnique.mockResolvedValue(
        payoutRow({ beneficiaryGroupToken: groupToken({ isDisbursed: false }) })
      );

      await service.onApprovalCompleted({ ...event, entityType: 'PAYOUT' });

      expect(approvals.claimExecution).not.toHaveBeenCalled();
      expect(vendors.processVendorOnlinePayout).not.toHaveBeenCalled();
    });

    it('queues a manual bank transfer', async () => {
      prisma.payouts.findUnique.mockResolvedValue(
        payoutRow({ type: 'FSP', payoutProcessorId: 'manual-bank-transfer' })
      );

      await service.onApprovalCompleted({ ...event, entityType: 'PAYOUT' });

      expect(offramp.addToManualPayoutQueue).toHaveBeenCalledWith({
        payoutUUID: PAYOUT_UUID,
      });
    });

    it('leaves an FSP payout for its trigger', async () => {
      prisma.payouts.findUnique.mockResolvedValue(
        payoutRow({ type: 'FSP', payoutProcessorId: 'khalti' })
      );

      await service.onApprovalCompleted({ ...event, entityType: 'PAYOUT' });

      expect(approvals.claimExecution).not.toHaveBeenCalled();
    });

    it('skips a cancelled payout', async () => {
      prisma.payouts.findUnique.mockResolvedValue(
        payoutRow({ extras: { cancelledBy: 'ops@example.com' } })
      );

      await service.onApprovalCompleted({ ...event, entityType: 'PAYOUT' });

      expect(approvals.claimExecution).not.toHaveBeenCalled();
    });

    it('releases the claim when the start throws', async () => {
      prisma.payouts.findUnique.mockResolvedValue(
        payoutRow({ type: 'FSP', payoutProcessorId: 'manual-bank-transfer' })
      );
      const boom = new Error('queue down');
      offramp.addToManualPayoutQueue.mockRejectedValue(boom);

      await expect(
        service.onApprovalCompleted({ ...event, entityType: 'PAYOUT' })
      ).resolves.toBeUndefined();
      expect(approvals.releaseExecution).toHaveBeenCalledWith(
        'PAYOUT',
        PAYOUT_UUID,
        boom
      );
    });
  });

  describe('onApprovalRejected', () => {
    it('marks the payout REJECTED with the reason', async () => {
      prisma.payouts.findUnique.mockResolvedValue({
        uuid: PAYOUT_UUID,
        extras: { paymentProviderName: 'Khalti' },
      });

      await service.onApprovalRejected({
        approvalUuid: 'apr-1',
        entityType: 'PAYOUT',
        entityUuid: PAYOUT_UUID,
        reason: 'Wrong group',
        decidedByEmail: 'lead@example.com',
      });

      expect(prisma.payouts.update).toHaveBeenCalledWith({
        where: { uuid: PAYOUT_UUID },
        data: {
          status: 'REJECTED',
          extras: {
            paymentProviderName: 'Khalti',
            rejectedBy: 'lead@example.com',
            rejectedReason: 'Wrong group',
          },
        },
      });
    });

    it('marks the payout closed when the rejecting user has no email', async () => {
      prisma.payouts.findUnique.mockResolvedValue({
        uuid: PAYOUT_UUID,
        extras: null,
      });

      await service.onApprovalRejected({
        approvalUuid: 'apr-1',
        entityType: 'PAYOUT',
        entityUuid: PAYOUT_UUID,
        reason: 'Wrong group',
      });

      const { extras } = prisma.payouts.update.mock.calls[0][0].data;
      expect(isPayoutClosed(extras)).toBe(true);
    });

    it('ignores disbursement rejections', async () => {
      await service.onApprovalRejected({
        approvalUuid: 'apr-1',
        entityType: 'DISBURSEMENT',
        entityUuid: 'gt-1',
      });

      expect(prisma.payouts.update).not.toHaveBeenCalled();
    });
  });

  describe('status sync', () => {
    it('leaves a rejected payout alone', async () => {
      await service.syncPayoutStatus(
        {
          uuid: PAYOUT_UUID,
          status: 'REJECTED',
          extras: { rejectedBy: 'lead@example.com' },
          beneficiaryRedeem: [],
        } as any,
        'NOT_STARTED'
      );

      expect(prisma.payouts.update).not.toHaveBeenCalled();
    });
  });

  describe('update', () => {
    beforeEach(() => {
      prisma.payouts.findUnique.mockResolvedValue({ uuid: PAYOUT_UUID });
    });

    it('refuses a payout waiting for approval', async () => {
      approvals.findLive.mockResolvedValue({ status: 'PENDING' });

      await expect(
        service.update(PAYOUT_UUID, { mode: PayoutMode.OFFLINE })
      ).rejects.toMatchObject(errorCode('PAYOUT_ERR_APPROVAL_PENDING'));
      expect(prisma.payouts.update).not.toHaveBeenCalled();
    });

    it('updates a payout with no approval waiting', async () => {
      await service.update(PAYOUT_UUID, { mode: PayoutMode.OFFLINE });

      expect(approvals.findLive).toHaveBeenCalledWith('PAYOUT', PAYOUT_UUID);
      expect(prisma.payouts.update).toHaveBeenCalled();
    });
  });

  describe('backstops', () => {
    it('verifyManualPayout refuses an unapproved payout', async () => {
      approvals.assertRunnable.mockRejectedValue(pending());

      await expect(
        service.verifyManualPayout(PAYOUT_UUID, {})
      ).rejects.toMatchObject(errorCode('PAYOUT_ERR_APPROVAL_PENDING'));
      expect(prisma.payouts.findUnique).not.toHaveBeenCalled();
    });
  });

  describe('cancelling', () => {
    const chain = {
      queueReturnTokens: jest.fn().mockResolvedValue(undefined),
      setTokenReturnState: jest.fn(),
    };

    beforeEach(() => {
      (service as any).moduleRef = { get: jest.fn().mockReturnValue(chain) };
      prisma.payouts.findUnique.mockResolvedValue({
        uuid: PAYOUT_UUID,
        status: 'NOT_STARTED',
        extras: null,
        beneficiaryRedeem: [],
        beneficiaryGroupToken: groupToken(),
      });
      prisma.beneficiaryToGroup = {
        findMany: jest
          .fn()
          .mockResolvedValue([{ beneficiary: { walletAddress: '0xa' } }]),
      };
      prisma.beneficiaryRedeem = { updateMany: jest.fn() };
    });

    it("closes the payout's open approval request", async () => {
      const live = { uuid: 'apr-1', status: 'PENDING', executedAt: null };
      approvals.findLive.mockResolvedValue(live);

      await service.completePayout(PAYOUT_UUID, { email: 'ops@example.com' });

      expect(approvals.closeRequest).toHaveBeenCalledWith(
        live,
        'the payout was cancelled'
      );
    });

    it('keeps the approval record of a payout that already ran', async () => {
      approvals.findLive.mockResolvedValue({
        uuid: 'apr-1',
        status: 'APPROVED',
        executedAt: new Date(),
      });

      await service.completePayout(PAYOUT_UUID, { email: 'ops@example.com' });

      expect(approvals.closeRequest).not.toHaveBeenCalled();
    });
  });
});
