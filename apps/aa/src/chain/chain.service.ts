import { Injectable, Logger } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { ApprovalRequest, Prisma } from '@prisma/client';
import { PrismaService } from '@rumsan/prisma';
import { SettingsService } from '@rumsan/settings';
import {
  effectiveLayerCount,
  readApprovalFlowSettings,
} from '../approvals/approval-settings';
import { ApprovalsService } from '../approvals/approvals.service';
import { ApprovalActor } from '../approvals/dto/approval-actor.dto';
import { ChainQueueService } from './chain-queue.service';
import {
  AddCvaEvidenceDto,
  CheckOtpDto,
  DisburseDto,
} from './interfaces/chain-service.interface';

type Reservation = { uuid: string; groupId: string; status: string };

type LiveRequest = Pick<
  ApprovalRequest,
  'uuid' | 'entityUuid' | 'status' | 'approvedLevels' | 'executedAt'
>;

const IN_PROGRESS_STATUSES = ['STARTED', 'DISBURSED', 'PARTIALLY_DISBURSED'];

const pendingApproval = (groupUuids: string[]): never => {
  throw new RpcException({
    message: 'A disbursement for this group is already waiting for approval',
    code: 'DISBURSEMENT_ERR_PENDING_APPROVAL',
    params: { groupUuids },
  });
};

const alreadyStarted = (groupUuids: string[]): never => {
  throw new RpcException({
    message: 'The approved disbursement for this group is already running',
    code: 'DISBURSEMENT_ERR_ALREADY_STARTED',
    params: { groupUuids },
  });
};

const approvalRequired = (groupUuids: string[]): never => {
  throw new RpcException({
    message: 'This group must be approved before it can be disbursed',
    code: 'DISBURSEMENT_ERR_APPROVAL_REQUIRED',
    params: { groupUuids },
  });
};

const alreadyApproved = (groupUuids: string[]): never => {
  throw new RpcException({
    message: 'This group is already approved and can be disbursed',
    code: 'DISBURSEMENT_ERR_ALREADY_APPROVED',
    params: { groupUuids },
  });
};

const approvalOff = (): never => {
  throw new RpcException({
    message: 'Approval is switched off for disbursements',
    code: 'DISBURSEMENT_ERR_APPROVAL_OFF',
  });
};

const isCleared = (request: LiveRequest, layerCount: number): boolean =>
  request.status === 'APPROVED' &&
  (request.executedAt !== null || request.approvedLevels >= layerCount);

@Injectable()
export class ChainService {
  private readonly logger = new Logger(ChainService.name);

  constructor(
    private chainQueueService: ChainQueueService,
    private prisma: PrismaService,
    private settingsService: SettingsService,
    private approvalsService: ApprovalsService
  ) {}

