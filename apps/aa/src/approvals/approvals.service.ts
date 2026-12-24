import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import {
  EventEmitter2,
  EventEmitterReadinessWatcher,
  OnEvent,
} from '@nestjs/event-emitter';
import { RpcException } from '@nestjs/microservices';
import {
  ApprovalDecision,
  ApprovalEntityType,
  ApprovalRequest,
  ApprovalVerdict,
  Prisma,
} from '@prisma/client';
import { PaginatorTypes, PrismaService, paginator } from '@rumsan/prisma';
import { SettingsService } from '@rumsan/settings';
import { ACTIONS } from '../common/ability.constants';
import { EVENTS } from '../constants';
import { ApprovalAbilityService } from './approval-ability.service';
import { ApprovalNotifier } from './approval-notifier.service';
import { isPayoutClosed } from '../utils/getBeneficiaryRedemStatus';
import {
  APPROVAL_SUBJECT,
  ApprovalFlowSettings,
  APPROVE_ACTION,
  effectiveLayerCount,
  readApprovalFlowSettings,
} from './approval-settings';
import { ApprovalActor } from './dto/approval-actor.dto';
import { ApproveRequestDto } from './dto/approve-request.dto';
import { GetApprovalDto } from './dto/get-approval.dto';
import { ListApprovalsDto } from './dto/list-approvals.dto';
import { RejectRequestDto } from './dto/reject-request.dto';

export type ApprovalEvent = {
  approvalUuid: string;
  entityType: ApprovalEntityType;
  entityUuid: string;
  reason?: string;
  decidedByEmail?: string;
};

export type CreateApprovalRequestInput = {
  entityType: ApprovalEntityType;
  entityUuid: string;
  requestedBy?: Partial<ApprovalActor> | null;
  payload?: Prisma.InputJsonValue;
};

type RequestWithDecisions = ApprovalRequest & {
  decisions: ApprovalDecision[];
};

export type ReevaluationResult = {
  approved: number;
  reopened: number;
  closed: number;
  backfilled: number;
};

type DecisionContext = {
  request: RequestWithDecisions;
  settings: ApprovalFlowSettings;
  level: number;
  layerCount: number;
};

export type EntitySummary = {
  groupUuid: string | null;
  groupName: string | null;
  numberOfTokens: number | null;
  title?: string;
  type?: string;
  mode?: string;
};

const paginate: PaginatorTypes.PaginateFunction = paginator({ perPage: 20 });

const DECISIONS_IN_ORDER = {
  decisions: { orderBy: { level: 'asc' } },
} as const;

const fail = (message: string, code: string, params?: object): never => {
  throw new RpcException({ message, code, params });
};

@Injectable()
export class ApprovalsService implements OnApplicationBootstrap {
  private readonly logger = new Logger(ApprovalsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly settingsService: SettingsService,
    private readonly ability: ApprovalAbilityService,
    private readonly notifier: ApprovalNotifier,
    private readonly eventEmitter: EventEmitter2,
    private readonly eventsReady: EventEmitterReadinessWatcher
  ) {}

  onApplicationBootstrap(): void {
    this.logger.log('onApplicationBootstrap: scheduling approval re-check');
    this.eventsReady
      .waitUntilReady()
      .then(() => this.reevaluateAll({ reemitApproved: true }))
      .catch((error) =>
        this.logger.error(
          `Approval re-check at startup failed: ${error?.message ?? error}`
        )
      );
  }

  @OnEvent(EVENTS.APPROVAL.SETTINGS_CHANGED)
  async onSettingsChanged(): Promise<void> {
    this.logger.log(
      'onSettingsChanged: approval settings changed, re-checking'
    );
    try {
      await this.reevaluateAll({ reemitApproved: false });
    } catch (error) {
      this.logger.error(
        `Approval re-check after a settings change failed: ${
          (error as Error)?.message ?? error
        }`
      );
    }
  }

