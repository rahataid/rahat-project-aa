import {
  EventEmitter2,
  EventEmitterReadinessWatcher,
} from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@rumsan/prisma';
import { SettingsService } from '@rumsan/settings';
import { EVENTS } from '../constants';
import { ApprovalAbilityService } from './approval-ability.service';
import { ApprovalNotifier } from './approval-notifier.service';
import { ApprovalsService } from './approvals.service';

const LAYERS = [
  { label: 'Program review', role: 'Program Reviewer', notifyEmails: ['po@example.org'] },
  { label: 'Finance review', role: 'Finance Reviewer', notifyEmails: ['finance@example.org'] },
  { label: 'Director sign-off', role: 'Director', notifyEmails: [] },
];

const settingsWith = (
  layerCount: number,
  enabledFor: Record<string, boolean> = { DISBURSEMENT: true, PAYOUT: true }
) => ({ value: { enabledFor, layers: LAYERS.slice(0, layerCount) } });

const pendingRequest = (overrides: Record<string, unknown> = {}) => ({
  id: 11,
  uuid: 'req-1',
  entityType: 'DISBURSEMENT',
  entityUuid: 'res-1',
  payload: { dName: 'Phase 1' },
  status: 'PENDING',
  approvedLevels: 0,
  executedAt: null,
  rejectedAt: null,
  requestedById: 1,
  requestedByName: 'Asha',
  requestedByEmail: 'asha@example.org',
  decisions: [],
  ...overrides,
});

const approver = { id: 2, name: 'Bina', email: 'bina@example.org' };

const errorCode = (code: string) => ({
  error: expect.objectContaining({ code }),
});

