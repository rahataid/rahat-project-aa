import { Prisma } from '@prisma/client';
import { PrismaService } from '@rumsan/prisma';
import { SettingsService } from '@rumsan/settings';
import { ApprovalsService } from '../approvals/approvals.service';
import { ChainQueueService } from './chain-queue.service';
import { ChainService } from './chain.service';

const approvalOn = {
  value: {
    enabledFor: { DISBURSEMENT: true },
    layers: [{ label: 'Program review', role: 'Program Reviewer', notifyEmails: [] }],
  },
};
const approvalOff = {
  value: {
    enabledFor: { DISBURSEMENT: false },
    layers: [{ label: 'Program review', role: 'Program Reviewer', notifyEmails: [] }],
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
    claimRerun: jest.Mock;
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
      },
      approvalRequest: {
        findMany: jest.fn().mockResolvedValue([]),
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
      claimRerun: jest.fn().mockResolvedValue(true),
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
        requestApproval: true,
      });

      expect(queue.disburse).not.toHaveBeenCalled();
      expect(prisma.beneficiaryGroupTokens.findMany).toHaveBeenCalledWith({
        where: { groupId: { in: ['g1', 'g2'] }, isDisbursed: false },
        orderBy: { createdAt: 'desc' },
        select: { uuid: true, groupId: true, status: true },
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

      await service.disburse({
        dName: 'Phase 1',
        groups: ['g1'],
        user: requester,
        requestApproval: true,
      });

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
        select: { uuid: true, groupId: true, status: true },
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
        {
          uuid: 'req-1',
          entityUuid: 'res-1',
          status: 'PENDING',
          approvedLevels: 0,
          executedAt: null,
        },
      ]);

      await expect(
        service.disburse({
          dName: 'Phase 1',
          groups: ['g1', 'g2'],
          user: requester,
          requestApproval: true,
        })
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
        select: {
          uuid: true,
          entityUuid: true,
          status: true,
          approvedLevels: true,
          executedAt: true,
        },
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
        service.disburse({
          dName: 'Phase 1',
          groups: ['g1'],
          user: requester,
          requestApproval: true,
        })
      ).rejects.toMatchObject(errorCode('DISBURSEMENT_ERR_PENDING_APPROVAL'));
      expect(approvals.notifyCreated).not.toHaveBeenCalled();
    });
  });

  describe('disburse again after approval', () => {
    const ranAt = new Date('2026-12-10T08:00:00.000Z');
    const approvedRequest = (overrides: Record<string, unknown> = {}) => ({
      uuid: 'req-1',
      entityUuid: 'res-1',
      status: 'APPROVED',
      approvedLevels: 1,
      executedAt: ranAt,
      ...overrides,
    });
    const retry = (groups = ['g1']) =>
      service.disburse({ dName: 'Phase 1 retry', groups, user: requester });

    beforeEach(() => {
      prisma.beneficiaryGroupTokens.findMany.mockResolvedValue([
        { uuid: 'res-1', groupId: 'g1', status: 'FAILED' },
      ]);
      prisma.approvalRequest.findMany.mockResolvedValue([approvedRequest()]);
    });

    it('starts a failed group again on its approval, without a new request', async () => {
      const result = await retry();

      expect(approvals.claimRerun).toHaveBeenCalledWith(
        expect.objectContaining({ uuid: 'req-1', executedAt: ranAt })
      );
      expect(queue.disburse).toHaveBeenCalledWith({
        dName: 'Phase 1 retry',
        groups: ['g1'],
      });
      expect(approvals.createRequest).not.toHaveBeenCalled();
      expect(result).toEqual({ pending: false, approvals: [], started: ['g1'] });
    });

    it('starts an approved group whose first start was released', async () => {
      prisma.approvalRequest.findMany.mockResolvedValue([
        approvedRequest({ executedAt: null }),
      ]);
      prisma.beneficiaryGroupTokens.findMany.mockResolvedValue([
        { uuid: 'res-1', groupId: 'g1', status: 'NOT_DISBURSED' },
      ]);

      await retry();

      expect(approvals.claimRerun).toHaveBeenCalledWith(
        expect.objectContaining({ uuid: 'req-1', executedAt: null })
      );
      expect(queue.disburse).toHaveBeenCalledTimes(1);
    });

    it('still waits when layers were added before an approved group started', async () => {
      settings.getPublic.mockResolvedValue({
        value: {
          enabledFor: { DISBURSEMENT: true },
          layers: [
            { label: 'Program review', role: 'Program Reviewer', notifyEmails: [] },
            { label: 'Finance review', role: 'Finance Reviewer', notifyEmails: [] },
          ],
        },
      });
      prisma.approvalRequest.findMany.mockResolvedValue([
        approvedRequest({ executedAt: null }),
      ]);

      await expect(retry()).rejects.toMatchObject(
        errorCode('DISBURSEMENT_ERR_PENDING_APPROVAL')
      );
      expect(queue.disburse).not.toHaveBeenCalled();
    });

    it('refuses an approved group whose disbursement is still running', async () => {
      prisma.beneficiaryGroupTokens.findMany.mockResolvedValue([
        { uuid: 'res-1', groupId: 'g1', status: 'STARTED' },
      ]);

      await expect(retry()).rejects.toMatchObject({
        error: expect.objectContaining({
          code: 'DISBURSEMENT_ERR_ALREADY_STARTED',
          params: { groupUuids: ['g1'] },
        }),
      });
      expect(approvals.claimRerun).not.toHaveBeenCalled();
      expect(queue.disburse).not.toHaveBeenCalled();
    });

    it('refuses when another start claimed the group first', async () => {
      approvals.claimRerun.mockResolvedValue(false);

      await expect(retry()).rejects.toMatchObject(
        errorCode('DISBURSEMENT_ERR_ALREADY_STARTED')
      );
      expect(queue.disburse).not.toHaveBeenCalled();
    });

    it('releases the run when starting it throws', async () => {
      const failure = new Error('chain unavailable');
      queue.disburse.mockRejectedValue(failure);

      await expect(retry()).rejects.toBe(failure);
      expect(approvals.releaseExecution).toHaveBeenCalledWith(
        'DISBURSEMENT',
        'res-1',
        failure
      );
    });
  });

  describe('send for approval and disburse modes', () => {
    const approved = {
      uuid: 'req-1',
      entityUuid: 'res-1',
      status: 'APPROVED',
      approvedLevels: 1,
      executedAt: null,
    };
    const waiting = {
      uuid: 'req-2',
      entityUuid: 'res-2',
      status: 'PENDING',
      approvedLevels: 0,
      executedAt: null,
    };

    beforeEach(() => {
      prisma.beneficiaryGroupTokens.findMany.mockResolvedValue([
        { uuid: 'res-1', groupId: 'g1', status: 'FAILED' },
        { uuid: 'res-2', groupId: 'g2', status: 'NOT_DISBURSED' },
      ]);
    });

    it('sends a rejected group for approval again', async () => {
      prisma.beneficiaryGroupTokens.findMany.mockResolvedValue([
        { uuid: 'res-1', groupId: 'g1', status: 'NOT_DISBURSED' },
      ]);

      await service.disburse({
        dName: 'Phase 1',
        groups: ['g1'],
        user: requester,
        requestApproval: true,
      });

      expect(approvals.createRequest).toHaveBeenCalledTimes(1);
      expect(approvals.createRequest).toHaveBeenCalledWith(
        expect.objectContaining({ entityUuid: 'res-1' }),
        prisma
      );
    });

    it('refuses to send an approved group for approval again', async () => {
      prisma.approvalRequest.findMany.mockResolvedValue([approved]);

      await expect(
        service.disburse({
          dName: 'Phase 1',
          groups: ['g1', 'g2'],
          user: requester,
          requestApproval: true,
        })
      ).rejects.toMatchObject({
        error: expect.objectContaining({
          code: 'DISBURSEMENT_ERR_ALREADY_APPROVED',
          params: { groupUuids: ['g1'] },
        }),
      });
      expect(approvals.createRequest).not.toHaveBeenCalled();
    });

    it('never disburses a send-for-approval call that has no user', async () => {
      await expect(
        service.disburse({
          dName: 'Phase 1',
          groups: ['g1'],
          requestApproval: true,
        })
      ).rejects.toMatchObject(errorCode('APPROVAL_ERR_NOT_AUTHORIZED'));
      expect(queue.disburse).not.toHaveBeenCalled();
      expect(approvals.createRequest).not.toHaveBeenCalled();
    });

    it('refuses to send for approval when disbursement approval is off', async () => {
      settings.getPublic.mockResolvedValue(approvalOff);

      await expect(
        service.disburse({
          dName: 'Phase 1',
          groups: ['g1'],
          user: requester,
          requestApproval: true,
        })
      ).rejects.toMatchObject(errorCode('DISBURSEMENT_ERR_APPROVAL_OFF'));
      expect(queue.disburse).not.toHaveBeenCalled();
      expect(approvals.createRequest).not.toHaveBeenCalled();
    });

    it('refuses to disburse a named group that has not been sent for approval', async () => {
      await expect(
        service.disburse({
          dName: 'Phase 1',
          groups: ['g1', 'g2'],
          user: requester,
        })
      ).rejects.toMatchObject({
        error: expect.objectContaining({
          code: 'DISBURSEMENT_ERR_APPROVAL_REQUIRED',
          params: { groupUuids: ['g1', 'g2'] },
        }),
      });
      expect(approvals.createRequest).not.toHaveBeenCalled();
      expect(queue.disburse).not.toHaveBeenCalled();
    });

    it('refuses to disburse a named group still waiting for approval', async () => {
      prisma.approvalRequest.findMany.mockResolvedValue([approved, waiting]);

      await expect(
        service.disburse({
          dName: 'Phase 1',
          groups: ['g1', 'g2'],
          user: requester,
        })
      ).rejects.toMatchObject({
        error: expect.objectContaining({
          code: 'DISBURSEMENT_ERR_PENDING_APPROVAL',
          params: { groupUuids: ['g2'] },
        }),
      });
      expect(queue.disburse).not.toHaveBeenCalled();
    });

    it('Disburse all starts only approved groups', async () => {
      prisma.approvalRequest.findMany.mockResolvedValue([approved]);

      const result = await service.disburse({ dName: 'Phase 1', user: requester });

      expect(queue.disburse).toHaveBeenCalledWith({
        dName: 'Phase 1',
        groups: ['g1'],
      });
      expect(approvals.createRequest).not.toHaveBeenCalled();
      expect(result).toEqual({ pending: false, approvals: [], started: ['g1'] });
    });

    it('Disburse all skips groups still waiting for approval', async () => {
      prisma.approvalRequest.findMany.mockResolvedValue([approved, waiting]);

      const result = await service.disburse({ dName: 'Phase 1', user: requester });

      expect(queue.disburse).toHaveBeenCalledWith({
        dName: 'Phase 1',
        groups: ['g1'],
      });
      expect(result).toEqual({ pending: false, approvals: [], started: ['g1'] });
    });

    it('Disburse all with nothing approved says so', async () => {
      const result = await service.disburse({ dName: 'Phase 1', user: requester });

      expect(result).toEqual({
        pending: false,
        approvals: [],
        started: [],
        message: 'No approved groups to disburse',
      });
      expect(queue.disburse).not.toHaveBeenCalled();
      expect(approvals.createRequest).not.toHaveBeenCalled();
    });
  });
});