  async reevaluateAll(opts: {
    reemitApproved: boolean;
  }): Promise<ReevaluationResult> {
    this.logger.log(
      `reevaluateAll: start (reemitApproved=${opts.reemitApproved})`
    );
    const result: ReevaluationResult = {
      approved: 0,
      reopened: 0,
      closed: 0,
      backfilled: 0,
    };
    let settings: ApprovalFlowSettings;
    try {
      settings = await readApprovalFlowSettings(this.settingsService);
    } catch (error) {
      this.logger.error(
        `Approval settings could not be read; no approval was re-checked: ${
          (error as Error)?.message ?? JSON.stringify(error)
        }`
      );
      return result;
    }

    const requests = await this.prisma.approvalRequest.findMany({
      where: { status: { not: 'REJECTED' }, executedAt: null },
    });

    for (const request of requests) {
      try {
        await this.reevaluateOne(
          request,
          settings,
          opts.reemitApproved,
          result
        );
      } catch (error) {
        this.logger.error(
          `Re-checking approval request ${request.uuid} failed: ${
            (error as Error)?.message ?? error
          }`
        );
      }
    }

    if (effectiveLayerCount(settings, 'PAYOUT') > 0) {
      result.backfilled = await this.backfillPayouts();
    }

    if (
      result.approved ||
      result.reopened ||
      result.closed ||
      result.backfilled
    ) {
      this.logger.log(
        `Approval re-check: ${result.approved} released, ${result.reopened} reopened, ${result.closed} closed, ${result.backfilled} payouts back-filled`
      );
    }
    return result;
  }

  async createRequest(
    input: CreateApprovalRequestInput,
    tx?: Prisma.TransactionClient
  ): Promise<ApprovalRequest | null> {
    this.logger.log(`createRequest: ${input.entityType} ${input.entityUuid}`);
    const settings = await readApprovalFlowSettings(this.settingsService);
    if (effectiveLayerCount(settings, input.entityType) === 0) return null;

    const db = tx ?? this.prisma;
    return db.approvalRequest.create({
      data: {
        entityType: input.entityType,
        entityUuid: input.entityUuid,
        payload: input.payload,
        requestedById: input.requestedBy?.id ?? null,
        requestedByName: input.requestedBy?.name ?? null,
        requestedByEmail: input.requestedBy?.email ?? null,
      },
    });
  }

  async notifyCreated(request: ApprovalRequest): Promise<void> {
    this.logger.log(`notifyCreated: request ${request.uuid}`);
    try {
      const settings = await readApprovalFlowSettings(this.settingsService);
      const level = request.approvedLevels + 1;
      const layer = settings.layers[level - 1];
      if (layer) await this.notifier.notifyLayer(request, level, layer);
    } catch (error) {
      this.logger.error(
        `Could not notify the first layer for request ${request.uuid}: ${
          (error as Error)?.message ?? error
        }`
      );
    }
  }

  async approve(dto: ApproveRequestDto): Promise<ApprovalRequest> {
    this.logger.log(`approve: request ${dto.uuid} by user ${dto.user?.id}`);
    const { request, settings, level, layerCount } = await this.prepareDecision(
      dto.uuid,
      dto.user,
      dto.appId
    );
    const isFinal = level >= layerCount;

    const updated = await this.recordDecision(
      request,
      settings,
      level,
      dto.user,
      ApprovalVerdict.APPROVED,
      dto.note,
      isFinal
        ? { approvedLevels: level, status: 'APPROVED' }
        : { approvedLevels: level }
    );

    if (isFinal) {
      this.eventEmitter.emit(EVENTS.APPROVAL.COMPLETED, this.eventOf(request));
      await this.notifier.notifyRequester(updated, 'APPROVED');
    } else {
      await this.notifier.notifyLayer(
        updated,
        level + 1,
        settings.layers[level]
      );
    }
    return updated;
  }