describe('ApprovalsService', () => {
  let prisma: any;
  let settings: { getPublic: jest.Mock };
  let ability: {
    assertCanSign: jest.Mock;
    can: jest.Mock;
    isLayerApprover: jest.Mock;
  };
  let notifier: { notifyLayer: jest.Mock; notifyRequester: jest.Mock };
  let events: { emit: jest.Mock };
  let readiness: { waitUntilReady: jest.Mock };
  let service: ApprovalsService;

  beforeEach(() => {
    prisma = {
      approvalRequest: {
        create: jest.fn(),
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        findMany: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        count: jest.fn(),
      },
      approvalDecision: { create: jest.fn().mockResolvedValue({}) },
      beneficiaryGroupTokens: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ uuid: 'res-1', isDisbursed: false }),
        findMany: jest.fn(),
      },
      payouts: {
        findUnique: jest.fn().mockResolvedValue({ uuid: 'pay-1', extras: {} }),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    prisma.$transaction = jest.fn(async (fn: any) => fn(prisma));
    settings = { getPublic: jest.fn().mockResolvedValue(settingsWith(2)) };
    ability = {
      assertCanSign: jest.fn().mockResolvedValue(undefined),
      can: jest.fn().mockResolvedValue(true),
      isLayerApprover: jest.fn().mockResolvedValue(true),
    };
    notifier = {
      notifyLayer: jest.fn().mockResolvedValue(undefined),
      notifyRequester: jest.fn().mockResolvedValue(undefined),
    };
    events = { emit: jest.fn() };
    readiness = { waitUntilReady: jest.fn().mockResolvedValue(undefined) };
    service = new ApprovalsService(
      prisma as PrismaService,
      settings as unknown as SettingsService,
      ability as unknown as ApprovalAbilityService,
      notifier as unknown as ApprovalNotifier,
      events as unknown as EventEmitter2,
      readiness as unknown as EventEmitterReadinessWatcher
    );
  });

  describe('createRequest', () => {
    it('returns null when the type is off', async () => {
      settings.getPublic.mockResolvedValue(
        settingsWith(2, { PAYOUT: true, DISBURSEMENT: false })
      );

      const result = await service.createRequest({
        entityType: 'DISBURSEMENT',
        entityUuid: 'res-1',
        requestedBy: approver,
      });

      expect(result).toBeNull();
      expect(prisma.approvalRequest.create).not.toHaveBeenCalled();
    });

    it('creates a pending request and sends no email', async () => {
      prisma.approvalRequest.create.mockResolvedValue(pendingRequest());

      const result = await service.createRequest({
        entityType: 'DISBURSEMENT',
        entityUuid: 'res-1',
        requestedBy: { id: 1, name: 'Asha', email: 'asha@example.org' },
        payload: { dName: 'Phase 1' },
      });

      expect(result.uuid).toBe('req-1');
      expect(prisma.approvalRequest.create).toHaveBeenCalledWith({
        data: {
          entityType: 'DISBURSEMENT',
          entityUuid: 'res-1',
          payload: { dName: 'Phase 1' },
          requestedById: 1,
          requestedByName: 'Asha',
          requestedByEmail: 'asha@example.org',
        },
      });
      expect(notifier.notifyLayer).not.toHaveBeenCalled();
    });

    it('writes through the transaction client it is given', async () => {
      const tx = {
        approvalRequest: { create: jest.fn().mockResolvedValue(pendingRequest()) },
      };

      await service.createRequest(
        { entityType: 'DISBURSEMENT', entityUuid: 'res-1' },
        tx as unknown as Prisma.TransactionClient
      );

      expect(tx.approvalRequest.create).toHaveBeenCalled();
      expect(prisma.approvalRequest.create).not.toHaveBeenCalled();
    });
  });

  it('notifyCreated emails layer 1', async () => {
    const request = pendingRequest();

    await service.notifyCreated(request as any);

    expect(notifier.notifyLayer).toHaveBeenCalledWith(request, 1, LAYERS[0]);
  });

  describe('approve', () => {
    const approve = (overrides: Record<string, unknown> = {}) =>
      service.approve({
        uuid: 'req-1',
        user: approver,
        appId: 'project-1',
        ...overrides,
      } as any);

    it('rejects an unknown request', async () => {
      prisma.approvalRequest.findUnique.mockResolvedValue(null);

      await expect(approve()).rejects.toMatchObject(
        errorCode('APPROVAL_ERR_NOT_FOUND')
      );
    });

    it('rejects a request that is no longer pending', async () => {
      prisma.approvalRequest.findUnique.mockResolvedValue(
        pendingRequest({ status: 'APPROVED' })
      );

      await expect(approve()).rejects.toMatchObject(
        errorCode('APPROVAL_ERR_NOT_PENDING')
      );
    });

    it('rejects the requester', async () => {
      prisma.approvalRequest.findUnique.mockResolvedValue(pendingRequest());

      await expect(approve({ user: { id: 1 } })).rejects.toMatchObject(
        errorCode('APPROVAL_ERR_CREATOR_CANNOT_SIGN')
      );
    });

    it('rejects someone who already decided', async () => {
      prisma.approvalRequest.findUnique.mockResolvedValue(
        pendingRequest({
          approvedLevels: 1,
          decisions: [{ level: 1, decidedById: 2 }],
        })
      );

      await expect(approve()).rejects.toMatchObject(
        errorCode('APPROVAL_ERR_ALREADY_SIGNED')
      );
    });

    it('checks the permission for layer approvedLevels + 1', async () => {
      prisma.approvalRequest.findUnique
        .mockResolvedValueOnce(
          pendingRequest({
            approvedLevels: 1,
            decisions: [{ level: 1, decidedById: 9 }],
          })
        )
        .mockResolvedValueOnce(pendingRequest({ approvedLevels: 2 }));

      await approve();

      expect(ability.assertCanSign).toHaveBeenCalledWith({
        userId: 2,
        appId: 'project-1',
        level: 2,
        entityType: 'DISBURSEMENT',
        layer: LAYERS[1],
      });
    });

    it('stops when the permission check fails', async () => {
      prisma.approvalRequest.findUnique.mockResolvedValue(pendingRequest());
      ability.assertCanSign.mockRejectedValue(
        Object.assign(new Error('no'), {
          error: { code: 'APPROVAL_ERR_NOT_AUTHORIZED' },
        })
      );

      await expect(approve()).rejects.toMatchObject(
        errorCode('APPROVAL_ERR_NOT_AUTHORIZED')
      );
      expect(prisma.approvalRequest.updateMany).not.toHaveBeenCalled();
    });

    it('moves a middle layer on to the next layer and notifies it', async () => {
      settings.getPublic.mockResolvedValue(settingsWith(3));
      const after = pendingRequest({ approvedLevels: 1 });
      prisma.approvalRequest.findUnique
        .mockResolvedValueOnce(pendingRequest())
        .mockResolvedValueOnce(after);

      const result = await approve({ note: 'Looks right' });

      expect(prisma.approvalRequest.updateMany).toHaveBeenCalledWith({
        where: {
          uuid: 'req-1',
          status: 'PENDING',
          approvedLevels: 0,
          executedAt: null,
        },
        data: { approvedLevels: 1 },
      });
      expect(prisma.approvalDecision.create).toHaveBeenCalledWith({
        data: {
          approvalRequestId: 11,
          level: 1,
          label: 'Program review',
          permission: 'approve',
          verdict: 'APPROVED',
          note: 'Looks right',
          decidedById: 2,
          decidedByName: 'Bina',
          decidedByEmail: 'bina@example.org',
        },
      });
      expect(notifier.notifyLayer).toHaveBeenCalledWith(after, 2, LAYERS[1]);
      expect(events.emit).not.toHaveBeenCalled();
      expect(result).toBe(after);
    });

    it('marks the last layer APPROVED and emits completed', async () => {
      const after = pendingRequest({ approvedLevels: 2, status: 'APPROVED' });
      prisma.approvalRequest.findUnique
        .mockResolvedValueOnce(
          pendingRequest({
            approvedLevels: 1,
            decisions: [{ level: 1, decidedById: 9 }],
          })
        )
        .mockResolvedValueOnce(after);

      await approve();

      expect(prisma.approvalRequest.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { approvedLevels: 2, status: 'APPROVED' },
        })
      );
      expect(events.emit).toHaveBeenCalledWith(EVENTS.APPROVAL.COMPLETED, {
        approvalUuid: 'req-1',
        entityType: 'DISBURSEMENT',
        entityUuid: 'res-1',
      });
      expect(notifier.notifyRequester).toHaveBeenCalledWith(after, 'APPROVED');
      expect(notifier.notifyLayer).not.toHaveBeenCalled();
    });

    it('loses the claim when another approver took the layer first', async () => {
      prisma.approvalRequest.findUnique.mockResolvedValue(pendingRequest());
      prisma.approvalRequest.updateMany.mockResolvedValue({ count: 0 });

      await expect(approve()).rejects.toMatchObject(
        errorCode('APPROVAL_ERR_LAYER_TAKEN')
      );
      expect(prisma.approvalDecision.create).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('maps a racing second signature by the same user to ALREADY_SIGNED', async () => {
      prisma.approvalRequest.findUnique.mockResolvedValue(pendingRequest());
      prisma.approvalDecision.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: '5.10.2',
          meta: { target: ['approvalRequestId', 'decidedById'] },
        })
      );

      await expect(approve()).rejects.toMatchObject(
        errorCode('APPROVAL_ERR_ALREADY_SIGNED')
      );
    });

    it('closes a request whose reservation was already disbursed', async () => {
      prisma.approvalRequest.findUnique.mockResolvedValue(pendingRequest());
      prisma.beneficiaryGroupTokens.findUnique.mockResolvedValue({
        uuid: 'res-1',
        isDisbursed: true,
      });

      await expect(approve()).rejects.toMatchObject(
        errorCode('APPROVAL_ERR_NOT_PENDING')
      );
      expect(prisma.approvalRequest.updateMany).toHaveBeenCalledWith({
        where: { id: 11, status: 'PENDING' },
        data: { status: 'REJECTED', rejectedAt: expect.any(Date) },
      });
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('closes a request whose payout was cancelled', async () => {
      prisma.approvalRequest.findUnique.mockResolvedValue(
        pendingRequest({ entityType: 'PAYOUT', entityUuid: 'pay-1' })
      );
      prisma.payouts.findUnique.mockResolvedValue({
        uuid: 'pay-1',
        extras: { cancelledBy: 'admin@example.org' },
      });

      await expect(approve()).rejects.toMatchObject(
        errorCode('APPROVAL_ERR_NOT_PENDING')
      );
      expect(prisma.approvalRequest.updateMany).toHaveBeenCalledWith({
        where: { id: 11, status: 'PENDING' },
        data: { status: 'REJECTED', rejectedAt: expect.any(Date) },
      });
    });

    it('refuses when settings now need no further layer', async () => {
      settings.getPublic.mockResolvedValue(settingsWith(1));
      prisma.approvalRequest.findUnique.mockResolvedValue(
        pendingRequest({
          approvedLevels: 1,
          decisions: [{ level: 1, decidedById: 9 }],
        })
      );

      await expect(approve()).rejects.toMatchObject(
        errorCode('APPROVAL_ERR_NOT_PENDING')
      );
      expect(ability.assertCanSign).not.toHaveBeenCalled();
    });
  });

  describe('reject', () => {
    const reject = (overrides: Record<string, unknown> = {}) =>
      service.reject({
        uuid: 'req-1',
        reason: 'Wrong group',
        user: approver,
        appId: 'project-1',
        ...overrides,
      } as any);

    it('requires a reason', async () => {
      prisma.approvalRequest.findUnique.mockResolvedValue(pendingRequest());

      await expect(reject({ reason: '  ' })).rejects.toMatchObject(
        errorCode('APPROVAL_ERR_REASON_REQUIRED')
      );
    });

    it('marks the request REJECTED, records the reason and emits rejected', async () => {
      const after = pendingRequest({ status: 'REJECTED', payload: null });
      prisma.approvalRequest.findUnique
        .mockResolvedValueOnce(pendingRequest())
        .mockResolvedValueOnce(after);

      await reject();

      expect(ability.assertCanSign).toHaveBeenCalledWith(
        expect.objectContaining({ level: 1 })
      );
      expect(prisma.approvalRequest.updateMany).toHaveBeenCalledWith({
        where: {
          uuid: 'req-1',
          status: 'PENDING',
          approvedLevels: 0,
          executedAt: null,
        },
        data: {
          status: 'REJECTED',
          rejectedAt: expect.any(Date),
          payload: Prisma.DbNull,
        },
      });
      expect(prisma.approvalDecision.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          level: 1,
          verdict: 'REJECTED',
          note: 'Wrong group',
          decidedById: 2,
        }),
      });
      expect(events.emit).toHaveBeenCalledWith(EVENTS.APPROVAL.REJECTED, {
        approvalUuid: 'req-1',
        entityType: 'DISBURSEMENT',
        entityUuid: 'res-1',
        reason: 'Wrong group',
        decidedByEmail: 'bina@example.org',
      });
      expect(notifier.notifyRequester).toHaveBeenCalledWith(
        after,
        'REJECTED',
        'Wrong group'
      );
    });
  });

  it('approve refuses a call without a user or project id', async () => {
    prisma.approvalRequest.findUnique.mockResolvedValue(pendingRequest());

    await expect(
      service.approve({ uuid: 'req-1', appId: 'project-1' } as any)
    ).rejects.toMatchObject(errorCode('APPROVAL_ERR_NOT_AUTHORIZED'));
    await expect(
      service.approve({ uuid: 'req-1', user: approver } as any)
    ).rejects.toMatchObject(errorCode('APPROVAL_ERR_NOT_AUTHORIZED'));
    expect(prisma.approvalRequest.findUnique).not.toHaveBeenCalled();
  });

  describe('claimExecution', () => {
    it('claims an approved item once', async () => {
      prisma.approvalRequest.updateMany
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 });
      prisma.approvalRequest.count.mockResolvedValue(1);

      await expect(
        service.claimExecution('DISBURSEMENT', 'res-1')
      ).resolves.toBe(true);
      await expect(
        service.claimExecution('DISBURSEMENT', 'res-1')
      ).resolves.toBe(false);
    });

    it('only claims when the approvals cover the current layer count', async () => {
      settings.getPublic.mockResolvedValue(settingsWith(3));

      await service.claimExecution('DISBURSEMENT', 'res-1');

      expect(prisma.approvalRequest.updateMany).toHaveBeenCalledWith({
        where: {
          entityType: 'DISBURSEMENT',
          entityUuid: 'res-1',
          status: 'APPROVED',
          executedAt: null,
          approvedLevels: { gte: 3 },
        },
        data: { executedAt: expect.any(Date) },
      });
    });

    it('lets an item with no approval request through', async () => {
      prisma.approvalRequest.updateMany.mockResolvedValue({ count: 0 });
      prisma.approvalRequest.count.mockResolvedValue(0);

      await expect(service.claimExecution('PAYOUT', 'pay-1')).resolves.toBe(
        true
      );
      expect(prisma.approvalRequest.count).toHaveBeenCalledWith({
        where: {
          entityType: 'PAYOUT',
          entityUuid: 'pay-1',
          status: { not: 'REJECTED' },
        },
      });
    });
  });

  it('releaseExecution clears executedAt so the item can be retried', async () => {
    await service.releaseExecution(
      'DISBURSEMENT',
      'res-1',
      new Error('queue down')
    );

    expect(prisma.approvalRequest.updateMany).toHaveBeenCalledWith({
      where: {
        entityType: 'DISBURSEMENT',
        entityUuid: 'res-1',
        status: 'APPROVED',
        executedAt: { not: null },
      },
      data: { executedAt: null },
    });
  });

  describe('claimRerun', () => {
    const ranAt = new Date('2026-12-10T08:00:00.000Z');

    it('claims an approved run that nobody has touched since it was read', async () => {
      prisma.approvalRequest.updateMany.mockResolvedValue({ count: 1 });

      await expect(
        service.claimRerun({ uuid: 'req-1', executedAt: ranAt })
      ).resolves.toBe(true);
      expect(prisma.approvalRequest.updateMany).toHaveBeenCalledWith({
        where: { uuid: 'req-1', status: 'APPROVED', executedAt: ranAt },
        data: { executedAt: expect.any(Date) },
      });
    });

    it('loses the claim when another start got there first', async () => {
      prisma.approvalRequest.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        service.claimRerun({ uuid: 'req-1', executedAt: null })
      ).resolves.toBe(false);
    });
  });

  describe('list', () => {
    const list = (overrides: Record<string, unknown> = {}) =>
      service.list({ user: approver, appId: 'project-1', ...overrides } as any);

    beforeEach(() => {
      prisma.approvalRequest.count.mockResolvedValue(2);
      prisma.approvalRequest.findMany.mockResolvedValue([
        pendingRequest(),
        pendingRequest({
          id: 12,
          uuid: 'req-2',
          entityType: 'PAYOUT',
          entityUuid: 'pay-1',
        }),
      ]);
      prisma.beneficiaryGroupTokens.findMany.mockResolvedValue([
        {
          uuid: 'res-1',
          title: 'Phase 1 tokens',
          numberOfTokens: 500,
          groupId: 'group-1',
          beneficiaryGroup: { name: 'Ward 4' },
        },
      ]);
      prisma.payouts.findMany.mockResolvedValue([
        {
          uuid: 'pay-1',
          type: 'FSP',
          mode: 'ONLINE',
          beneficiaryGroupToken: {
            numberOfTokens: 300,
            groupId: 'group-2',
            beneficiaryGroup: { name: 'Ward 7' },
          },
        },
      ]);
    });

    it('maps waitingLevel to pending requests at that layer', async () => {
      await list({ waitingLevel: 2 });

      expect(prisma.approvalRequest.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            entityType: { in: ['PAYOUT', 'DISBURSEMENT'] },
            status: 'PENDING',
            approvedLevels: 1,
          },
        })
      );
    });

    it('narrows the list to the given items', async () => {
      await list({
        entityType: 'DISBURSEMENT',
        entityUuids: ['res-1', 'res-2'],
      });

      expect(prisma.approvalRequest.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            entityType: { in: ['DISBURSEMENT'] },
            entityUuid: { in: ['res-1', 'res-2'] },
          },
        })
      );
    });

    it('attaches an entity summary with one lookup per type', async () => {
      const result = await list();

      expect(prisma.beneficiaryGroupTokens.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.payouts.findMany).toHaveBeenCalledTimes(1);
      expect(result.data[0].entitySummary).toEqual({
        groupUuid: 'group-1',
        groupName: 'Ward 4',
        numberOfTokens: 500,
        title: 'Phase 1 tokens',
      });
      expect(result.data[1].entitySummary).toEqual({
        groupUuid: 'group-2',
        groupName: 'Ward 7',
        numberOfTokens: 300,
        type: 'FSP',
        mode: 'ONLINE',
      });
      expect(result.meta.total).toBe(2);
    });

    it('only shows item types the caller can read', async () => {
      ability.can.mockImplementation(async ({ subject }) => subject === 'Payout');

      await list();

      expect(ability.can).toHaveBeenCalledWith({
        userId: 2,
        appId: 'project-1',
        action: 'read',
        subject: 'Fund Management',
      });
      expect(prisma.approvalRequest.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { entityType: { in: ['PAYOUT'] } },
        })
      );
    });

    it('refuses a type the caller cannot read', async () => {
      ability.can.mockImplementation(async ({ subject }) => subject === 'Payout');

      await expect(list({ entityType: 'DISBURSEMENT' })).rejects.toMatchObject(
        errorCode('APPROVAL_ERR_NOT_AUTHORIZED')
      );
    });
  });

  describe('get', () => {
    it('returns decisions, the current layers and the entity summary', async () => {
      prisma.approvalRequest.findUnique.mockResolvedValue(
        pendingRequest({ decisions: [{ level: 1, decidedById: 9 }] })
      );
      prisma.beneficiaryGroupTokens.findMany.mockResolvedValue([
        {
          uuid: 'res-1',
          title: 'Phase 1 tokens',
          numberOfTokens: 500,
          groupId: 'group-1',
          beneficiaryGroup: { name: 'Ward 4' },
        },
      ]);

      const result = await service.get({
        uuid: 'req-1',
        user: approver,
        appId: 'project-1',
      } as any);

      expect(prisma.approvalRequest.findUnique).toHaveBeenCalledWith({
        where: { uuid: 'req-1' },
        include: { decisions: { orderBy: { level: 'asc' } } },
      });
      expect(result.layers).toEqual([
        { level: 1, label: 'Program review' },
        { level: 2, label: 'Finance review' },
      ]);
      expect(result.layerCount).toBe(2);
      expect(result.decisions).toHaveLength(1);
      expect(result.entitySummary.groupName).toBe('Ward 4');
    });

    it('finds the live request for an entity', async () => {
      prisma.approvalRequest.findFirst.mockResolvedValue(pendingRequest());
      prisma.beneficiaryGroupTokens.findMany.mockResolvedValue([]);

      await service.get({
        entityType: 'DISBURSEMENT',
        entityUuid: 'res-1',
        user: approver,
        appId: 'project-1',
      } as any);

      expect(prisma.approvalRequest.findFirst).toHaveBeenCalledWith({
        where: {
          entityType: 'DISBURSEMENT',
          entityUuid: 'res-1',
          status: { not: 'REJECTED' },
        },
        include: { decisions: { orderBy: { level: 'asc' } } },
      });
    });

    describe('viewer', () => {
      const view = async (
        request: Record<string, unknown>,
        user: { id: number; name: string; email: string } = approver
      ) => {
        prisma.approvalRequest.findUnique.mockResolvedValue(request);
        prisma.beneficiaryGroupTokens.findMany.mockResolvedValue([]);
        const result = await service.get({
          uuid: 'req-1',
          user,
          appId: 'project-1',
        } as any);
        return result.viewer;
      };

      it("get returns canSign for the waiting layer's approver", async () => {
        await expect(view(pendingRequest())).resolves.toEqual({
          canSign: true,
          isLayerApprover: true,
        });
        expect(ability.isLayerApprover).toHaveBeenCalledWith({
          userId: 2,
          appId: 'project-1',
          entityType: 'DISBURSEMENT',
          layer: LAYERS[0],
        });
      });

      it('someone outside the layer gets neither', async () => {
        ability.isLayerApprover.mockResolvedValue(false);

        await expect(view(pendingRequest())).resolves.toEqual({
          canSign: false,
          isLayerApprover: false,
        });
      });

      it('requester with the layer role sees isLayerApprover but not canSign', async () => {
        const requester = { id: 1, name: 'Asha', email: 'asha@example.org' };

        await expect(view(pendingRequest(), requester)).resolves.toEqual({
          canSign: false,
          isLayerApprover: true,
        });
      });

      it('already signed sees isLayerApprover but not canSign', async () => {
        const request = pendingRequest({
          approvedLevels: 1,
          decisions: [{ level: 1, decidedById: 2 }],
        });

        await expect(view(request)).resolves.toEqual({
          canSign: false,
          isLayerApprover: true,
        });
        expect(ability.isLayerApprover).toHaveBeenCalledWith(
          expect.objectContaining({ layer: LAYERS[1] })
        );
      });

      it('no viewer rights once the request is not pending', async () => {
        const request = pendingRequest({ status: 'APPROVED', approvedLevels: 2 });

        await expect(view(request)).resolves.toEqual({
          canSign: false,
          isLayerApprover: false,
        });
        expect(ability.isLayerApprover).not.toHaveBeenCalled();
      });
    });

    it('requires read on the item subject', async () => {
      prisma.approvalRequest.findUnique.mockResolvedValue(pendingRequest());
      ability.can.mockResolvedValue(false);

      await expect(
        service.get({ uuid: 'req-1', user: approver, appId: 'project-1' } as any)
      ).rejects.toMatchObject(errorCode('APPROVAL_ERR_NOT_AUTHORIZED'));
    });
  });

  describe('reevaluateAll', () => {
    const disbursementRequest = (overrides: Record<string, unknown> = {}) =>
      pendingRequest(overrides);
    const payoutRequest = (overrides: Record<string, unknown> = {}) =>
      pendingRequest({
        id: 21,
        uuid: 'req-p',
        entityType: 'PAYOUT',
        entityUuid: 'pay-1',
        ...overrides,
      });

    it('only looks at requests that are not rejected and not started', async () => {
      prisma.approvalRequest.findMany.mockResolvedValue([]);

      await service.reevaluateAll({ reemitApproved: false });

      expect(prisma.approvalRequest.findMany).toHaveBeenCalledWith({
        where: { status: { not: 'REJECTED' }, executedAt: null },
      });
    });

    it('reopens an approved, not-started item when a layer is added and notifies the new layer', async () => {
      settings.getPublic.mockResolvedValue(settingsWith(3));
      const approved = disbursementRequest({
        status: 'APPROVED',
        approvedLevels: 2,
      });
      prisma.approvalRequest.findMany.mockResolvedValue([approved]);

      const result = await service.reevaluateAll({ reemitApproved: false });

      expect(prisma.approvalRequest.updateMany).toHaveBeenCalledWith({
        where: { id: 11, status: 'APPROVED', executedAt: null },
        data: { status: 'PENDING' },
      });
      expect(notifier.notifyLayer).toHaveBeenCalledWith(
        expect.objectContaining({ uuid: 'req-1', status: 'PENDING' }),
        3,
        LAYERS[2]
      );
      expect(result).toEqual({ approved: 0, reopened: 1, closed: 0 , backfilled: 0 });
    });

    it('approves and emits completed when a layer is removed', async () => {
      prisma.approvalRequest.findMany.mockResolvedValue([
        disbursementRequest({ approvedLevels: 2 }),
      ]);

      const result = await service.reevaluateAll({ reemitApproved: false });

      expect(prisma.approvalRequest.updateMany).toHaveBeenCalledWith({
        where: { id: 11, status: 'PENDING' },
        data: { status: 'APPROVED' },
      });
      expect(events.emit).toHaveBeenCalledWith(EVENTS.APPROVAL.COMPLETED, {
        approvalUuid: 'req-1',
        entityType: 'DISBURSEMENT',
        entityUuid: 'res-1',
      });
      expect(result).toEqual({ approved: 1, reopened: 0, closed: 0 , backfilled: 0 });
    });

    it('releases only the waiting items of a type that was switched off', async () => {
      settings.getPublic.mockResolvedValue(
        settingsWith(2, { PAYOUT: true, DISBURSEMENT: false })
      );
      prisma.approvalRequest.findMany.mockResolvedValue([
        disbursementRequest(),
        payoutRequest(),
      ]);

      await service.reevaluateAll({ reemitApproved: false });

      expect(events.emit).toHaveBeenCalledTimes(1);
      expect(events.emit).toHaveBeenCalledWith(
        EVENTS.APPROVAL.COMPLETED,
        expect.objectContaining({ entityType: 'DISBURSEMENT' })
      );
      expect(prisma.approvalRequest.updateMany).toHaveBeenCalledTimes(1);
    });

    it('does not count an item another process already moved', async () => {
      prisma.approvalRequest.findMany.mockResolvedValue([
        disbursementRequest({ approvedLevels: 2 }),
      ]);
      prisma.approvalRequest.updateMany.mockResolvedValue({ count: 0 });

      const result = await service.reevaluateAll({ reemitApproved: false });

      expect(events.emit).not.toHaveBeenCalled();
      expect(result.approved).toBe(0);
    });

    it('changes nothing when the settings are malformed', async () => {
      settings.getPublic.mockResolvedValue({ value: { layers: 'oops' } });
      prisma.approvalRequest.findMany.mockResolvedValue([
        disbursementRequest({ approvedLevels: 2 }),
      ]);

      const result = await service.reevaluateAll({ reemitApproved: false });

      expect(result).toEqual({ approved: 0, reopened: 0, closed: 0 , backfilled: 0 });
      expect(prisma.approvalRequest.updateMany).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('closes a request whose reservation was deleted', async () => {
      prisma.beneficiaryGroupTokens.findUnique.mockResolvedValue(null);
      prisma.approvalRequest.findMany.mockResolvedValue([disbursementRequest()]);

      const result = await service.reevaluateAll({ reemitApproved: false });

      expect(prisma.approvalRequest.updateMany).toHaveBeenCalledWith({
        where: { id: 11, status: 'PENDING' },
        data: { status: 'REJECTED', rejectedAt: expect.any(Date) },
      });
      expect(result).toEqual({ approved: 0, reopened: 0, closed: 1 , backfilled: 0 });
    });

    it('re-emits completed for approved, not-started items at boot only', async () => {
      prisma.approvalRequest.findMany.mockResolvedValue([
        disbursementRequest({ status: 'APPROVED', approvedLevels: 2 }),
      ]);

      await service.reevaluateAll({ reemitApproved: false });
      expect(events.emit).not.toHaveBeenCalled();

      await service.reevaluateAll({ reemitApproved: true });
      expect(events.emit).toHaveBeenCalledWith(
        EVENTS.APPROVAL.COMPLETED,
        expect.objectContaining({ approvalUuid: 'req-1' })
      );
    });

    it('re-checks without re-emitting when the settings change', async () => {
      const spy = jest
        .spyOn(service, 'reevaluateAll')
        .mockResolvedValue({ approved: 0, reopened: 0, closed: 0 , backfilled: 0 });

      await service.onSettingsChanged();

      expect(spy).toHaveBeenCalledWith({ reemitApproved: false });
    });

    it('re-checks with re-emitting once the event listeners are ready', async () => {
      let markReady: () => void = () => undefined;
      readiness.waitUntilReady.mockReturnValue(
        new Promise<void>((resolve) => (markReady = resolve))
      );
      const spy = jest
        .spyOn(service, 'reevaluateAll')
        .mockResolvedValue({ approved: 0, reopened: 0, closed: 0 , backfilled: 0 });

      expect(service.onApplicationBootstrap()).toBeUndefined();
      await new Promise((resolve) => setImmediate(resolve));
      expect(spy).not.toHaveBeenCalled();

      markReady();
      await new Promise((resolve) => setImmediate(resolve));
      expect(spy).toHaveBeenCalledWith({ reemitApproved: true });
    });
  });

  describe('payout back-fill', () => {
    const payoutRow = (uuid: string, overrides: Record<string, unknown> = {}) => ({
      uuid,
      type: 'VENDOR',
      status: 'NOT_STARTED',
      extras: null,
      payoutProcessorId: null,
      ...overrides,
    });

    it('back-fills payouts that have not run when payouts are switched on', async () => {
      prisma.approvalRequest.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ entityUuid: 'pay-covered' }]);
      prisma.payouts.findMany.mockResolvedValue([
        payoutRow('pay-vendor'),
        payoutRow('pay-fsp', {
          type: 'FSP',
          status: 'PENDING',
          payoutProcessorId: 'khalti',
        }),
        payoutRow('pay-manual', {
          type: 'FSP',
          payoutProcessorId: 'manual-bank-transfer',
        }),
        payoutRow('pay-cancelled', { extras: { cancelledBy: 'ops@x.org' } }),
        payoutRow('pay-triggered', {
          type: 'FSP',
          status: 'PENDING',
          payoutProcessorId: 'khalti',
          extras: { payoutTriggeredAt: '2026-12-01T00:00:00.000Z' },
        }),
        payoutRow('pay-started', { status: 'PENDING' }),
        payoutRow('pay-covered'),
      ]);
      prisma.approvalRequest.create.mockResolvedValue(pendingRequest());

      const result = await service.reevaluateAll({ reemitApproved: false });

      expect(prisma.payouts.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { beneficiaryRedeem: { none: {} } } })
      );
      expect(prisma.approvalRequest.create.mock.calls).toEqual([
        [{ data: { entityType: 'PAYOUT', entityUuid: 'pay-vendor' } }],
        [{ data: { entityType: 'PAYOUT', entityUuid: 'pay-fsp' } }],
      ]);
      expect(result.backfilled).toBe(2);
    });

    it('does not back-fill while payouts are off', async () => {
      settings.getPublic.mockResolvedValue(
        settingsWith(2, { DISBURSEMENT: true, PAYOUT: false })
      );
      prisma.approvalRequest.findMany.mockResolvedValue([]);

      await service.reevaluateAll({ reemitApproved: false });

      expect(prisma.payouts.findMany).not.toHaveBeenCalled();
    });

    it('keeps back-filling the rest when one payout fails', async () => {
      prisma.approvalRequest.findMany.mockResolvedValue([]);
      prisma.payouts.findMany.mockResolvedValue([
        payoutRow('pay-a'),
        payoutRow('pay-b'),
      ]);
      prisma.approvalRequest.create
        .mockRejectedValueOnce(
          new Prisma.PrismaClientKnownRequestError('dup', {
            code: 'P2002',
            clientVersion: 'x',
          })
        )
        .mockResolvedValueOnce(pendingRequest());

      const result = await service.reevaluateAll({ reemitApproved: false });

      expect(result.backfilled).toBe(1);
    });
  });

  describe('payout run checks', () => {
    const payoutRequest = (overrides: Record<string, unknown> = {}) =>
      pendingRequest({
        entityType: 'PAYOUT',
        entityUuid: 'pay-1',
        ...overrides,
      });

    it('lets a payout with no approval request run', async () => {
      prisma.approvalRequest.findFirst.mockResolvedValue(null);

      await expect(
        service.assertRunnable('PAYOUT', 'pay-1')
      ).resolves.toBeUndefined();
      await expect(service.isBlocked('PAYOUT', 'pay-1')).resolves.toBe(false);
    });

    it('blocks a pending payout and names the waiting layer', async () => {
      prisma.approvalRequest.findFirst.mockResolvedValue(
        payoutRequest({ approvedLevels: 1 })
      );

      await expect(
        service.assertRunnable('PAYOUT', 'pay-1')
      ).rejects.toMatchObject({
        error: expect.objectContaining({
          code: 'PAYOUT_ERR_APPROVAL_PENDING',
          params: { uuid: 'pay-1', waitingLevel: 2, label: 'Finance review' },
        }),
      });
      await expect(service.isBlocked('PAYOUT', 'pay-1')).resolves.toBe(true);
    });

    it('blocks an approved payout when a layer was added since', async () => {
      settings.getPublic.mockResolvedValue(settingsWith(3));
      prisma.approvalRequest.findFirst.mockResolvedValue(
        payoutRequest({ status: 'APPROVED', approvedLevels: 2 })
      );

      await expect(
        service.assertRunnable('PAYOUT', 'pay-1')
      ).rejects.toMatchObject(errorCode('PAYOUT_ERR_APPROVAL_PENDING'));
    });

    it('lets an approved payout run', async () => {
      prisma.approvalRequest.findFirst.mockResolvedValue(
        payoutRequest({ status: 'APPROVED', approvedLevels: 2 })
      );

      await expect(
        service.assertRunnable('PAYOUT', 'pay-1')
      ).resolves.toBeUndefined();
    });

    it('lets a started payout run even after a layer is added', async () => {
      settings.getPublic.mockResolvedValue(settingsWith(3));
      prisma.approvalRequest.findFirst.mockResolvedValue(
        payoutRequest({
          status: 'APPROVED',
          approvedLevels: 2,
          executedAt: new Date(),
        })
      );

      await expect(
        service.assertRunnable('PAYOUT', 'pay-1')
      ).resolves.toBeUndefined();
    });

    it('blocks a rejected payout', async () => {
      prisma.approvalRequest.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(payoutRequest({ status: 'REJECTED' }));

      await expect(
        service.assertRunnable('PAYOUT', 'pay-1')
      ).rejects.toMatchObject(errorCode('PAYOUT_ERR_APPROVAL_REJECTED'));
    });

    it('treats malformed settings as blocked', async () => {
      settings.getPublic.mockResolvedValue({ value: { layers: 'oops' } });
      prisma.approvalRequest.findFirst.mockResolvedValue(payoutRequest());

      await expect(service.isBlocked('PAYOUT', 'pay-1')).resolves.toBe(true);
      await expect(
        service.assertRunnable('PAYOUT', 'pay-1')
      ).rejects.toMatchObject(errorCode('APPROVAL_ERR_INVALID_SETTINGS'));
    });
  });
});