  async disburse(disburseDto: DisburseDto & { user?: ApprovalActor }) {
    if (!disburseDto.user?.id) {
      if (disburseDto.requestApproval) {
        throw new RpcException({
          message: 'A signed-in user is required to send a disbursement for approval',
          code: 'APPROVAL_ERR_NOT_AUTHORIZED',
        });
      }
      this.logger.log(
        `Disbursement "${disburseDto.dName}" has no requesting user (automated); exempt from approval`
      );
      return this.chainQueueService.disburse(disburseDto);
    }

    const settings = await readApprovalFlowSettings(this.settingsService);
    const layerCount = effectiveLayerCount(settings, 'DISBURSEMENT');
    if (layerCount === 0) {
      if (disburseDto.requestApproval) approvalOff();
      return this.chainQueueService.disburse(disburseDto);
    }

    const reservations = await this.findReservations(disburseDto.groups);
    if (!reservations.length) {
      return {
        pending: false,
        approvals: [],
        message: 'No groups found for disbursement',
      };
    }

    const live = await this.prisma.approvalRequest.findMany({
      where: {
        entityType: 'DISBURSEMENT',
        entityUuid: { in: reservations.map((r) => r.uuid) },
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
    const liveByReservation = new Map(live.map((r) => [r.entityUuid, r]));
    const cleared = (r: Reservation) => {
      const request = liveByReservation.get(r.uuid);
      return !!request && isCleared(request, layerCount);
    };
    const waiting = reservations.filter(
      (r) => liveByReservation.has(r.uuid) && !cleared(r)
    );
    const approved = reservations.filter(cleared);
    const unrequested = reservations.filter(
      (r) => !liveByReservation.has(r.uuid)
    );
    const named = (disburseDto.groups?.length ?? 0) > 0;
    const groupsOf = (rows: Reservation[]) => rows.map((r) => r.groupId);

    if (waiting.length && (disburseDto.requestApproval || named)) {
      pendingApproval(groupsOf(waiting));
    }

    if (disburseDto.requestApproval) {
      if (approved.length) alreadyApproved(groupsOf(approved));
      return this.requestApprovals(unrequested, disburseDto);
    }

    if (named && unrequested.length) approvalRequired(groupsOf(unrequested));
    if (!approved.length) {
      return {
        pending: false,
        approvals: [],
        started: [],
        message: 'No approved groups to disburse',
      };
    }
    const started = await this.startApproved(
      approved,
      liveByReservation,
      disburseDto.dName
    );
    return { pending: false, approvals: [], started };
  }

  private async requestApprovals(
    reservations: Reservation[],
    disburseDto: DisburseDto & { user?: ApprovalActor }
  ) {
    let created: { groupUuid: string; request: ApprovalRequest }[];
    try {
      created = await this.prisma.$transaction(async (tx) => {
        const rows = [];
        for (const reservation of reservations) {
          const request = await this.approvalsService.createRequest(
            {
              entityType: 'DISBURSEMENT',
              entityUuid: reservation.uuid,
              requestedBy: disburseDto.user,
              payload: { dName: disburseDto.dName },
            },
            tx
          );
          if (request) rows.push({ groupUuid: reservation.groupId, request });
        }
        return rows;
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        pendingApproval(reservations.map((r) => r.groupId));
      }
      throw error;
    }

    for (const { request } of created) {
      await this.approvalsService.notifyCreated(request);
    }
    return {
      pending: true,
      approvals: created.map(({ groupUuid, request }) => ({
        groupUuid,
        approvalUuid: request.uuid,
      })),
    };
  }

  private async startApproved(
    approved: Reservation[],
    liveByReservation: Map<string, LiveRequest>,
    dName: string
  ): Promise<string[]> {
    const running = approved.filter((r) =>
      IN_PROGRESS_STATUSES.includes(r.status)
    );
    if (running.length) alreadyStarted(running.map((r) => r.groupId));

    const claimed: Reservation[] = [];
    for (const reservation of approved) {
      const request = liveByReservation.get(reservation.uuid);
      if (await this.approvalsService.claimRerun(request)) {
        claimed.push(reservation);
      }
    }
    if (claimed.length < approved.length) {
      for (const reservation of claimed) {
        await this.approvalsService.releaseExecution(
          'DISBURSEMENT',
          reservation.uuid,
          'another start claimed one of the groups first'
        );
      }
      alreadyStarted(
        approved.filter((r) => !claimed.includes(r)).map((r) => r.groupId)
      );
    }

    const groups = claimed.map((r) => r.groupId);
    try {
      await this.chainQueueService.disburse({ dName, groups });
    } catch (error) {
      for (const reservation of claimed) {
        await this.approvalsService.releaseExecution(
          'DISBURSEMENT',
          reservation.uuid,
          error
        );
      }
      throw error;
    }
    this.logger.log(
      `Approved disbursement started for groups ${groups.join(', ')}`
    );
    return groups;
  }

  private async findReservations(groups?: string[]): Promise<Reservation[]> {
    const where: Prisma.BeneficiaryGroupTokensWhereInput = groups?.length
      ? { groupId: { in: groups }, isDisbursed: false }
      : {
          numberOfTokens: { gt: 0 },
          isDisbursed: false,
          status: { notIn: IN_PROGRESS_STATUSES },
        };
    const rows = await this.prisma.beneficiaryGroupTokens.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      select: { uuid: true, groupId: true, status: true },
    });
    const latest = new Map<string, Reservation>();
    for (const row of rows) {
      if (!latest.has(row.groupId)) latest.set(row.groupId, row);
    }
    return [...latest.values()];
  }

  preDisburse(disburseDto: any) {
    return this.chainQueueService.preDisburse(disburseDto);
  }

  sendOtp(sendOtpDto: any) {
    return this.chainQueueService.sendOtp(sendOtpDto);
  }

  sendAssetToVendor(sendAssetDto: any) {
    return this.chainQueueService.sendAssetToVendor(sendAssetDto);
  }

  checkOtp(data: CheckOtpDto) {
    return this.chainQueueService.checkOtp(data);
  }

  addCvaEvidence(data: AddCvaEvidenceDto) {
    return this.chainQueueService.addCvaEvidence(data);
  }

  addInkindEvidence(data: AddCvaEvidenceDto) {
    return this.chainQueueService.addInkindEvidence(data);
  }

  getWalletBalance(data: { address: string }) {
    return this.chainQueueService.getWalletBalance(data);
  }

  getRahatTokenBalance(data: { address: string }) {
    return this.chainQueueService.getRahatTokenBalance(data);
  }

  getDisbursementStats(payload: { startDate: string; endDate: string }) {
    return this.chainQueueService.getDisbursementStats(payload);
  }

  redeemInkind(redeemDto: any) {
    return this.chainQueueService.redeemInkind(redeemDto);
  }

  redeemVendorInkindTokens(redeemVendorInkindDto: any) {
    return this.chainQueueService.redeemVendorInkindTokens(
      redeemVendorInkindDto
    );
  }
}