  async reject(dto: RejectRequestDto): Promise<ApprovalRequest> {
    this.logger.log(`reject: request ${dto.uuid} by user ${dto.user?.id}`);
    const reason = dto.reason?.trim();
    if (!reason) {
      fail('A reason is required to reject', 'APPROVAL_ERR_REASON_REQUIRED', {
        uuid: dto.uuid,
      });
    }
    const { request, settings, level } = await this.prepareDecision(
      dto.uuid,
      dto.user,
      dto.appId
    );

    const updated = await this.recordDecision(
      request,
      settings,
      level,
      dto.user,
      ApprovalVerdict.REJECTED,
      reason,
      { status: 'REJECTED', rejectedAt: new Date(), payload: Prisma.DbNull }
    );

    this.eventEmitter.emit(EVENTS.APPROVAL.REJECTED, {
      ...this.eventOf(request),
      reason,
      decidedByEmail: dto.user?.email,
    });
    await this.notifier.notifyRequester(updated, 'REJECTED', reason);
    return updated;
  }

  async claimExecution(
    entityType: ApprovalEntityType,
    entityUuid: string
  ): Promise<boolean> {
    this.logger.log(`claimExecution: ${entityType} ${entityUuid}`);
    const settings = await readApprovalFlowSettings(this.settingsService);
    const claim = await this.prisma.approvalRequest.updateMany({
      where: {
        entityType,
        entityUuid,
        status: 'APPROVED',
        executedAt: null,
        approvedLevels: { gte: effectiveLayerCount(settings, entityType) },
      },
      data: { executedAt: new Date() },
    });
    if (claim.count === 1) return true;
    const live = await this.prisma.approvalRequest.count({
      where: { entityType, entityUuid, status: { not: 'REJECTED' } },
    });
    return live === 0;
  }

  async claimRerun(
    request: Pick<ApprovalRequest, 'uuid' | 'executedAt'>
  ): Promise<boolean> {
    this.logger.log(`claimRerun: request ${request.uuid}`);
    const claim = await this.prisma.approvalRequest.updateMany({
      where: {
        uuid: request.uuid,
        status: 'APPROVED',
        executedAt: request.executedAt,
      },
      data: { executedAt: new Date() },
    });
    return claim.count === 1;
  }

  async releaseExecution(
    entityType: ApprovalEntityType,
    entityUuid: string,
    error: unknown
  ): Promise<void> {
    this.logger.log(`releaseExecution: ${entityType} ${entityUuid}`);
    await this.prisma.approvalRequest.updateMany({
      where: {
        entityType,
        entityUuid,
        status: 'APPROVED',
        executedAt: { not: null },
      },
      data: { executedAt: null },
    });
    this.logger.error(
      `Starting approved ${entityType} ${entityUuid} failed; its approved run was released so it can start again: ${
        (error as Error)?.message ?? JSON.stringify(error)
      }`
    );
  }

  async assertRunnable(
    entityType: 'PAYOUT',
    entityUuid: string
  ): Promise<void> {
    this.logger.log(`assertRunnable: ${entityType} ${entityUuid}`);
    const request = await this.findLive(entityType, entityUuid);
    if (!request || request.executedAt) return;
    if (request.status === 'REJECTED') {
      fail(
        'This payout was rejected during approval',
        'PAYOUT_ERR_APPROVAL_REJECTED',
        { uuid: entityUuid }
      );
    }
    const settings = await readApprovalFlowSettings(this.settingsService);
    const layerCount = effectiveLayerCount(settings, entityType);
    if (request.status === 'APPROVED' && request.approvedLevels >= layerCount) {
      return;
    }
    const waitingLevel = request.approvedLevels + 1;
    fail('This payout is waiting for approval', 'PAYOUT_ERR_APPROVAL_PENDING', {
      uuid: entityUuid,
      waitingLevel,
      label: settings.layers[waitingLevel - 1]?.label ?? null,
    });
  }

  async isBlocked(entityType: 'PAYOUT', entityUuid: string): Promise<boolean> {
    this.logger.log(`isBlocked: ${entityType} ${entityUuid}`);
    try {
      await this.assertRunnable(entityType, entityUuid);
      return false;
    } catch (error) {
      this.logger.warn(
        `${entityType} ${entityUuid} is not cleared to run: ${
          (error as { message?: string })?.message ?? error
        }`
      );
      return true;
    }
  }

