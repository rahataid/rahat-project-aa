import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { RpcException } from '@nestjs/microservices';
import { ApprovalRequest, Prisma } from '@prisma/client';
import { PrismaService } from '@rumsan/prisma';
import { SettingsService } from '@rumsan/settings';
import {
  effectiveLayerCount,
  readApprovalFlowSettings,
} from '../approvals/approval-settings';
import { ApprovalEvent, ApprovalsService } from '../approvals/approvals.service';
import { ApprovalActor } from '../approvals/dto/approval-actor.dto';
import { EVENTS } from '../constants';
import { ChainQueueService } from './chain-queue.service';
import {
  AddCvaEvidenceDto,
  CheckOtpDto,
  DisburseDto,
} from './interfaces/chain-service.interface';

type Reservation = { uuid: string; groupId: string };

const IN_PROGRESS_STATUSES = ['STARTED', 'DISBURSED', 'PARTIALLY_DISBURSED'];

const pendingApproval = (groupUuids: string[]): never => {
  throw new RpcException({
    message: 'A disbursement for this group is already waiting for approval',
    code: 'DISBURSEMENT_ERR_PENDING_APPROVAL',
    params: { groupUuids },
  });
};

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
      this.logger.log(
        `Disbursement "${disburseDto.dName}" has no requesting user (automated); exempt from approval`
      );
      return this.chainQueueService.disburse(disburseDto);
    }

    const settings = await readApprovalFlowSettings(this.settingsService);
    if (effectiveLayerCount(settings, 'DISBURSEMENT') === 0) {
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
      select: { entityUuid: true },
    });
    if (live.length) {
      const busy = new Set(live.map((r) => r.entityUuid));
      pendingApproval(
        reservations.filter((r) => busy.has(r.uuid)).map((r) => r.groupId)
      );
    }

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

  @OnEvent(EVENTS.APPROVAL.COMPLETED)
  async onApprovalCompleted(event: ApprovalEvent): Promise<void> {
    if (event.entityType !== 'DISBURSEMENT') return;
    try {
      const reservation = await this.prisma.beneficiaryGroupTokens.findUnique({
        where: { uuid: event.entityUuid },
      });
      if (!reservation || reservation.isDisbursed) {
        this.logger.warn(
          `Approved disbursement ${event.approvalUuid}: reservation ${event.entityUuid} is missing or already disbursed; nothing to start`
        );
        return;
      }
      if (
        !(await this.approvalsService.claimExecution(
          'DISBURSEMENT',
          event.entityUuid
        ))
      ) {
        return;
      }

      const request = await this.prisma.approvalRequest.findUnique({
        where: { uuid: event.approvalUuid },
      });
      const dName =
        (request?.payload as { dName?: string } | null)?.dName ??
        reservation.title;

      try {
        await this.chainQueueService.disburse({
          dName,
          groups: [reservation.groupId],
        });
      } catch (error) {
        await this.approvalsService.releaseExecution(
          'DISBURSEMENT',
          event.entityUuid,
          error
        );
        return;
      }

      this.logger.log(
        `Approved disbursement ${event.approvalUuid} started for group ${reservation.groupId}`
      );
      await this.prisma.approvalRequest
        .update({
          where: { uuid: event.approvalUuid },
          data: { payload: Prisma.DbNull },
        })
        .catch((error) =>
          this.logger.warn(
            `Could not clear payload of approval ${event.approvalUuid}: ${error?.message}`
          )
        );
    } catch (error) {
      this.logger.error(
        `Handling approved disbursement ${event.approvalUuid} failed: ${
          (error as Error)?.message ?? error
        }`
      );
    }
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
      select: { uuid: true, groupId: true },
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
