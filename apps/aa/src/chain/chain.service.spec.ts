import { Prisma } from '@prisma/client';
import { PrismaService } from '@rumsan/prisma';
import { SettingsService } from '@rumsan/settings';
import { ApprovalsService } from '../approvals/approvals.service';
import { ChainQueueService } from './chain-queue.service';
import { ChainService } from './chain.service';

const approvalOn = {
  value: {
    enabledFor: { DISBURSEMENT: true },
    layers: [{ label: 'Program review', notifyEmails: [] }],
  },
};
const approvalOff = {
  value: {
    enabledFor: { DISBURSEMENT: false },
    layers: [{ label: 'Program review', notifyEmails: [] }],
  },
};

const requester = { id: 1, name: 'Asha', email: 'asha@example.org' };

const errorCode = (code: string) => ({
  error: expect.objectContaining({ code }),
});

describe('ChainService disbursement approval', () => {
  let queue: { disburse: jest.Mock; preDisburse: jest.Mock };
  let prisma: any;
  let settings: { getPublic: jest.Mock };
  let approvals: {
    createRequest: jest.Mock;
    notifyCreated: jest.Mock;
    claimExecution: jest.Mock;
    releaseExecution: jest.Mock;
  };
  let service: ChainService;

  beforeEach(() => {
    queue = {
      disburse: jest.fn().mockResolvedValue({ queued: true }),
      preDisburse: jest.fn(),
    };
    prisma = {
      beneficiaryGroupTokens: {
        findMany: jest.fn().mockResolvedValue([
          { uuid: 'res-1', groupId: 'g1' },
          { uuid: 'res-2', groupId: 'g2' },
        ]),
        findUnique: jest.fn().mockResolvedValue({
          uuid: 'res-1',
          groupId: 'g1',
          title: 'Phase 1 tokens',
          isDisbursed: false,
        }),
      },
      approvalRequest: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest
          .fn()
          .mockResolvedValue({ uuid: 'req-1', payload: { dName: 'Phase 1' } }),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    prisma.$transaction = jest.fn(async (fn: any) => fn(prisma));
    settings = { getPublic: jest.fn().mockResolvedValue(approvalOn) };
    approvals = {
      createRequest: jest.fn(async ({ entityUuid }) => ({
        uuid: `req-for-${entityUuid}`,
        entityUuid,
      })),
      notifyCreated: jest.fn().mockResolvedValue(undefined),
      claimExecution: jest.fn().mockResolvedValue(true),
      releaseExecution: jest.fn().mockResolvedValue(undefined),
    };
    service = new ChainService(
      queue as unknown as ChainQueueService,
      prisma as PrismaService,
      settings as unknown as SettingsService,
      approvals as unknown as ApprovalsService
    );
  });

  describe('disburse', () => {
    it('sends a disbursement with no user straight through', async () => {
      const dto = { dName: 'Phase activation' };

      await expect(service.disburse(dto)).resolves.toEqual({ queued: true });

      expect(queue.disburse).toHaveBeenCalledWith(dto);
      expect(settings.getPublic).not.toHaveBeenCalled();
      expect(approvals.createRequest).not.toHaveBeenCalled();
    });

    it('sends it straight through when disbursement approval is off', async () => {
      settings.getPublic.mockResolvedValue(approvalOff);
      const dto = { dName: 'Phase 1', groups: ['g1'], user: requester };

      await service.disburse(dto);

      expect(queue.disburse).toHaveBeenCalledWith(dto);
      expect(approvals.createRequest).not.toHaveBeenCalled();
    });

    it('creates one approval per group reservation instead of disbursing', async () => {
      const result = await service.disburse({
        dName: 'Phase 1',
        groups: ['g1', 'g2'],
        user: requester,
      });

      expect(queue.disburse).not.toHaveBeenCalled();
      expect(prisma.beneficiaryGroupTokens.findMany).toHaveBeenCalledWith({
        where: { groupId: { in: ['g1', 'g2'] }, isDisbursed: false },
        orderBy: { createdAt: 'desc' },
        select: { uuid: true, groupId: true },
      });
      expect(approvals.createRequest).toHaveBeenCalledTimes(2);
      expect(approvals.createRequest).toHaveBeenCalledWith(
        {
          entityType: 'DISBURSEMENT',
          entityUuid: 'res-1',
          requestedBy: requester,
          payload: { dName: 'Phase 1' },
        },
        prisma
      );
      expect(approvals.notifyCreated).toHaveBeenCalledTimes(2);
      expect(result).toEqual({
        pending: true,
        approvals: [
          { groupUuid: 'g1', approvalUuid: 'req-for-res-1' },
          { groupUuid: 'g2', approvalUuid: 'req-for-res-2' },
        ],
      });
    });

    it('uses the latest undisbursed reservation of each group', async () => {
      prisma.beneficiaryGroupTokens.findMany.mockResolvedValue([
        { uuid: 'res-new', groupId: 'g1' },
        { uuid: 'res-old', groupId: 'g1' },
      ]);

      await service.disburse({ dName: 'Phase 1', groups: ['g1'], user: requester });

      expect(approvals.createRequest).toHaveBeenCalledTimes(1);
      expect(approvals.createRequest).toHaveBeenCalledWith(
        expect.objectContaining({ entityUuid: 'res-new' }),
        prisma
      );
    });

    it('uses every disbursable group when none are given', async () => {
      await service.disburse({ dName: 'Phase 1', user: requester });

      expect(prisma.beneficiaryGroupTokens.findMany).toHaveBeenCalledWith({
        where: {
          numberOfTokens: { gt: 0 },
          isDisbursed: false,
          status: { notIn: ['STARTED', 'DISBURSED', 'PARTIALLY_DISBURSED'] },
        },
        orderBy: { createdAt: 'desc' },
        select: { uuid: true, groupId: true },
      });
    });

    it('reports when no group has a reservation to disburse', async () => {
      prisma.beneficiaryGroupTokens.findMany.mockResolvedValue([]);

      const result = await service.disburse({
        dName: 'Phase 1',
        groups: ['g9'],
        user: requester,
      });

      expect(result).toEqual({
        pending: false,
        approvals: [],
        message: 'No groups found for disbursement',
      });
      expect(queue.disburse).not.toHaveBeenCalled();
    });

    it('refuses when a group already has an approval in progress', async () => {
      prisma.approvalRequest.findMany.mockResolvedValue([
        { entityUuid: 'res-1' },
      ]);

      await expect(
        service.disburse({ dName: 'Phase 1', groups: ['g1', 'g2'], user: requester })
      ).rejects.toMatchObject({
        error: expect.objectContaining({
          code: 'DISBURSEMENT_ERR_PENDING_APPROVAL',
          params: { groupUuids: ['g1'] },
        }),
      });
      expect(prisma.approvalRequest.findMany).toHaveBeenCalledWith({
        where: {
          entityType: 'DISBURSEMENT',
          entityUuid: { in: ['res-1', 'res-2'] },
          status: { not: 'REJECTED' },
        },
        select: { entityUuid: true },
      });
      expect(approvals.createRequest).not.toHaveBeenCalled();
    });

    it('maps a racing duplicate request to DISBURSEMENT_ERR_PENDING_APPROVAL', async () => {
      prisma.$transaction.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: '5.10.2',
        })
      );

      await expect(
        service.disburse({ dName: 'Phase 1', groups: ['g1'], user: requester })
      ).rejects.toMatchObject(errorCode('DISBURSEMENT_ERR_PENDING_APPROVAL'));
      expect(approvals.notifyCreated).not.toHaveBeenCalled();
    });
  });

  describe('onApprovalCompleted', () => {
    const completed = {
      approvalUuid: 'req-1',
      entityType: 'DISBURSEMENT' as const,
      entityUuid: 'res-1',
    };

    it('dispatches only the approved group, once', async () => {
      approvals.claimExecution
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);

      await service.onApprovalCompleted(completed);
      await service.onApprovalCompleted(completed);

      expect(approvals.claimExecution).toHaveBeenCalledWith(
        'DISBURSEMENT',
        'res-1'
      );
      expect(queue.disburse).toHaveBeenCalledTimes(1);
      expect(queue.disburse).toHaveBeenCalledWith({
        dName: 'Phase 1',
        groups: ['g1'],
      });
      expect(prisma.approvalRequest.update).toHaveBeenCalledWith({
        where: { uuid: 'req-1' },
        data: { payload: Prisma.DbNull },
      });
    });

    it('ignores payout approvals', async () => {
      await service.onApprovalCompleted({ ...completed, entityType: 'PAYOUT' });

      expect(approvals.claimExecution).not.toHaveBeenCalled();
      expect(queue.disburse).not.toHaveBeenCalled();
    });

    it('skips a reservation that is already disbursed', async () => {
      prisma.beneficiaryGroupTokens.findUnique.mockResolvedValue({
        uuid: 'res-1',
        groupId: 'g1',
        isDisbursed: true,
      });

      await service.onApprovalCompleted(completed);

      expect(approvals.claimExecution).not.toHaveBeenCalled();
      expect(queue.disburse).not.toHaveBeenCalled();
    });

    it('releases the claim when the dispatch throws', async () => {
      const failure = new Error('queue down');
      queue.disburse.mockRejectedValue(failure);

      await expect(service.onApprovalCompleted(completed)).resolves.toBeUndefined();

      expect(approvals.releaseExecution).toHaveBeenCalledWith(
        'DISBURSEMENT',
        'res-1',
        failure
      );
    });

    it('keeps the claim when only clearing the payload fails', async () => {
      prisma.approvalRequest.update.mockRejectedValue(new Error('db blip'));

      await expect(service.onApprovalCompleted(completed)).resolves.toBeUndefined();

      expect(queue.disburse).toHaveBeenCalledTimes(1);
      expect(approvals.releaseExecution).not.toHaveBeenCalled();
    });
  });
});