  async findLive(
    entityType: ApprovalEntityType,
    entityUuid: string
  ): Promise<RequestWithDecisions | null> {
    this.logger.log(`findLive: ${entityType} ${entityUuid}`);
    const live = await this.prisma.approvalRequest.findFirst({
      where: { entityType, entityUuid, status: { not: 'REJECTED' } },
      include: DECISIONS_IN_ORDER,
    });
    if (live) return live;
    return this.prisma.approvalRequest.findFirst({
      where: { entityType, entityUuid },
      orderBy: { createdAt: 'desc' },
      include: DECISIONS_IN_ORDER,
    });
  }

  async list(dto: ListApprovalsDto) {
    this.logger.log(
      `list: user ${dto.user?.id}, entityType=${dto.entityType ?? 'ALL'}`
    );
    this.requireCaller(dto.user, dto.appId);
    const readable: ApprovalEntityType[] = [];
    for (const type of Object.values(ApprovalEntityType)) {
      if (await this.canRead(dto.user, dto.appId, type)) readable.push(type);
    }

    const types = dto.entityType
      ? readable.filter((type) => type === dto.entityType)
      : readable;
    if (!types.length) {
      fail(
        'You do not have permission to view these approvals',
        'APPROVAL_ERR_NOT_AUTHORIZED',
        { entityType: dto.entityType }
      );
    }

    const where: Prisma.ApprovalRequestWhereInput = {
      entityType: { in: types },
    };
    if (dto.entityUuids?.length) where.entityUuid = { in: dto.entityUuids };
    if (dto.status) where.status = dto.status;
    if (dto.waitingLevel) {
      where.status = 'PENDING';
      where.approvedLevels = dto.waitingLevel - 1;
    }

    const result = await paginate(
      this.prisma.approvalRequest,
      { where, orderBy: { createdAt: 'desc' } },
      { page: dto.page, perPage: dto.perPage }
    );
    const rows = result.data as ApprovalRequest[];
    const summaries = await this.summarise(rows);
    return {
      ...result,
      data: rows.map((row) => ({
        ...row,
        entitySummary: summaries.get(row.entityUuid) ?? null,
      })),
    };
  }

  async get(dto: GetApprovalDto) {
    this.logger.log(
      `get: uuid=${dto.uuid ?? '-'} entity=${dto.entityType ?? '-'} ${
        dto.entityUuid ?? '-'
      }`
    );
    this.requireCaller(dto.user, dto.appId);
    let request: RequestWithDecisions | null = null;
    if (dto.uuid) {
      request = await this.prisma.approvalRequest.findUnique({
        where: { uuid: dto.uuid },
        include: DECISIONS_IN_ORDER,
      });
    } else if (dto.entityType && dto.entityUuid) {
      request = await this.findLive(dto.entityType, dto.entityUuid);
    }
    if (!request) {
      return fail('Approval request not found', 'APPROVAL_ERR_NOT_FOUND', {
        uuid: dto.uuid,
        entityType: dto.entityType,
        entityUuid: dto.entityUuid,
      });
    }
    if (!(await this.canRead(dto.user, dto.appId, request.entityType))) {
      return fail(
        'You do not have permission to view this approval',
        'APPROVAL_ERR_NOT_AUTHORIZED',
        { uuid: request.uuid }
      );
    }

    const settings = await readApprovalFlowSettings(this.settingsService);
    const summaries = await this.summarise([request]);
    const layerCount = effectiveLayerCount(settings, request.entityType);
    return {
      ...request,
      viewer: await this.viewerOf(
        request,
        settings,
        layerCount,
        dto.user,
        dto.appId
      ),
      layerCount,
      layers: settings.layers.map((layer, index) => ({
        level: index + 1,
        label: layer.label,
      })),
      entitySummary: summaries.get(request.entityUuid) ?? null,
    };
  }

  async isEntityOpen(
    entityType: ApprovalEntityType,
    entityUuid: string
  ): Promise<boolean> {
    this.logger.log(`isEntityOpen: ${entityType} ${entityUuid}`);
    if (entityType === 'DISBURSEMENT') {
      const reservation = await this.prisma.beneficiaryGroupTokens.findUnique({
        where: { uuid: entityUuid },
      });
      return !!reservation && !reservation.isDisbursed;
    }
    const payout = await this.prisma.payouts.findUnique({
      where: { uuid: entityUuid },
    });
    return !!payout && !isPayoutClosed(payout.extras);
  }

  async closeRequest(request: ApprovalRequest, why: string): Promise<void> {
    this.logger.log(`closeRequest: request ${request.uuid}`);
    await this.prisma.approvalRequest.updateMany({
      where: { id: request.id, status: request.status },
      data: { status: 'REJECTED', rejectedAt: new Date() },
    });
    this.logger.warn(
      `Closed approval request ${request.uuid} (${request.entityType} ${request.entityUuid}): ${why}`
    );
  }

  private async backfillPayouts(): Promise<number> {
    this.logger.log('backfillPayouts: start');
    const payouts = await this.prisma.payouts.findMany({
      where: { beneficiaryRedeem: { none: {} } },
      select: {
        uuid: true,
        type: true,
        status: true,
        extras: true,
        payoutProcessorId: true,
      },
    });
    const notRun = payouts.filter((payout) => {
      if (payout.payoutProcessorId === 'manual-bank-transfer') return false;
      if (isPayoutClosed(payout.extras)) return false;
      if (payout.type === 'FSP') {
        const extras = (payout.extras ?? {}) as { payoutTriggeredAt?: string };
        return !extras.payoutTriggeredAt && payout.status !== 'COMPLETED';
      }
      return payout.status === null || payout.status === 'NOT_STARTED';
    });
    if (!notRun.length) return 0;

    const covered = await this.prisma.approvalRequest.findMany({
      where: {
        entityType: 'PAYOUT',
        entityUuid: { in: notRun.map((payout) => payout.uuid) },
      },
      select: { entityUuid: true },
    });
    const hasRequest = new Set(covered.map((request) => request.entityUuid));

    let backfilled = 0;
    for (const payout of notRun) {
      if (hasRequest.has(payout.uuid)) continue;
      try {
        await this.prisma.approvalRequest.create({
          data: { entityType: 'PAYOUT', entityUuid: payout.uuid },
        });
        backfilled++;
        this.logger.log(
          `Payout ${payout.uuid} was created while approval was off and has not run; it now waits for approval`
        );
      } catch (error) {
        this.logger.warn(
          `Could not back-fill an approval request for payout ${payout.uuid}: ${
            (error as Error)?.message ?? error
          }`
        );
      }
    }
    return backfilled;
  }

  private eventOf(request: ApprovalRequest): ApprovalEvent {
    return {
      approvalUuid: request.uuid,
      entityType: request.entityType,
      entityUuid: request.entityUuid,
    };
  }

  private async reevaluateOne(
    request: ApprovalRequest,
    settings: ApprovalFlowSettings,
    reemitApproved: boolean,
    result: ReevaluationResult
  ): Promise<void> {
    this.logger.log(
      `reevaluateOne: request ${request.uuid} (${request.status})`
    );
    if (!(await this.isEntityOpen(request.entityType, request.entityUuid))) {
      await this.closeRequest(
        request,
        'the item no longer exists or is closed'
      );
      result.closed++;
      return;
    }

    const layerCount = effectiveLayerCount(settings, request.entityType);
    if (request.approvedLevels >= layerCount) {
      if (request.status === 'PENDING') {
        const moved = await this.prisma.approvalRequest.updateMany({
          where: { id: request.id, status: 'PENDING' },
          data: { status: 'APPROVED' },
        });
        if (moved.count !== 1) return;
        result.approved++;
        this.logger.log(
          `Approval request ${request.uuid} (${request.entityType} ${request.entityUuid}) released by a settings change: ${request.approvedLevels} of ${layerCount} layers signed`
        );
        this.eventEmitter.emit(
          EVENTS.APPROVAL.COMPLETED,
          this.eventOf(request)
        );
      } else if (reemitApproved) {
        this.eventEmitter.emit(
          EVENTS.APPROVAL.COMPLETED,
          this.eventOf(request)
        );
      }
      return;
    }

    if (request.status === 'APPROVED') {
      const moved = await this.prisma.approvalRequest.updateMany({
        where: { id: request.id, status: 'APPROVED', executedAt: null },
        data: { status: 'PENDING' },
      });
      if (moved.count !== 1) return;
      result.reopened++;
      this.logger.log(
        `Approval request ${request.uuid} (${request.entityType} ${request.entityUuid}) reopened by a settings change: ${request.approvedLevels} of ${layerCount} layers signed`
      );
      await this.notifier.notifyLayer(
        { ...request, status: 'PENDING' },
        request.approvedLevels + 1,
        settings.layers[request.approvedLevels]
      );
    }
  }

  private async viewerOf(
    request: RequestWithDecisions,
    settings: ApprovalFlowSettings,
    layerCount: number,
    user: ApprovalActor,
    appId: string
  ): Promise<{ canSign: boolean; isLayerApprover: boolean }> {
    this.logger.log(`viewerOf: request ${request.uuid}, user ${user?.id}`);
    const level = request.approvedLevels + 1;
    if (request.status !== 'PENDING' || level > layerCount) {
      return { canSign: false, isLayerApprover: false };
    }
    const isLayerApprover = await this.ability.isLayerApprover({
      userId: user.id,
      appId,
      entityType: request.entityType,
      layer: settings.layers[level - 1],
    });
    const canSign =
      isLayerApprover &&
      request.requestedById !== user.id &&
      !request.decisions.some((d) => d.decidedById === user.id);
    return { canSign, isLayerApprover };
  }

  private requireCaller(user: ApprovalActor | undefined, appId: string) {
    if (!user?.id || !appId) {
      fail(
        'A signed-in user and project are required',
        'APPROVAL_ERR_NOT_AUTHORIZED',
        {}
      );
    }
  }

  private canRead(
    user: ApprovalActor,
    appId: string,
    entityType: ApprovalEntityType
  ): Promise<boolean> {
    return this.ability.can({
      userId: user.id,
      appId,
      action: ACTIONS.READ,
      subject: APPROVAL_SUBJECT[entityType],
    });
  }

  private async summarise(
    requests: ApprovalRequest[]
  ): Promise<Map<string, EntitySummary>> {
    this.logger.log(`summarise: ${requests.length} request(s)`);
    const summaries = new Map<string, EntitySummary>();
    const uuidsOf = (type: ApprovalEntityType) =>
      requests.filter((r) => r.entityType === type).map((r) => r.entityUuid);

    const reservationUuids = uuidsOf('DISBURSEMENT');
    if (reservationUuids.length) {
      const reservations = await this.prisma.beneficiaryGroupTokens.findMany({
        where: { uuid: { in: reservationUuids } },
        select: {
          uuid: true,
          title: true,
          numberOfTokens: true,
          groupId: true,
          beneficiaryGroup: { select: { name: true } },
        },
      });
      for (const r of reservations) {
        summaries.set(r.uuid, {
          groupUuid: r.groupId,
          groupName: r.beneficiaryGroup?.name ?? null,
          numberOfTokens: r.numberOfTokens,
          title: r.title,
        });
      }
    }

    const payoutUuids = uuidsOf('PAYOUT');
    if (payoutUuids.length) {
      const payouts = await this.prisma.payouts.findMany({
        where: { uuid: { in: payoutUuids } },
        select: {
          uuid: true,
          type: true,
          mode: true,
          beneficiaryGroupToken: {
            select: {
              numberOfTokens: true,
              groupId: true,
              beneficiaryGroup: { select: { name: true } },
            },
          },
        },
      });
      for (const p of payouts) {
        const token = p.beneficiaryGroupToken;
        summaries.set(p.uuid, {
          groupUuid: token?.groupId ?? null,
          groupName: token?.beneficiaryGroup?.name ?? null,
          numberOfTokens: token?.numberOfTokens ?? null,
          type: p.type,
          mode: p.mode,
        });
      }
    }
    return summaries;
  }

  private async prepareDecision(
    uuid: string,
    user: ApprovalActor,
    appId: string
  ): Promise<DecisionContext> {
    this.logger.log(`prepareDecision: request ${uuid}, user ${user?.id}`);
    this.requireCaller(user, appId);
    const request = (await this.prisma.approvalRequest.findUnique({
      where: { uuid },
      include: { decisions: true },
    })) as RequestWithDecisions | null;

    if (!request) {
      return fail('Approval request not found', 'APPROVAL_ERR_NOT_FOUND', {
        uuid,
      });
    }
    if (request.status !== 'PENDING' || request.executedAt) {
      return fail(
        'This approval request is no longer pending',
        'APPROVAL_ERR_NOT_PENDING',
        { uuid, status: request.status }
      );
    }
    if (!(await this.isEntityOpen(request.entityType, request.entityUuid))) {
      await this.closeRequest(
        request,
        'the item no longer exists or is closed'
      );
      return fail(
        'The item this request was for no longer exists or is closed',
        'APPROVAL_ERR_NOT_PENDING',
        { uuid }
      );
    }
    if (request.requestedById !== null && user?.id === request.requestedById) {
      return fail(
        'The person who created the request cannot approve or reject it',
        'APPROVAL_ERR_CREATOR_CANNOT_SIGN',
        { uuid }
      );
    }
    if (request.decisions.some((d) => d.decidedById === user?.id)) {
      return fail(
        'You have already signed this request',
        'APPROVAL_ERR_ALREADY_SIGNED',
        { uuid }
      );
    }

    const settings = await readApprovalFlowSettings(this.settingsService);
    const layerCount = effectiveLayerCount(settings, request.entityType);
    const level = request.approvedLevels + 1;
    if (level > layerCount) {
      return fail(
        'No approval layer is left to sign under the current settings',
        'APPROVAL_ERR_NOT_PENDING',
        { uuid, approvedLevels: request.approvedLevels, layerCount }
      );
    }

    await this.ability.assertCanSign({
      userId: user?.id,
      appId,
      level,
      entityType: request.entityType,
      layer: settings.layers[level - 1],
    });

    return { request, settings, level, layerCount };
  }

  private async recordDecision(
    request: RequestWithDecisions,
    settings: ApprovalFlowSettings,
    level: number,
    user: ApprovalActor,
    verdict: ApprovalVerdict,
    note: string | undefined,
    data: Prisma.ApprovalRequestUpdateManyMutationInput
  ): Promise<ApprovalRequest> {
    this.logger.log(
      `recordDecision: request ${request.uuid}, level ${level}, ${verdict}`
    );
    try {
      return await this.prisma.$transaction(async (tx) => {
        const claim = await tx.approvalRequest.updateMany({
          where: {
            uuid: request.uuid,
            status: 'PENDING',
            approvedLevels: level - 1,
            executedAt: null,
          },
          data,
        });
        if (claim.count !== 1) {
          fail(
            'Someone else has just signed this layer',
            'APPROVAL_ERR_LAYER_TAKEN',
            { uuid: request.uuid, level }
          );
        }
        await tx.approvalDecision.create({
          data: {
            approvalRequestId: request.id,
            level,
            label: settings.layers[level - 1].label,
            permission: APPROVE_ACTION,
            verdict,
            note,
            decidedById: user.id,
            decidedByName: user.name,
            decidedByEmail: user.email,
          },
        });
        return tx.approvalRequest.findUnique({ where: { uuid: request.uuid } });
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const target = String((error.meta as { target?: unknown })?.target);
        if (target.includes('decidedById')) {
          fail(
            'You have already signed this request',
            'APPROVAL_ERR_ALREADY_SIGNED',
            { uuid: request.uuid }
          );
        }
        fail(
          'Someone else has just signed this layer',
          'APPROVAL_ERR_LAYER_TAKEN',
          { uuid: request.uuid, level }
        );
      }
      throw error;
    }
  }
}
