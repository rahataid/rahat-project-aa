import { forwardRef, Inject, Injectable, Logger } from '@nestjs/common';
import { getInfoMedia } from '../utils/evidence';
import { CreatePayoutDto } from './dto/create-payout.dto';
import { UpdatePayoutDto } from './dto/update-payout.dto';
import {
  BeneficiaryRedeem,
  GroupPurpose,
  Payouts,
  PayoutTransactionStatus,
  PayoutTransactionType,
  PayoutType,
  Prisma,
} from '@prisma/client';
import { ClientProxy, RpcException } from '@nestjs/microservices';
import { VendorsService } from '../vendors/vendors.service';
import { isUUID } from 'class-validator';
import { PaginatorTypes, PrismaService, paginator } from '@rumsan/prisma';
import { PaginatedResult } from '@rumsan/communication/types/pagination.types';
import {
  BeneficiaryPayoutDetails,
  DownloadPayoutLogsPdfType,
  DownloadPayoutLogsType,
  IPaymentProvider,
  PayoutStats,
  ManualPayoutRowData,
  ManualPayoutMatchBy,
  EnrichedManualPayoutRow,
  ManualPayoutVerificationResult,
  EntityConfig,
  PayoutWithBeneficiaryDetails,
} from './dto/types';
import { ExportPayoutLogsPdfFileDto } from './dto/export-payout-logs-pdf-file.dto';
import {
  buildPayoutLogsPdf,
  PayoutLogsPdfFile,
  toPayoutLogsPdfFile,
} from './payout-logs-pdf.builder';
import { OfframpService } from './offramp.service';
import { Queue } from 'bull';
import { InjectQueue } from '@nestjs/bull';
import { BQUEUE, CORE_MODULE, EVENTS, JOBS } from '../constants';
import { BeneficiaryService } from '../beneficiary/beneficiary.service';
import { GetPayoutLogsDto } from './dto/get-payout-logs.dto';
import {
  FSPOfframpDetails,
  FSPPayoutDetails,
  FSPManualPayoutDetails,
  ManualPayoutBatchTransferDto,
} from '../processors/types';
import { StellarTransferService } from '../stellar-transfer/stellar-transfer.service';
import { ListPayoutDto } from './dto/list-payout.dto';
import { OtpService } from '../otp/otp.service';
import { getOtpHash, verifyOtpHash } from '../utils/hash';
import {
  calculatePayoutStatus,
  countPayableMembers,
  isPayoutClosed,
  REDEEM_PAID_STATUSES,
  PayoutWithRelations,
  RedeemStatus,
} from '../utils/getBeneficiaryRedemStatus';
import { parseJsonField } from '../utils/parseJsonFields';
import { format } from 'date-fns';
import { AppService } from '../app/app.service';
import {
  getAllocations,
  getReturnAmounts,
} from '../allocation/allocation';
import { lastValueFrom } from 'rxjs';
import { getFormattedTimeDiff } from '../utils/date';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { ConfigService } from '@nestjs/config';
import { SettingsService } from '@rumsan/settings';
import { ethers } from 'ethers';
import { RedisService } from '../redis/redis.service';
import { StellarChainService } from '../chain';
import { ModuleRef } from '@nestjs/core';
import {
  ApprovalEvent,
  ApprovalsService,
} from '../approvals/approvals.service';

const paginate: PaginatorTypes.PaginateFunction = paginator({ perPage: 10 });

export const ONE_TOKEN_VALUE = 1;

const PAYOUT_CACHE_KEY_PREFIX = 'payout:progress:';

// Displayed total of a part-paid payout whose reservation has saved amounts
const sumPaidAmounts = (
  redeems: { status: string; amount?: number }[],
  paidStatus: string
) =>
  redeems.reduce(
    (sum, r) => (r.status === paidStatus ? sum + r.amount : sum),
    0
  ) * ONE_TOKEN_VALUE;

@Injectable()
export class PayoutsService {
  private readonly logger = new Logger(PayoutsService.name);

  constructor(
    @Inject(CORE_MODULE) private readonly client: ClientProxy,
    private prisma: PrismaService,
    @Inject(forwardRef(() => VendorsService))
    private vendorsService: VendorsService,
    private offrampService: OfframpService,
    private readonly stellarTransferService: StellarTransferService,
    private readonly eventEmitter: EventEmitter2,
    private configService: ConfigService,
    private appService: AppService,
    @Inject(forwardRef(() => BeneficiaryService))
    private readonly beneficiaryService: BeneficiaryService,
    private settingService: SettingsService,
    private readonly otpService: OtpService,
    @InjectQueue(BQUEUE.BATCH_TRANSFER)
    private readonly batchTransferQueue: Queue,
    private readonly redisService: RedisService,
    private readonly moduleRef: ModuleRef,
    private readonly approvalsService: ApprovalsService
  ) {}

  async sendOtp(email: string) {
    if (!email) {
      throw new RpcException({
        message: 'Email is required to send OTP',
        code: 'EMAIL_REQUIRED_TO_SEND_OTP',
      });
    }

    const defaultOpt = await this.prisma.otp.findUnique({ where: { email } });

    const isExistingValid =
      defaultOpt?.otp && defaultOpt.expiresAt > new Date();

    // if existing OTP is expired, purge it so we can issue a fresh one
    if (defaultOpt && !isExistingValid) {
      await this.prisma.otp.delete({ where: { email } });
    }

    const { otp } = await this.otpService.sendEmail(
      email,
      'Payout Trigger OTP',
      'Your OTP for triggering payout is:',
      isExistingValid ? defaultOpt.otp : undefined
    );

    // if otp is set in db and not expired, do not update otp, just resend the existing otp
    if (isExistingValid) {
      return { success: true, message: 'OTP sent successfully' };
    }

    const expiry = new Date(Date.now() + 50 * 60 * 1000); // OTP valid for 50 minutes
    const otpHash = getOtpHash(otp);
    await this.prisma.otp.create({
      data: {
        otpHash,
        otp,
        email,
        expiresAt: expiry,
        amount: 0,
      },
    });

    this.logger.log(`Payout OTP sent to email: ${email}`);
    return { success: true, message: 'OTP sent successfully' };
  }

  private async verifyOtp(email?: string, otp?: string) {
    if (!email || !otp) {
      throw new RpcException({
        message: 'Email and OTP are required',
        code: 'EMAIL_AND_OTP_REQUIRED',
      });
    }

    const otpRecord = await this.prisma.otp.findUnique({ where: { email } });
    if (!otpRecord) {
      throw new RpcException({
        message: 'OTP record not found',
        code: 'OTP_RECORD_NOT_FOUND',
      });
    }

    if (otpRecord.expiresAt < new Date()) {
      throw new RpcException({
        message: 'OTP has expired',
        code: 'OTP_EXPIRED',
      });
    }

    const isValid = await verifyOtpHash(otpRecord.otpHash, otp);
    if (!isValid) {
      throw new RpcException({ message: 'Invalid OTP', code: 'INVALID_OTP' });
    }

    // consume OTP so it cannot be reused
    await this.prisma.otp.delete({ where: { email } });
  }

  /**
   * Find payout stats
   * This is used to find the payout stats including counts by payout type
   * and isCompleted status.
   */
  async getPayoutStats(payload: any): Promise<PayoutStats> {
    try {
      const { startDate, endDate } = payload || {};
      const dateFilter =
        startDate || endDate
          ? {
              createdAt: {
                ...(startDate && { gte: new Date(startDate) }),
                ...(endDate && { lte: new Date(endDate) }),
              },
            }
          : {};

      const [fspCount, vendorCount, failed, success, beneficiaryRedeems] =
        await Promise.all([
          this.prisma.beneficiaryRedeem.count({
            where: {
              transactionType: 'FIAT_TRANSFER',
              status: 'FIAT_TRANSACTION_COMPLETED',
              ...dateFilter,
            },
          }),
          this.prisma.beneficiaryRedeem.count({
            where: {
              transactionType: 'VENDOR_REIMBURSEMENT',
              status: 'COMPLETED',
              ...dateFilter,
            },
          }),
          this.prisma.beneficiaryRedeem.count({
            where: {
              status: {
                in: [
                  'FAILED',
                  'FIAT_TRANSACTION_FAILED',
                  'TOKEN_TRANSACTION_FAILED',
                ],
              },
              ...dateFilter,
            },
          }),
          this.prisma.beneficiaryRedeem.count({
            where: {
              status: {
                in: ['COMPLETED', 'FIAT_TRANSACTION_COMPLETED'],
              },
              ...dateFilter,
            },
          }),
          this.prisma.beneficiaryRedeem.findMany({
            where: {
              transactionType: {
                in: ['FIAT_TRANSFER', 'VENDOR_REIMBURSEMENT'],
              },
              status: {
                in: ['COMPLETED', 'FIAT_TRANSACTION_COMPLETED'],
              },
              ...dateFilter,
            },
          }),
        ]);

      const uniqueWallets = new Set(
        beneficiaryRedeems.flatMap((b) => b.beneficiaryWalletAddress)
      );

      const totalBeneficiaries = uniqueWallets.size;

      const totalTokens = beneficiaryRedeems.reduce(
        (acc, redeem) => acc + redeem.amount,
        0
      );

      return {
        payoutOverview: {
          payoutTypes: {
            FSP: fspCount,
            VENDOR: vendorCount,
          },
          payoutStatus: {
            SUCCESS: success,
            FAILED: failed,
          },
        },
        payoutStats: {
          beneficiaries: totalBeneficiaries,
          totalCashDistribution: totalTokens * ONE_TOKEN_VALUE,
        },
      };
    } catch (error) {
      console.error('Failed to fetch payout stats:', error);
      throw new RpcException({
        message: 'Failed to fetch payout stats',
        code: 'FAILED_TO_FETCH_PAYOUT_STATS',
      });
    }
  }

  async create(
    payload: CreatePayoutDto,
    prismaService = this.prisma
  ): Promise<Payouts> {
    const { groupId, user, ...createPayoutDto } = payload;
    const projectName = await this.appService.getSettings({
      name: 'PROJECTINFO',
    });
    const projectId = this.configService.get('PROJECT_ID');

    try {
      this.logger.log(
        `Creating new payout for group: ${JSON.stringify(createPayoutDto)}`
      );

      const beneficiaryGroupTokens =
        await prismaService.beneficiaryGroupTokens.findFirst({
          where: { uuid: groupId },
          include: {
            beneficiaryGroup: {
              include: {
                beneficiaries: true,
              },
            },
          },
        });

      if (!beneficiaryGroupTokens) {
        throw new RpcException({
          message: `Beneficiary group tokens with UUID '${groupId}' not found`,
          code: 'PAYOUT_ERR_GROUP_TOKENS_NOT_FOUND',
          params: { groupId },
        });
      }

      this.validateGroupPurposeForPayoutType(
        beneficiaryGroupTokens.beneficiaryGroup.groupPurpose,
        createPayoutDto.type,
        groupId
      );

      const existingPayout = await prismaService.payouts.findFirst({
        where: {
          beneficiaryGroupToken: { uuid: groupId },
          status: { notIn: ['COMPLETED', 'REJECTED'] },
        },
      });

      if (existingPayout) {
        throw new RpcException({
          message: `Payout with groupId '${groupId}' already exists`,
          code: 'PAYOUT_ERR_GROUP_PAYOUT_EXISTS',
          params: { groupId },
        });
      }

      /*
       * FSP Payout is done by the Offramp service so
       * we need to check and store the payout processor id
       * it be either id for ConnectIPS, Khalti and so on
       */

      //TODO validate bankdetails of the beneficiary
      if (createPayoutDto.type === 'FSP') {
        if (!createPayoutDto.payoutProcessorId) {
          throw new RpcException({
            message: `Payout processor ID is required for FSP payout`,
            code: 'PAYOUT_ERR_PROCESSOR_ID_REQUIRED_FSP',
          });
        }
      } else {
        /*
         * Offline Payout is done by the vendor so
         * we need to check and store the payout processor id which is vendor id
         * If the 'type' is Vendor and mode is OFFLINE
         */
        if (createPayoutDto.mode === 'OFFLINE') {
          if (!createPayoutDto.payoutProcessorId) {
            throw new RpcException({
              message: `Payout processor ID is required for OFFLINE payout`,
              code: 'PAYOUT_ERR_PROCESSOR_ID_REQUIRED_OFFLINE',
            });
          }

          if (!isUUID(createPayoutDto.payoutProcessorId)) {
            throw new RpcException({
              message: `Payout processor ID is not a valid UUID`,
              code: 'PAYOUT_ERR_INVALID_PROCESSOR_ID',
            });
          }

          const vendor = await this.vendorsService.findOne(
            createPayoutDto.payoutProcessorId
          );

          if (!vendor) {
            throw new RpcException({
              message: `Vendor with ID '${createPayoutDto.payoutProcessorId}' not found`,
              code: 'PAYOUT_ERR_VENDOR_NOT_FOUND',
              params: { id: createPayoutDto.payoutProcessorId },
            });
          }
        }
      }

      const createWithApproval = async (tx: Prisma.TransactionClient) => {
        const payout = await tx.payouts.create({
          data: {
            type: createPayoutDto.type,
            mode: createPayoutDto.mode,
            // Default to NOT_STARTED if status not provided — prevents NULL in DB
            // which causes "N/A" on first load before syncPayoutStatus runs
            status: createPayoutDto.status || 'NOT_STARTED',
            extras: createPayoutDto.extras,
            payoutProcessorId: createPayoutDto.payoutProcessorId,
            beneficiaryGroupToken: {
              connect: { uuid: groupId },
            },
          },
        });
        const approval = await this.approvalsService.createRequest(
          { entityType: 'PAYOUT', entityUuid: payout.uuid, requestedBy: user },
          tx
        );
        return { payout, approval };
      };

      const { payout, approval } =
        prismaService === this.prisma
          ? await this.prisma.$transaction(createWithApproval)
          : await createWithApproval(prismaService);

      if (approval) {
        this.logger.log(
          `Payout ${payout.uuid} is waiting for approval (${approval.uuid}); not starting it yet`
        );
        await this.approvalsService.notifyCreated(approval);
      } else if (payout.type === 'VENDOR') {
        if (!beneficiaryGroupTokens.isDisbursed) {
          // Tokens aren't on beneficiary wallets yet (e.g. token + payout
          // created together). Creating redeems now would surface the payout
          // in the vendor app before redemption can succeed, so leave it
          // NOT_STARTED — onTokenDisbursed starts it once disbursement completes.
          this.logger.log(
            `Payout ${payout.uuid}: tokens for group token ${groupId} not disbursed yet — deferring vendor redeem creation until ${EVENTS.TOKEN_DISBURSED}`
          );
        } else {
          await this.queueVendorPayoutRedeems(payout, beneficiaryGroupTokens);
        }
      } else {
        if (createPayoutDto.payoutProcessorId === 'manual-bank-transfer') {
          this.logger.log(
            `Processing manual bank transfer payout for UUID: ${payout.uuid}`
          );

          await this.offrampService.addToManualPayoutQueue({
            payoutUUID: payout.uuid,
          });
        }
      }

      this.logger.log(`Successfully created payout with UUID: ${payout.uuid}`);
      this.eventEmitter.emit(EVENTS.NOTIFICATION.CREATE, {
        payload: {
          title: `Payout Created`,
          description: `Payout has been created by ${user?.name} in ${
            projectName.value['project_name'] || projectId
          } for ${beneficiaryGroupTokens.beneficiaryGroup.name}, with ${
            beneficiaryGroupTokens?.beneficiaryGroup.beneficiaries.length
          } beneficiaries with Rs ${
            beneficiaryGroupTokens.allocations
              ? `${
                  beneficiaryGroupTokens.numberOfTokens * ONE_TOKEN_VALUE
                } in total`
              : `${
                  (beneficiaryGroupTokens?.numberOfTokens * ONE_TOKEN_VALUE) /
                  beneficiaryGroupTokens?.beneficiaryGroup.beneficiaries.length
                } each`
          }`,
          group: 'Payout',
          projectId: projectId,
          notify: true,
        },
      });
      return payout;
    } catch (error: any) {
      this.logger.error(
        `Failed to create payout: ${error.message}`,
        error.stack
      );
      if (error instanceof RpcException) throw error;
      throw new RpcException(error.message);
    }
  }

  /**
   * Queues the vendor job that creates the beneficiary redeems for a VENDOR
   * payout (OFFLINE: sends OTPs + creates redeems; ONLINE: creates redeems).
   * The job looks the reservation up by its uuid, so it works regardless of
   * the token's disbursement status.
   */
  private async queueVendorPayoutRedeems(
    payout: Pick<Payouts, 'uuid' | 'mode'>,
    groupToken: { uuid: string; groupId: string; numberOfTokens: number }
  ) {
    const jobPayload = {
      beneficiaryGroupUuid: groupToken.groupId,
      amount: String(groupToken.numberOfTokens),
      beneficiaryGroupTokenUuid: groupToken.uuid,
    };

    if (payout.mode === 'OFFLINE') {
      await this.vendorsService.processVendorOfflinePayout(jobPayload);
    } else {
      await this.vendorsService.processVendorOnlinePayout(jobPayload);
    }
  }

  /**
   * Starts VENDOR payouts that were created before their tokens were
   * disbursed (create() leaves them NOT_STARTED with no redeems). Payouts
   * created after disbursement already got their redeems in create().
   */
  @OnEvent(EVENTS.TOKEN_DISBURSED)
  async onTokenDisbursed(payload: { groupUuid: string }) {
    const groupUuid = payload?.groupUuid;
    if (!groupUuid) return;

    try {
      // The reservation that was just disbursed is the group's latest disbursed one.
      const groupToken = await this.prisma.beneficiaryGroupTokens.findFirst({
        where: { groupId: groupUuid, isDisbursed: true },
        orderBy: { createdAt: 'desc' },
        include: { payout: true },
      });

      const payout = groupToken?.payout;
      if (!payout || payout.type !== 'VENDOR') return;

      if (isPayoutClosed(payout.extras)) {
        this.logger.log(
          `[onTokenDisbursed] payout ${payout.uuid} is cancelled or rejected — not starting`
        );
        return;
      }

      if (await this.approvalsService.isBlocked('PAYOUT', payout.uuid)) {
        this.logger.log(
          `[onTokenDisbursed] payout ${payout.uuid} is waiting for approval — not starting`
        );
        return;
      }

      if (
        !(await this.approvalsService.claimExecution('PAYOUT', payout.uuid))
      ) {
        this.logger.log(
          `[onTokenDisbursed] payout ${payout.uuid} approved run already taken — skipping`
        );
        return;
      }

      try {
        await this.startVendorPayout(payout, groupToken, '[onTokenDisbursed]');
      } catch (error) {
        await this.approvalsService.releaseExecution(
          'PAYOUT',
          payout.uuid,
          error
        );
        throw error;
      }
    } catch (error: any) {
      this.logger.error(
        `[onTokenDisbursed] failed to start vendor payout for group ${groupUuid}: ${error.message}`,
        error.stack
      );
    }
  }

  @OnEvent(EVENTS.APPROVAL.COMPLETED)
  async onApprovalCompleted(event: ApprovalEvent): Promise<void> {
    if (event?.entityType !== 'PAYOUT') return;
    const uuid = event.entityUuid;

    try {
      const payout = await this.prisma.payouts.findUnique({
        where: { uuid },
        include: { beneficiaryGroupToken: true },
      });
      if (!payout || isPayoutClosed(payout.extras)) {
        this.logger.warn(
          `[onApprovalCompleted] payout ${uuid} is missing, cancelled or rejected — not starting`
        );
        return;
      }

      const groupToken = payout.beneficiaryGroupToken;
      const isManual = payout.payoutProcessorId === 'manual-bank-transfer';
      if (payout.type === 'VENDOR' ? !groupToken?.isDisbursed : !isManual) {
        this.logger.log(
          `[onApprovalCompleted] payout ${uuid} approved; it starts ${
            payout.type === 'VENDOR'
              ? 'once its tokens are disbursed'
              : 'when it is triggered'
          }`
        );
        return;
      }

      if (!(await this.approvalsService.claimExecution('PAYOUT', uuid))) return;

      try {
        if (payout.type === 'VENDOR') {
          await this.startVendorPayout(
            payout,
            groupToken,
            '[onApprovalCompleted]'
          );
        } else {
          await this.offrampService.addToManualPayoutQueue({
            payoutUUID: uuid,
          });
        }
      } catch (error) {
        await this.approvalsService.releaseExecution('PAYOUT', uuid, error);
        return;
      }

      this.logger.log(`[onApprovalCompleted] approved payout ${uuid} started`);
    } catch (error: any) {
      this.logger.error(
        `[onApprovalCompleted] failed to start approved payout ${uuid}: ${error?.message}`,
        error?.stack
      );
    }
  }

  @OnEvent(EVENTS.APPROVAL.REJECTED)
  async onApprovalRejected(event: ApprovalEvent): Promise<void> {
    if (event?.entityType !== 'PAYOUT') return;

    try {
      const payout = await this.prisma.payouts.findUnique({
        where: { uuid: event.entityUuid },
      });
      if (!payout) return;

      await this.prisma.payouts.update({
        where: { uuid: payout.uuid },
        data: {
          status: 'REJECTED',
          extras: {
            ...((payout.extras as object) ?? {}),
            rejectedBy: event.decidedByEmail || 'unknown',
            rejectedReason: event.reason,
          },
        },
      });
      this.logger.log(
        `[onApprovalRejected] payout ${payout.uuid} rejected during approval: ${event.reason}`
      );
    } catch (error: any) {
      this.logger.error(
        `[onApprovalRejected] failed to mark payout ${event.entityUuid} rejected: ${error?.message}`,
        error?.stack
      );
    }
  }

  /**
   * Moves a NOT_STARTED vendor payout to PENDING and queues its redeem job.
   * Atomic claim: only a NOT_STARTED payout with no redeems moves to
   * PENDING, and only one caller can win it, so redeems are never created
   * twice (duplicate events, or create() already having queued them).
   */
  private async startVendorPayout(
    payout: Pick<Payouts, 'uuid' | 'mode' | 'status'>,
    groupToken: { uuid: string; groupId: string; numberOfTokens: number },
    tag: string
  ): Promise<void> {
    const { count } = await this.prisma.payouts.updateMany({
      where: {
        uuid: payout.uuid,
        OR: [{ status: 'NOT_STARTED' }, { status: null }],
        beneficiaryRedeem: { none: {} },
      },
      data: { status: 'PENDING' },
    });

    if (count !== 1) {
      this.logger.log(
        `${tag} payout ${payout.uuid} already started (status ${payout.status}) — skipping`
      );
      return;
    }

    try {
      await this.queueVendorPayoutRedeems(payout, groupToken);
    } catch (error) {
      // Release the claim so the payout isn't stuck PENDING without redeems.
      await this.prisma.payouts.update({
        where: { uuid: payout.uuid },
        data: { status: 'NOT_STARTED' },
      });
      throw error;
    }

    this.logger.log(
      `${tag} group ${groupToken.groupId}: payout ${payout.uuid} (${payout.mode}) moved to PENDING, vendor redeem job queued`
    );
  }

  /**
   * Validates that a beneficiary group's purpose is compatible with the payout type.
   * GENERAL purpose groups can only receive VENDOR payouts.
   */
  private validateGroupPurposeForPayoutType(
    groupPurpose: GroupPurpose | null,
    payoutType: PayoutType,
    groupId: string
  ): void {
    if (
      groupPurpose === GroupPurpose.GENERAL &&
      payoutType !== PayoutType.VENDOR
    ) {
      this.logger.warn(
        `Group purpose GENERAL not allowed for group: ${groupId} with payout type: ${payoutType}`
      );
      throw new RpcException({
        message: `Group purpose GENERAL is only allowed for VENDOR payouts. Received payout type: ${payoutType}.`,
        code: 'GROUP_PURPOSE_GENERAL_ONLY_FOR_VENDOR_PAYOUTS',
        params: { payoutType },
      });
    }
  }

  async getFSPManualPayoutDetails(payoutUUID: string) {
    const BeneficiaryPayoutDetails = await this.fetchBeneficiaryPayoutDetails(
      payoutUUID
    );

    const manualPayoutDetails: FSPManualPayoutDetails[] =
      BeneficiaryPayoutDetails.map((beneficiary) => ({
        amount: beneficiary.amount,
        beneficiaryWalletAddress: beneficiary.walletAddress,
        beneficiaryBankDetails: beneficiary.bankDetails,
        payoutUUID: payoutUUID,
        payoutProcessorId: 'manual-bank-transfer',
        beneficiaryPhoneNumber: beneficiary.phoneNumber,
      }));

    return manualPayoutDetails;
  }

  async findAll(
    payload: ListPayoutDto
  ): Promise<PaginatedResult<Omit<PayoutWithRelations, 'beneficiaryRedeem'>>> {
    try {
      const { page, perPage, groupName, payoutType, startDate, endDate } =
        payload;

      this.logger.log('Fetching all payouts');
      const where: Prisma.PayoutsWhereInput = {
        ...(groupName && {
          beneficiaryGroupToken: {
            beneficiaryGroup: {
              name: {
                contains: groupName,
                mode: 'insensitive',
              },
            },
          },
        }),
        ...(payoutType &&
          Object.values(PayoutType).includes(payoutType as PayoutType) && {
            type: payoutType as PayoutType,
          }),
        ...(startDate || endDate
          ? {
              createdAt: {
                ...(startDate && { gte: new Date(startDate) }),
                ...(endDate && { lte: new Date(endDate) }),
              },
            }
          : {}),
      };

      const query: Prisma.PayoutsFindManyArgs = {
        where,
        include: {
          beneficiaryGroupToken: {
            select: {
              uuid: true,
              status: true,
              numberOfTokens: true,
              allocations: true,
              isDisbursed: true,
              createdBy: true,
              beneficiaryGroup: {
                select: {
                  name: true,
                  tokensReserved: {
                    select: {
                      numberOfTokens: true,
                      allocations: true,
                      isDisbursed: true,
                      payoutId: true,
                      id: true,
                      uuid: true,
                      title: true,
                      status: true,
                      groupId: true,
                      createdBy: true,
                      createdAt: true,
                      updatedAt: true,
                    },
                  },
                  groupPurpose: true,
                  id: true,
                  uuid: true,
                  beneficiaries: { select: { beneficiaryId: true } },
                  _count: {
                    select: { beneficiaries: true },
                  },
                },
              },
            },
          },
          beneficiaryRedeem: {
            select: { status: true, amount: true },
          },
        },
        orderBy: { createdAt: 'desc' },
      };

      const result = await paginate(this.prisma.payouts, query, {
        page: page,
        perPage: perPage,
      });

      const enrichedData = await Promise.all(
        result.data.map(async (eachPayout: PayoutWithRelations) => {
          const { beneficiaryRedeem, ...rest } = eachPayout;

          if (!eachPayout.beneficiaryGroupToken) {
            this.logger.warn(
              `[findAll] payout=${eachPayout.uuid} has no beneficiaryGroupToken, skipping amount calculation`
            );
            return { ...rest, totalSuccessAmount: 0 };
          }

          //  Skip calculation if already completed
          if (eachPayout.status === 'COMPLETED') {
            return {
              ...rest,
              totalSuccessAmount:
                eachPayout.beneficiaryGroupToken.numberOfTokens *
                ONE_TOKEN_VALUE,
            };
          }

          const { allocations } = eachPayout.beneficiaryGroupToken;
          const cacheKey = `${PAYOUT_CACHE_KEY_PREFIX}${eachPayout.uuid}`;
          // The progress cache adds failed transfers too, so with saved
          // amounts the total always comes from the redeems.
          const cached = allocations
            ? null
            : await this.redisService.get<{
                completedCount: number;
                totalBeneficiaries: number;
                totalSuccessAmount: number;
                status: string;
              }>(cacheKey);

          if (cached) {
            this.logger.debug(
              `[findAll] payout=${eachPayout.uuid} served from cache: ${cached.completedCount}/${cached.totalBeneficiaries}`
            );
            return { ...rest, totalSuccessAmount: cached.totalSuccessAmount };
          }

          const calculatedStatus = calculatePayoutStatus(eachPayout);
          await this.syncPayoutStatus(eachPayout, calculatedStatus);

          let totalSuccessAmount = 0;
          const beneficiariesCount =
            eachPayout.beneficiaryGroupToken.beneficiaryGroup._count
              .beneficiaries;

          if (calculatedStatus === 'COMPLETED') {
            totalSuccessAmount =
              eachPayout.beneficiaryGroupToken.numberOfTokens * ONE_TOKEN_VALUE;
          } else if (allocations) {
            totalSuccessAmount = sumPaidAmounts(
              beneficiaryRedeem,
              eachPayout.type === 'FSP'
                ? 'FIAT_TRANSACTION_COMPLETED'
                : 'COMPLETED'
            );
          } else if (eachPayout.type === 'FSP') {
            const successRequests = eachPayout.beneficiaryRedeem.filter(
              (redeem) => redeem.status === 'FIAT_TRANSACTION_COMPLETED'
            );

            const eachBeneficiaryTokenCount = beneficiariesCount
              ? eachPayout.beneficiaryGroupToken.numberOfTokens /
                beneficiariesCount
              : 0;

            totalSuccessAmount =
              successRequests.length *
              ONE_TOKEN_VALUE *
              eachBeneficiaryTokenCount;
          } else {
            const successRequests = eachPayout.beneficiaryRedeem.filter(
              (redeem) => redeem.status === 'COMPLETED'
            );

            const eachBeneficiaryTokenCount = beneficiariesCount
              ? eachPayout.beneficiaryGroupToken.numberOfTokens /
                beneficiariesCount
              : 0;

            totalSuccessAmount =
              successRequests.length *
              ONE_TOKEN_VALUE *
              eachBeneficiaryTokenCount;
          }

          return {
            ...rest,
            totalSuccessAmount,
          };
        })
      );

      // member ids were loaded for counting only
      enrichedData.forEach((payout: any) => {
        delete payout.beneficiaryGroupToken?.beneficiaryGroup?.beneficiaries;
      });

      this.logger.log(
        `Successfully fetched and synced ${enrichedData.length} payouts`
      );

      return {
        ...result,
        data: enrichedData,
      };
    } catch (error: any) {
      this.logger.error(
        `Failed to fetch payouts: ${error.message}`,
        error.stack
      );
      throw error;
    }
  }

  /**
   * Re-evaluates a payout's status right after a beneficiaryRedeem write and
   * persists it (with the completion gap snapshot) if it just became COMPLETED.
   * Call this from processors immediately after updating a redeem's status,
   * instead of relying on a later findOne/findAll read to discover completion.
   *
   * @param payoutUuid - The UUID of the payout to re-check
   */
  async checkAndCompletePayout(payoutUuid: string): Promise<void> {
    const payout = await this.prisma.payouts.findUnique({
      where: { uuid: payoutUuid },
      include: {
        beneficiaryRedeem: { select: { status: true } },
        beneficiaryGroupToken: {
          select: {
            uuid: true,
            status: true,
            numberOfTokens: true,
            allocations: true,
            isDisbursed: true,
            createdBy: true,
            beneficiaryGroup: {
              select: {
                beneficiaries: { select: { beneficiaryId: true } },
                _count: { select: { beneficiaries: true } },
              },
            },
          },
        },
      },
    });

    if (!payout) {
      this.logger.warn(
        `[checkAndCompletePayout] payout not found: ${payoutUuid}`
      );
      return;
    }

    // Cancelled and rejected payouts are terminal — see syncPayoutStatus guard.
    if (isPayoutClosed(payout.extras)) {
      return;
    }

    const calculatedStatus = calculatePayoutStatus(
      payout as PayoutWithRelations
    );
    // refreshGap: a partially completed payout keeps getting redeems after
    // its status flips, so re-snapshot the gap on every redeem write.
    await this.syncPayoutStatus(
      payout as PayoutWithRelations,
      calculatedStatus,
      true
    );
  }

  //  Sync payout status in DB if changed, and update object
  async syncPayoutStatus(
    payout: PayoutWithRelations,
    newStatus: RedeemStatus,
    refreshGap = false
  ): Promise<void> {
    // Cancelled payouts (extras.cancelledBy) and payouts rejected during
    // approval (extras.rejectedBy) are terminal. Never auto-recompute them —
    // lingering queued jobs may still fail afterwards and would otherwise
    // flip COMPLETED back to FAILED, or REJECTED back to NOT_STARTED.
    if (isPayoutClosed(payout.extras)) {
      return;
    }
    // any paid beneficiary is enough; status can still be PENDING while the
    // rest of the group is in flight
    const hasPaidRedeems = payout.beneficiaryRedeem.some((r) =>
      REDEEM_PAID_STATUSES.includes(r.status)
    );

    if (payout.status !== newStatus) {
      await this.prisma.payouts.update({
        where: { uuid: payout.uuid },
        data: { status: newStatus },
      });
      payout.status = newStatus;
    } else if (!refreshGap) {
      return;
    }

    // ponytail: snapshot the gap as soon as any beneficiary is paid (not only
    // on full completion, so one failure still yields a gap), since the
    // activation phase can be reverted+reactivated later and lose its
    // original activatedAt, making later recalculation wrong/negative.
    if (hasPaidRedeems) this.scheduleGapSnapshot(payout.uuid);
  }

  // payoutUuid -> "another redeem landed while computing, run again"
  private gapSnapshotInFlight = new Map<string, boolean>();

  /**
   * Fire-and-forget gap snapshot so redeem processors / API reads never wait
   * on the phases RPC. Coalesced per payout: a burst of redeem writes runs at
   * most one computation at a time plus one trailing rerun.
   * ponytail: in-memory per process; multiple instances may each run one, harmless.
   */
  private scheduleGapSnapshot(payoutUuid: string): void {
    if (this.gapSnapshotInFlight.has(payoutUuid)) {
      this.gapSnapshotInFlight.set(payoutUuid, true);
      return;
    }
    this.gapSnapshotInFlight.set(payoutUuid, false);

    setImmediate(async () => {
      try {
        do {
          this.gapSnapshotInFlight.set(payoutUuid, false);
          await this.snapshotGaps(payoutUuid);
        } while (this.gapSnapshotInFlight.get(payoutUuid));
      } catch (error) {
        this.logger.error(
          `[scheduleGapSnapshot] failed for payout ${payoutUuid}: ${error.message}`,
          error.stack
        );
      } finally {
        this.gapSnapshotInFlight.delete(payoutUuid);
      }
    });
  }

  private async snapshotGaps(payoutUuid: string): Promise<void> {
    const payout = await this.prisma.payouts.findUnique({
      where: { uuid: payoutUuid },
      select: { uuid: true, type: true, extras: true },
    });
    if (!payout) return;

    // ponytail: freeze activation time on the payout at first snapshot. Later
    // snapshots reuse it, so no phases RPC per redeem, and a revert or
    // reactivation of the phase can no longer shift or negate this payout's gap.
    const frozenActivatedAt = (payout.extras as { payoutActivatedAt?: string })
      ?.payoutActivatedAt;
    const payoutActivatedAt =
      frozenActivatedAt ?? (await this.resolveActivationTime());

    const gaps: {
      payoutGap?: string;
      group_gap?: string;
      payoutActivatedAt?: string;
    } = {};
    const payoutGap = await this.calculatePayoutCompletionGap(
      payoutUuid,
      payoutActivatedAt
    );
    // never store N/A: findOne would return it instead of retrying the lookup.
    // Only freeze a timestamp that produced a valid gap.
    if (payoutGap !== 'N/A') {
      gaps.payoutGap = payoutGap;
      if (!frozenActivatedAt) gaps.payoutActivatedAt = payoutActivatedAt;
    }

    // group_gap: time from triggerPayout call to last paid beneficiary, FSP only.
    if (payout.type === 'FSP') {
      const groupGap = await this.calculateGroupGap(payout);
      if (groupGap) gaps.group_gap = groupGap;
    }

    if (!Object.keys(gaps).length) return;

    // jsonb merge in SQL: single-row atomic write, doesn't clobber extras keys
    // written concurrently by other flows (e.g. skippedAt).
    await this.prisma.$executeRaw`
      UPDATE tbl_beneficiaries_groups_payouts
      SET extras = COALESCE(extras, '{}'::jsonb) || ${JSON.stringify(
        gaps
      )}::jsonb
      WHERE uuid = ${payoutUuid}`;
  }

  /**
   * Find one payout
   * This is used to find one payout by UUID
   *
   * @param uuid - The UUID of the payout
   * @returns { Payouts & { beneficiaryGroupToken?: { numberOfTokens?: number; beneficiaryGroup?: { beneficiaries?: any[]; name?:string }; }; } } - The payout
   */
  async findOne(uuid: string): Promise<
    Payouts & {
      beneficiaryGroupToken?: {
        numberOfTokens?: number;
        isDisbursed?: boolean;
        info?: any;
        beneficiaryGroup?: {
          beneficiaries?: any[];
          name?: string;
        };
      };
      beneficiaryRedeem?: BeneficiaryRedeem[];
      isCompleted?: boolean;
      hasFailedPayoutRequests?: boolean;
      isPayoutTriggered?: boolean;
      totalSuccessRequests?: number;
      payoutGap?: string;
      groupGap?: string;
      totalSuccessAmount?: number;
      totalFailedPayoutRequests?: number;
    }
  > {
    try {
      this.logger.log(`Fetching payout with UUID: '${uuid}'`);

      const payout = await this.prisma.payouts.findUnique({
        where: { uuid },
        include: {
          beneficiaryRedeem: true,
          beneficiaryGroupToken: {
            include: {
              beneficiaryGroup: {
                include: {
                  beneficiaries: {
                    include: {
                      beneficiary: {
                        select: {
                          uuid: true,
                          walletAddress: true,
                          extras: true,
                          phone: true,
                        },
                      },
                    },
                  },

                  _count: {
                    select: {
                      beneficiaries: true,
                    },
                  },
                },
              },
            },
          },
        },
      });

      if (!payout) {
        this.logger.warn(`Payout not found with UUID: '${uuid}'`);
        throw new RpcException({
          message: `Payout with UUID '${uuid}' not found`,
          code: 'PAYOUT_ERR_NOT_FOUND',
          params: { uuid },
        });
      }
      const calculatedStatus = calculatePayoutStatus(payout);
      await this.syncPayoutStatus(payout, calculatedStatus);
      const failedPayoutRequests =
        await this.beneficiaryService.getFailedBeneficiaryRedeemByPayoutUUID(
          uuid
        );

      const totalFailedPayoutRequests = failedPayoutRequests.reduce(
        (acc, curr) => acc + curr.count,
        0
      );

      const isCompleted = await this.getPayoutCompletedStatus(payout);
      const isPayoutTriggered = payout.beneficiaryRedeem.length > 0;
      const eachBenfTokenCount = isPayoutTriggered
        ? payout.beneficiaryGroupToken.numberOfTokens /
          payout.beneficiaryGroupToken.beneficiaryGroup._count.beneficiaries
        : 0;

      let totalSuccessRequests = 0;
      if (isPayoutTriggered) {
        if (isCompleted) {
          totalSuccessRequests =
            countPayableMembers(payout) ??
            payout.beneficiaryGroupToken.beneficiaryGroup._count.beneficiaries;
        } else {
          const count =
            payout.type === 'FSP'
              ? payout.beneficiaryRedeem.reduce((acc, curr) => {
                  if (curr.status === 'FIAT_TRANSACTION_COMPLETED') {
                    acc++;
                  }
                  return acc;
                }, 0)
              : payout.beneficiaryRedeem.reduce((acc, curr) => {
                  if (curr.status === 'COMPLETED') {
                    acc++;
                  }
                  return acc;
                }, 0);

          if (count < 1) {
            totalSuccessRequests = 0;
          } else {
            totalSuccessRequests = count;
          }
        }
      }

      let payoutGap = 'N/A';
      let groupGap = 'N/A';

      if (
        payout.beneficiaryRedeem.some((r) =>
          REDEEM_PAID_STATUSES.includes(r.status)
        )
      ) {
        const storedGap = (payout.extras as { payoutGap?: string })?.payoutGap;

        // backfill for payouts completed before the gap started getting
        // stored on completion
        payoutGap =
          storedGap ??
          (await this.calculatePayoutCompletionGap(
            uuid,
            (payout.extras as { payoutActivatedAt?: string })
              ?.payoutActivatedAt ?? (await this.resolveActivationTime())
          ));

        // same as payoutGap: stored snapshot, else compute (FSP only)
        if (payout.type === 'FSP') {
          groupGap =
            (payout.extras as { group_gap?: string })?.group_gap ??
            (await this.calculateGroupGap(payout)) ??
            'N/A';
        }
      }

      return {
        ...payout,
        hasFailedPayoutRequests:
          payout.type === 'VENDOR' ? false : totalFailedPayoutRequests > 0,
        // a completed payout shows the reserved total either way
        totalSuccessAmount: !payout.beneficiaryGroupToken?.allocations
          ? totalSuccessRequests * ONE_TOKEN_VALUE * eachBenfTokenCount
          : isCompleted
          ? payout.beneficiaryGroupToken.numberOfTokens * ONE_TOKEN_VALUE
          : sumPaidAmounts(
              payout.beneficiaryRedeem,
              payout.type === 'FSP' ? 'FIAT_TRANSACTION_COMPLETED' : 'COMPLETED'
            ),
        totalSuccessRequests,
        totalFailedPayoutRequests,
        payoutGap,
        groupGap,
        isCompleted,
        isPayoutTriggered,
      };
    } catch (error) {
      this.logger.error(
        `Failed to fetch payout: ${error.message}`,
        error.stack
      );
      if (error instanceof RpcException) throw error;
      throw new RpcException(error.message);
    }
  }

  async getOne(uuid: string): Promise<any> {
    try {
      const { beneficiaryRedeem, beneficiaryGroupToken, ...rest } =
        await this.findOne(uuid);
      const {
        beneficiaryGroup: { beneficiaries, ...otherData },
        ...tokenData
      } = beneficiaryGroupToken;

      delete tokenData.info;

      const totalSkipOtp = (beneficiaryRedeem ?? []).filter(
        (redeem) => (redeem.info as Record<string, any>)?.otpSkip === true
      ).length;

      return {
        ...rest,
        totalSkipOtp,
        beneficiaryGroupToken: {
          ...tokenData,
          beneficiaryGroup: {
            ...otherData,
          },
        },
      };
    } catch (error) {
      this.logger.error(
        `Failed to fetch payout: ${error.message}`,
        error.stack
      );
      if (error instanceof RpcException) throw error;
      throw new RpcException(error.message);
    }
  }

  async getPayoutCompletedStatus(
    payout: Payouts & {
      beneficiaryRedeem: BeneficiaryRedeem[];
      beneficiaryGroupToken?: {
        numberOfTokens?: number;
        beneficiaryGroup?: {
          beneficiaries?: any[];
        };
      };
    }
  ): Promise<boolean> {
    const extras = payout.extras as { paymentProviderType?: string } | null;
    const memberCount =
      countPayableMembers(payout) ??
      payout.beneficiaryGroupToken?.beneficiaryGroup?.beneficiaries?.length;
    if (
      payout.type === 'VENDOR' ||
      (payout.type === 'FSP' &&
        extras?.paymentProviderType === 'manual_bank_transfer')
    ) {
      return (
        payout.beneficiaryRedeem.length > 0 &&
        payout.beneficiaryRedeem.length === memberCount &&
        payout.beneficiaryRedeem.every((r) => r.isCompleted)
      );
    }

    return (
      payout.beneficiaryRedeem.length > 0 &&
      payout.beneficiaryRedeem.length === memberCount * 2 &&
      payout.beneficiaryRedeem.every((r) => r.isCompleted)
    );
  }

  async update(
    uuid: string,
    updatePayoutDto: UpdatePayoutDto
  ): Promise<Payouts> {
    try {
      this.logger.log(`Updating payout with UUID: '${uuid}'`);

      const existingPayout = await this.prisma.payouts.findUnique({
        where: { uuid },
      });

      if (!existingPayout) {
        this.logger.warn(`Payout not found with UUID: ${uuid}`);
        throw new RpcException({
          message: `Payout with UUID '${uuid}' not found`,
          code: 'PAYOUT_ERR_NOT_FOUND',
          params: { uuid },
        });
      }

      const approval = await this.approvalsService.findLive('PAYOUT', uuid);
      if (approval?.status === 'PENDING') {
        throw new RpcException({
          message:
            'A payout cannot be changed while it is waiting for approval',
          code: 'PAYOUT_ERR_APPROVAL_PENDING',
          params: { uuid },
        });
      }

      const updatedPayout = await this.prisma.payouts.update({
        where: { uuid },
        data: updatePayoutDto,
      });

      this.logger.log(`Successfully updated payout with UUID: '${uuid}'`);
      return updatedPayout;
    } catch (error) {
      this.logger.error(
        `Failed to update payout: ${error.message}`,
        error.stack
      );
      if (error instanceof RpcException) throw error;
      throw new RpcException(error.message);
    }
  }

  // fetch addresses
  async fetchBeneficiaryPayoutDetails(
    uuid: string
  ): Promise<BeneficiaryPayoutDetails[]> {
    this.logger.log(
      `Fetching beneficiary wallet addresses for payout with UUID: '${uuid}'`
    );

    const payout = await this.findOne(uuid);

    if (!payout.beneficiaryGroupToken?.beneficiaryGroup?.beneficiaries) {
      this.logger.warn(
        `No beneficiaries found for payout with UUID: '${uuid}'`
      );
      return [];
    }

    //   "bank_name": "0401",
    // "bank_ac_name": "Ankit Neupane",
    // "bank_ac_number": "08110017501011"
    const numberOfTokensToTransfer =
      payout.beneficiaryGroupToken.numberOfTokens /
      payout.beneficiaryGroupToken.beneficiaryGroup.beneficiaries.length;
    const { allocations } = payout.beneficiaryGroupToken as {
      allocations?: unknown;
    };
    const saved = getAllocations(
      payout.beneficiaryGroupToken as { numberOfTokens: number },
      payout.beneficiaryGroupToken.beneficiaryGroup.beneficiaries.map(
        (b) => b.beneficiaryId
      )
    );

    // Extract the wallet addresses and bank-details from each beneficiary
    const BeneficiaryPayoutDetails =
      payout.beneficiaryGroupToken.beneficiaryGroup.beneficiaries
        .map((benfToGroup) => {
          return {
            amount: allocations
              ? saved.get(benfToGroup.beneficiaryId)
              : numberOfTokensToTransfer,
            walletAddress: benfToGroup.beneficiary?.walletAddress,
            phoneNumber:
              benfToGroup.beneficiary?.phone ||
              benfToGroup.beneficiary?.extras?.phone,
            bankDetails: {
              accountName: benfToGroup.beneficiary?.extras?.bank_ac_name || '',
              accountNumber:
                benfToGroup.beneficiary?.extras?.bank_ac_number || '',
              bankName: benfToGroup.beneficiary?.extras?.bank_name || '',
            },
          };
        })
        .filter((address) => address.walletAddress); // Filter out any undefined or null addresses
    // Check if any wallet addresses are null or undefined after filtering
    if (
      BeneficiaryPayoutDetails.length !==
      payout.beneficiaryGroupToken.beneficiaryGroup.beneficiaries.length
    ) {
      this.logger.error(
        `Some beneficiaries have null or undefined wallet addresses for payout with UUID: '${uuid}'`
      );
      throw new RpcException({
        message: 'Some beneficiaries have missing wallet addresses',
        code: 'PAYOUT_ERR_MISSING_WALLET_ADDRESSES',
      });
    }

    // Someone who joined after the reservation has no saved amount: don't queue
    // a zero transfer for them.
    const payable = allocations
      ? BeneficiaryPayoutDetails.filter((b) => b.amount > 0)
      : BeneficiaryPayoutDetails;

    this.logger.log(
      `Successfully fetched ${payable.length} wallet addresses for payout with UUID: '${uuid}'`
    );
    return payable;
  }

  /**
   * Fetches beneficiaries with incomplete redeems for a specific payout
   * and formats them in the same structure as fetchBeneficiaryPayoutDetails
   */
  private async fetchBeneficiariesWithIncompleteRedeems(
    payoutUUID: string,
    payout: PayoutWithBeneficiaryDetails
  ): Promise<BeneficiaryPayoutDetails[]> {
    this.logger.log(
      `Fetching beneficiaries with incomplete redeems for payout UUID: '${payoutUUID}'`
    );

    // Fetch beneficiaries who have incomplete redeems for this payout
    const beneficiariesWithIncompleteRedeems =
      await this.prisma.beneficiary.findMany({
        where: {
          BeneficiaryRedeem: {
            some: {
              transactionType: 'FIAT_TRANSFER',
              payoutId: payoutUUID,
              isCompleted: false,
            },
          },
        },
        include: {
          BeneficiaryRedeem: {
            where: {
              transactionType: 'FIAT_TRANSFER',
              payoutId: payoutUUID,
              isCompleted: false,
            },
          },
        },
      });

    if (beneficiariesWithIncompleteRedeems.length === 0) {
      this.logger.warn(
        `No beneficiaries with incomplete redeems found for payout UUID: '${payoutUUID}'`
      );
      return [];
    }

    // Calculate token amount per beneficiary
    const totalBeneficiariesInGroup =
      payout.beneficiaryGroupToken.beneficiaryGroup.beneficiaries.length;
    const numberOfTokensToTransfer =
      totalBeneficiariesInGroup > 0
        ? payout.beneficiaryGroupToken.numberOfTokens /
          totalBeneficiariesInGroup
        : 0;

    const { allocations } = payout.beneficiaryGroupToken;
    // keyed by who has an open redeem, so someone who has since left the group
    // keeps their saved amount
    const saved = getAllocations(
      payout.beneficiaryGroupToken,
      beneficiariesWithIncompleteRedeems.map((b) => b.uuid)
    );

    // Format beneficiaries to match BeneficiaryPayoutDetails structure
    const formattedBeneficiaries: BeneficiaryPayoutDetails[] =
      beneficiariesWithIncompleteRedeems
        .map((beneficiary) => {
          if (!beneficiary.walletAddress) {
            return null;
          }

          return {
            // without saved amounts, keep the equal share even for someone
            // who has since left the group
            amount: allocations
              ? saved.get(beneficiary.uuid)
              : numberOfTokensToTransfer,
            walletAddress: beneficiary.walletAddress,
            phoneNumber:
              beneficiary.phone ||
              structuredClone<any>(beneficiary.extras)?.phone ||
              '',
            bankDetails: {
              accountName:
                structuredClone<any>(beneficiary.extras)?.bank_ac_name || '',
              accountNumber:
                structuredClone<any>(beneficiary.extras)?.bank_ac_number || '',
              bankName:
                structuredClone<any>(beneficiary.extras)?.bank_name || '',
            },
          };
        })
        .filter(
          (beneficiary): beneficiary is BeneficiaryPayoutDetails =>
            beneficiary !== null
        );

    // Check if any wallet addresses were filtered out
    if (
      formattedBeneficiaries.length !==
      beneficiariesWithIncompleteRedeems.length
    ) {
      this.logger.warn(
        `Some beneficiaries have null or undefined wallet addresses for payout UUID: '${payoutUUID}'. ` +
          `Expected: ${beneficiariesWithIncompleteRedeems.length}, Got: ${formattedBeneficiaries.length}`
      );
    }

    this.logger.log(
      `Successfully fetched and formatted ${formattedBeneficiaries.length} beneficiaries with incomplete redeems ` +
        `for payout UUID: '${payoutUUID}'`
    );

    return formattedBeneficiaries;
  }

  async getPaymentProvider(): Promise<IPaymentProvider[]> {
    return this.offrampService.getPaymentProvider();
  }

  async triggerPayout(uuid: string, user?: any, otp?: string): Promise<any> {
    // Verify OTP before proceeding with payout trigger
    await this.verifyOtp(user?.email, otp);

    //TODO: verify trustline of beneficiary wallet addresses
    const payoutDetails = await this.findOne(uuid);
    const projectId = this.configService.get('PROJECT_ID');
    const projectName = await this.appService.getSettings({
      name: 'PROJECTINFO',
    });
    if (payoutDetails.isPayoutTriggered) {
      throw new RpcException({
        message: `Payout with UUID '${uuid}' has already been triggered`,
        code: 'PAYOUT_ERR_ALREADY_TRIGGERED',
        params: { uuid },
      });
    }

    await this.approvalsService.assertRunnable('PAYOUT', uuid);

    // Check if tokens have been disbursed to the beneficiary group
    // isDisbursed is set to true only after EVM/Stellar blockchain confirmation
    if (!payoutDetails.beneficiaryGroupToken?.isDisbursed) {
      throw new RpcException({
        message: `Payout cannot be triggered as tokens have not been disbursed to the beneficiary group "${payoutDetails.beneficiaryGroupToken.beneficiaryGroup.name}" yet. Please wait until the fund disbursement is completed and try again later.`,
        code: 'PAYOUT_TRIGGER_TOKENS_NOT_DISBURSED',
        params: {
          groupName: payoutDetails.beneficiaryGroupToken.beneficiaryGroup.name,
        },
      });
    }

    // Check if this is a manual bank transfer payout - these cannot be triggered
    if (payoutDetails.payoutProcessorId === 'manual-bank-transfer') {
      throw new RpcException({
        message: `Manual bank transfer payouts cannot be triggered. They are processed automatically upon creation.`,
        code: 'MANUAL_BANK_TRANSFER_PAYOUTS_CANNOT_BE_TRIGGERED',
      });
    }

    if (!(await this.approvalsService.claimExecution('PAYOUT', uuid))) {
      await this.approvalsService.assertRunnable('PAYOUT', uuid);
      throw new RpcException({
        message: `Payout with UUID '${uuid}' has already been triggered`,
        code: 'PAYOUT_ERR_ALREADY_TRIGGERED',
        params: { uuid },
      });
    }

    try {
      const payoutExtras = payoutDetails.extras as {
        paymentProviderType: string;
        paymentProviderName: string;
      };

      const BeneficiaryPayoutDetails = await this.fetchBeneficiaryPayoutDetails(
        uuid
      );

      // Stash trigger time for group_gap (trigger -> completion), FSP only.
      if (payoutDetails.type === 'FSP') {
        await this.prisma.payouts.update({
          where: { uuid },
          data: {
            extras: {
              ...(payoutDetails.extras as object),
              payoutTriggeredAt: new Date().toISOString(),
              payoutTriggeredBy: user?.name,
            },
          },
        });
      }

      // Handle regular FSP payouts (existing logic)
      const offrampWalletAddress =
        await this.offrampService.getOfframpWalletAddress();

      const stellerOfframpQueuePayload: FSPPayoutDetails[] =
        BeneficiaryPayoutDetails.map((beneficiary) => ({
          amount: beneficiary.amount,
          beneficiaryWalletAddress: beneficiary.walletAddress,
          beneficiaryBankDetails: beneficiary.bankDetails,
          payoutUUID: uuid,
          payoutProcessorId: payoutDetails.payoutProcessorId,
          beneficiaryPhoneNumber: beneficiary.phoneNumber,
          offrampWalletAddress,
          offrampType: payoutExtras.paymentProviderType,
        }));

      await this.stellarTransferService.addBulkToTokenTransferQueue(
        stellerOfframpQueuePayload
      );
      this.eventEmitter.emit(EVENTS.NOTIFICATION.CREATE, {
        payload: {
          title: `Payout Triggered`,
          description: `Payout ${
            payoutDetails.beneficiaryGroupToken.beneficiaryGroup.name
          } has been triggered by ${user?.name} in ${
            projectName.value['project_name'] || projectId
          }`,
          group: 'Payout',
          projectId: projectId,
          notify: true,
        },
      });
      return 'Payout verification initiated successfully. It may take some time to complete. If a payout verification fails, you can retry it by re-clicking "Verify Manual Payout" button.';
    } catch (error) {
      await this.approvalsService.releaseExecution('PAYOUT', uuid, error);
      throw error;
    }
  }

  async triggerOneFailedPayoutRequest(payload: {
    beneficiaryRedeemUuid: string;
    user?: any;
    otp?: string;
  }): Promise<any> {
    const { beneficiaryRedeemUuid } = payload;

    // Verify OTP before retrying the failed payout request
    await this.verifyOtp(payload.user?.email, payload.otp);

    this.logger.log(
      `Triggering payout for failed request with UUID: ${beneficiaryRedeemUuid}`
    );
    try {
      const benfRedeemRequest =
        await this.beneficiaryService.getBeneficiaryRedeem(
          beneficiaryRedeemUuid
        );

      if (!benfRedeemRequest) {
        throw new RpcException({
          message: `Beneficiary redeem request with UUID '${beneficiaryRedeemUuid}' not found`,
          code: 'PAYOUT_ERR_REDEEM_NOT_FOUND',
          params: { uuid: beneficiaryRedeemUuid },
        });
      }

      if (benfRedeemRequest.isCompleted)
        throw new RpcException({
          message: `Beneficiary redeem request with UUID '${beneficiaryRedeemUuid}' is already completed`,
          code: 'PAYOUT_ERR_REDEEM_ALREADY_COMPLETED',
          params: { uuid: beneficiaryRedeemUuid },
        });

      const transactionType = benfRedeemRequest.transactionType;

      if (transactionType === 'VENDOR_REIMBURSEMENT')
        throw new RpcException({
          message: `Beneficiary redeem request with UUID '${beneficiaryRedeemUuid}' is not a FSP Payout request`,
          code: 'PAYOUT_ERR_REDEEM_NOT_FSP',
          params: { uuid: beneficiaryRedeemUuid },
        });

      if (transactionType === 'TOKEN_TRANSFER') {
        if (benfRedeemRequest.status === 'TOKEN_TRANSACTION_INITIATED') {
          throw new RpcException({
            message: `Beneficiary redeem request with UUID '${beneficiaryRedeemUuid}' is already initiated`,
            code: 'PAYOUT_ERR_REDEEM_ALREADY_INITIATED',
            params: { uuid: beneficiaryRedeemUuid },
          });
        }
        return await this.processOneFailedTokenTransferPayout({
          beneficiaryRedeemUuid,
        });
      }
      if (transactionType === 'FIAT_TRANSFER') {
        if (benfRedeemRequest.status === 'FIAT_TRANSACTION_INITIATED') {
          throw new RpcException({
            message: `Beneficiary redeem request with UUID '${beneficiaryRedeemUuid}' is already initiated`,
            code: 'PAYOUT_ERR_REDEEM_ALREADY_INITIATED',
            params: { uuid: beneficiaryRedeemUuid },
          });
        }
        return await this.processOneFailedFiatPayout({
          beneficiaryRedeemUuid,
        });
      }

      throw new RpcException({
        message: `Beneficiary redeem request with UUID '${beneficiaryRedeemUuid}' is not a FSP Payout request`,
        code: 'PAYOUT_ERR_REDEEM_NOT_FSP',
        params: { uuid: beneficiaryRedeemUuid },
      });
    } catch (error) {
      this.logger.error(
        `Failed to trigger payout for failed request: ${error.message}`,
        error.stack
      );

      if (error instanceof RpcException) throw error;
      throw new RpcException(error.message);
    }
  }

  /**
   * Trigger a failed payout request
   * This is used to trigger a failed payout request for a payout
   *
   * @param payload - The payload containing the payout UUID
   * @returns { message: string } - The result of the trigger
   */
  async triggerFailedPayoutRequest(payload: {
    payoutUUID: string;
    user?: any;
    otp?: string;
  }) {
    try {
      const { payoutUUID } = payload;

      // Verify OTP before retrying the failed payout requests
      await this.verifyOtp(payload.user?.email, payload.otp);

      if (!payoutUUID) {
        throw new RpcException({
          message: 'Payout UUID is required for failed payout request',
          code: 'PAYOUT_ERR_FAILED_UUID_REQUIRED',
        });
      }

      const payout = await this.findOne(payoutUUID);
      if (!payout) {
        throw new RpcException({
          message: `Payout with UUID '${payoutUUID}' not found for failed payout request`,
          code: 'PAYOUT_ERR_FAILED_NOT_FOUND',
          params: { uuid: payoutUUID },
        });
      }

      if (!payout.isPayoutTriggered) {
        throw new RpcException({
          message: `Payout with UUID '${payoutUUID}' has not been triggered`,
          code: 'PAYOUT_ERR_NOT_TRIGGERED',
          params: { uuid: payoutUUID },
        });
      }

      const result =
        await this.beneficiaryService.getFailedBeneficiaryRedeemByPayoutUUID(
          payoutUUID
        );

      const failedFiatRecords = result.find(
        (r) => r.status === 'FIAT_TRANSACTION_FAILED'
      ) || {
        status: 'FIAT_TRANSACTION_FAILED',
        count: 0,
        beneficiaryRedeems: [],
      };
      const failedTokenRecords = result.find(
        (r) => r.status === 'TOKEN_TRANSACTION_FAILED'
      ) || {
        status: 'TOKEN_TRANSACTION_FAILED',
        count: 0,
        beneficiaryRedeems: [],
      };

      if (!failedFiatRecords.count && !failedTokenRecords.count) {
        return {
          message: `No failed fiat or token payouts found for payout with UUID '${payoutUUID}'`,
        };
      }

      this.logger.log(`Failed fiat payouts: ${failedFiatRecords.count}`);
      this.logger.log(`Failed token payouts: ${failedTokenRecords.count}`);

      const failedFiatPayouts = await this.createBulkFailedRequestPayout(
        failedFiatRecords.beneficiaryRedeems.map((r) => r.uuid)
      );

      const failedTokenPayouts = await this.createBulkFailedRequestPayout(
        failedTokenRecords.beneficiaryRedeems.map((r) => r.uuid)
      );

      await this.offrampService.addBulkToOfframpQueue(failedFiatPayouts);

      await this.stellarTransferService.addBulkToTokenTransferQueue(
        failedTokenPayouts
      );

      await this.beneficiaryService.updateBeneficiaryRedeemBulk(
        failedFiatRecords.beneficiaryRedeems.map((r) => r.uuid),
        {
          status: 'FIAT_TRANSACTION_INITIATED',
        }
      );

      await this.beneficiaryService.updateBeneficiaryRedeemBulk(
        failedTokenRecords.beneficiaryRedeems.map((r) => r.uuid),
        {
          status: 'TOKEN_TRANSACTION_INITIATED',
        }
      );

      return {
        message: `Processing ${failedFiatRecords.count} failed fiat payouts and ${failedTokenRecords.count} failed token payouts`,
      };
    } catch (error) {
      this.logger.error(
        `Failed to trigger failed payout request: ${error.message}`,
        error.stack
      );

      if (error instanceof RpcException) throw error;
      throw new RpcException(error.message);
    }
  }

  /**
   * Get payout logs
   * This is used to get payout logs for a payout
   *
   * @param payload - The payload containing the payout UUID, transaction type, transaction status, page, perPage, sort, and order
   * @returns { any } - The payout logs
   */
  async getPayoutLogs(payload: GetPayoutLogsDto) {
    const {
      payoutUUID,
      transactionType,
      transactionStatus,
      page,
      perPage,
      sort,
      order,
      search,
    } = payload;

    this.logger.log(`Getting payout logs for payout with UUID: ${payoutUUID}`);
    try {
      const payout = await this.prisma.payouts.findFirst({
        where: {
          uuid: payoutUUID,
        },
      });

      if (!payout) {
        throw new RpcException({
          message: `Payout with UUID '${payoutUUID}' not found`,
          code: 'PAYOUT_ERR_NOT_FOUND',
          params: { uuid: payoutUUID },
        });
      }

      if (payout.type === 'VENDOR') {
        const query: Prisma.BeneficiaryRedeemFindManyArgs = {
          where: {
            ...(payoutUUID && { payoutId: payoutUUID }),
            ...(transactionType && { transactionType }),
            ...(transactionStatus && { status: transactionStatus }),
            ...(search && {
              OR: [
                {
                  beneficiaryWalletAddress: {
                    contains: search,
                    mode: 'insensitive',
                  },
                },
                {
                  txHash: { contains: search, mode: 'insensitive' },
                },
                {
                  info: {
                    path: ['error'],
                    string_contains: search,
                  },
                },
                {
                  Vendor: {
                    walletAddress: { contains: search, mode: 'insensitive' },
                  },
                },
                {
                  Beneficiary: {
                    phone: { contains: search, mode: 'insensitive' },
                  },
                },
              ],
            }),
          },
          ...(sort && {
            orderBy: {
              [sort]: order,
            },
          }),
        };

        const logs = await paginate(
          this.prisma.beneficiaryRedeem,
          {
            ...query,
          },
          {
            page,
            perPage,
          }
        );
        return logs;
      }

      if (payout.type === 'FSP') {
        const filteredRedeems = await this.getFilteredFspRedeems({
          payoutUUID,
          transactionType,
          transactionStatus,
          search,
        });
        const total = filteredRedeems.length;
        const pageNumber = page || 1;
        const itemsPerPage = perPage || 10;
        const offset = (pageNumber - 1) * itemsPerPage;
        const paginatedRedeems = filteredRedeems.slice(
          offset,
          offset + itemsPerPage
        );

        return {
          data: paginatedRedeems,
          meta: {
            total,
            lastPage: Math.ceil(total / itemsPerPage),
            currentPage: pageNumber,
            perPage: itemsPerPage,
            prev: pageNumber > 1 ? pageNumber - 1 : null,
            next:
              pageNumber < Math.ceil(total / itemsPerPage)
                ? pageNumber + 1
                : null,
          },
        };
      }

      throw new RpcException({
        message: `Unsupported payout type: ${payout.type}`,
        code: 'PAYOUT_ERR_UNSUPPORTED_TYPE',
        params: { type: payout.type },
      });
    } catch (error) {
      this.logger.error(
        `Failed to get payout log: ${error.message}`,
        error.stack
      );
      if (error instanceof RpcException) throw error;
      throw new RpcException(error.message);
    }
  }

  /**
   * Get a payout log
   * This is used to get a payout log for a beneficiary redeem
   *
   * @param uuid - The UUID of the beneficiary redeem request
   * @returns { BeneficiaryRedeem } - The payout log
   */
  async getPayoutLog(uuid: string): Promise<any> {
    this.logger.log(
      `Getting payout log for beneficiary redeem with UUID: ${uuid}`
    );
    try {
      const log = await this.prisma.beneficiaryRedeem.findUnique({
        where: {
          uuid,
        },
        include: {
          Beneficiary: true,
          payout: true,
          Vendor: true,
        },
      });

      if (!log) {
        throw new RpcException({
          message: `Beneficiary redeem log with UUID '${uuid}' not found`,
          code: 'PAYOUT_ERR_REDEEM_LOG_NOT_FOUND',
          params: { uuid },
        });
      }

      // const info = log.info as Record<string, any> | null;

      // return { ...log, mediaUrl: info?.mediaUrl };

      return log;
    } catch (error) {
      this.logger.error(
        `Failed to get payout log: ${error.message}`,
        error.stack
      );
      if (error instanceof RpcException) throw error;
      throw new RpcException(error.message);
    }
  }

  /**
   * Process a failed fiat payout
   * This is used to process a failed fiat payout for a beneficiary redeem
   *
   * @param payload - The payload containing the beneficiary redeem UUID
   * @returns { success: boolean, message: string } - The result of the process
   */
  async processOneFailedFiatPayout(payload: { beneficiaryRedeemUuid: string }) {
    try {
      const { beneficiaryRedeemUuid } = payload;

      const offrampQueuePayload = await this.createFailedRequestPayout(
        beneficiaryRedeemUuid
      );

      await this.offrampService.addToOfframpQueue(offrampQueuePayload);

      await this.beneficiaryService.updateBeneficiaryRedeem(
        beneficiaryRedeemUuid,
        {
          status: 'FIAT_TRANSACTION_INITIATED',
        }
      );

      this.logger.log(
        `Added to offramp queue for beneficiary redeem with UUID: ${beneficiaryRedeemUuid}`
      );

      return {
        success: true,
        message: 'Fiat payout triggered successfully',
      };
    } catch (error) {
      this.logger.error(
        `Failed to process one failed fiat payout: ${error.message}`,
        error.stack
      );

      if (error instanceof RpcException) throw error;
      throw new RpcException(error.message);
    }
  }

  /**
   * Process a failed token transfer payout
   * This is used to process a failed token transfer payout for a beneficiary redeem
   *
   * @param payload - The payload containing the beneficiary redeem UUID
   * @returns { success: boolean, message: string } - The result of the process
   */
  async processOneFailedTokenTransferPayout(payload: {
    beneficiaryRedeemUuid: string;
  }) {
    const { beneficiaryRedeemUuid } = payload;

    const offrampQueuePayload = await this.createFailedRequestPayout(
      beneficiaryRedeemUuid
    );

    await this.stellarTransferService.addToTokenTransferQueue(
      offrampQueuePayload
    );

    // update the beneficiary redeem status to pending
    await this.beneficiaryService.updateBeneficiaryRedeem(
      beneficiaryRedeemUuid,
      {
        status: 'TOKEN_TRANSACTION_INITIATED',
      }
    );

    this.logger.log(
      `Added to token transfer queue for beneficiary redeem with UUID: ${beneficiaryRedeemUuid}`
    );
    return {
      success: true,
      message: 'Token transfer triggered successfully',
    };
  }

  /**
   * Create a bulk failed request payout
   * This is used to create a bulk failed request payout for a beneficiary redeem
   *
   * @param beneficiaryRedeemUuids - The UUIDs of the beneficiary redeem requests
   * @returns (FSPPayoutDetails | FSPOfframpDetails)[] - The bulk failed request payout
   */
  private async createBulkFailedRequestPayout(
    beneficiaryRedeemUuids: string[]
  ): Promise<(FSPPayoutDetails | FSPOfframpDetails)[]> {
    const res = await Promise.all(
      beneficiaryRedeemUuids.map(async (uuid) => {
        const benfRedeemRequest = await this.createFailedRequestPayout(uuid);

        return benfRedeemRequest;
      })
    );

    return res.filter((r) => r !== null);
  }

  /**
   * Create a failed request payout
   * This is used to create a failed request payout for a beneficiary redeem
   *
   * @param beneficiaryRedeemUuid - The UUID of the beneficiary redeem request
   * @returns FSPPayoutDetails | FSPOfframpDetails
   */
  private async createFailedRequestPayout(
    beneficiaryRedeemUuid: string
  ): Promise<FSPPayoutDetails | FSPOfframpDetails> {
    const benfRedeemRequest =
      await this.beneficiaryService.getBeneficiaryRedeem(beneficiaryRedeemUuid);

    if (!benfRedeemRequest) {
      throw new RpcException({
        message: `Beneficiary redeem request with UUID '${beneficiaryRedeemUuid}' not found`,
        code: 'PAYOUT_ERR_REDEEM_NOT_FOUND',
        params: { uuid: beneficiaryRedeemUuid },
      });
    }

    const benfExtras = benfRedeemRequest.Beneficiary.extras as {
      bank_ac_name: string;
      bank_ac_number: string;
      bank_name: string;
    };

    const info = benfRedeemRequest.info as {
      offrampWalletAddress: string;
      beneficiaryWalletAddress: string;
      numberOfAttempts: number;
      transactionHash?: string;
      offrampType: string;
      error: string;
    };

    // check if offrampWalletAddress is in the info
    if (!info.offrampWalletAddress) {
      throw new RpcException({
        message: `Offramp wallet address not found for beneficiary redeem request with UUID '${beneficiaryRedeemUuid}'`,
        code: 'PAYOUT_ERR_REDEEM_OFFRAMP_WALLET_MISSING',
        params: { uuid: beneficiaryRedeemUuid },
      });
    }

    const beneficiaryPhoneNumber =
      benfRedeemRequest.Beneficiary.phone ||
      (benfRedeemRequest.Beneficiary.extras as any)?.phone;

    // Older BeneficiaryRedeem records may predate persisting `offrampType` into
    // `info`, so fall back to the payout's own paymentProviderType extra.
    const payoutExtras = benfRedeemRequest.payout?.extras as {
      paymentProviderType?: string;
    } | null;
    const offrampType = info.offrampType || payoutExtras?.paymentProviderType;

    if (!offrampType) {
      throw new RpcException({
        message: `Offramp type not found for beneficiary redeem request with UUID '${beneficiaryRedeemUuid}'`,
        code: 'PAYOUT_ERR_REDEEM_OFFRAMP_TYPE_MISSING',
        params: { uuid: beneficiaryRedeemUuid },
      });
    }

    const offrampQueuePayload: FSPOfframpDetails = {
      amount: benfRedeemRequest.amount,
      offrampType,
      beneficiaryBankDetails: {
        accountName: benfExtras.bank_ac_name,
        accountNumber: benfExtras.bank_ac_number,
        bankName: benfExtras.bank_name,
      },
      beneficiaryPhoneNumber,
      beneficiaryWalletAddress: benfRedeemRequest.beneficiaryWalletAddress,
      offrampWalletAddress: info.offrampWalletAddress,
      payoutUUID: benfRedeemRequest.payoutId,
      payoutProcessorId: benfRedeemRequest.fspId,
      transactionHash: info?.transactionHash || null,
      beneficiaryRedeemUUID: benfRedeemRequest.uuid,
    };
    return offrampQueuePayload;
  }

  /**
   * Calculate the payout completion gap
   * From the triggerness of activation phase to the last paid beneficiary (failed requests ignored).
   *
   * @param payoutUuid - The payout UUID
   * @param activatedAtRaw - Activation time (frozen on payout, or from resolveActivationTime)
   * @returns { string } - The formatted payout completion gap, or 'N/A'
   */
  async calculatePayoutCompletionGap(
    payoutUuid: string,
    activatedAtRaw: string | null
  ): Promise<string> {
    if (!activatedAtRaw) return 'N/A';

    const activatedAt = new Date(activatedAtRaw);
    const payoutLastLog = await this.findLastPaidRedeem(payoutUuid);

    if (!payoutLastLog) {
      this.logger.warn(
        `No paid beneficiary found for payout with UUID ${payoutUuid}`
      );
      return 'N/A';
    }

    const diffInMs =
      new Date(payoutLastLog.updatedAt).getTime() - activatedAt.getTime();

    // activation newer than the last payment = phase was reactivated after
    // this payout ran; the timestamp belongs to another cycle, don't use it.
    if (diffInMs < 0) {
      this.logger.warn(
        `Activation ${activatedAtRaw} is after last payment for payout ${payoutUuid}, gap N/A`
      );
      return 'N/A';
    }

    return getFormattedTimeDiff(diffInMs);
  }

  /**
   * Current activation time of the TOKEN activation phase, falling back to the
   * last revert-history snapshot when the phase is reverted. Null if unknown.
   */
  async resolveActivationTime(): Promise<string | null> {
    const projectInfo = await this.appService.getSettings({
      name: 'PROJECTINFO',
    });

    if (!projectInfo) {
      throw new RpcException({
        message: 'Project info not found, in SETTINGS',
        code: 'PAYOUT_ERR_PROJECT_INFO_NOT_FOUND',
      });
    }

    const activeYear = projectInfo?.value?.active_year;
    const riverBasin = projectInfo?.value?.river_basin;

    if (!activeYear || !riverBasin) {
      this.logger.warn(`Active year or river basin not found, in SETTINGS`);

      return null;
    }

    const data = await lastValueFrom(
      this.client.send(
        { cmd: 'ms.jobs.phases.getAll' },
        {
          activeYear,
          riverBasin,
        }
      )
    );

    const activationPhase = data.data.find((p) =>
      p?.disbursementConfig?.disbursementMethods?.includes('TOKEN')
    );

    if (!activationPhase) {
      this.logger.warn(
        `Activation phase not found for riverBasin ${riverBasin} and activeYear ${activeYear}`
      );

      return null;
    }

    // ponytail: activatedAt goes null once a phase is reverted; fall back to the
    // last trigger-history snapshot (taken right before the null-out) so a
    // completed payout keeps its gap instead of going negative/N/A.
    let activatedAtRaw = activationPhase.activatedAt;

    this.logger.log(
      `Activation phase found for riverBasin ${riverBasin} and activeYear ${activeYear}, activatedAt: ${activatedAtRaw}`
    );

    if (!activatedAtRaw) {
      const history = await lastValueFrom(
        this.client.send(
          { cmd: 'ms.jobs.revertPhase.getAll' },
          { phaseUuid: activationPhase.uuid }
        )
      );

      this.logger.log(
        `Revert history found for phase ${
          activationPhase.uuid
        }: ${JSON.stringify(history)}`
      );

      activatedAtRaw = history?.data?.[0]?.phaseActivationDate;
      this.logger.log(
        `Fallback to last trigger-history snapshot, activatedAt: ${activatedAtRaw}`
      );
    }

    if (!activatedAtRaw) {
      this.logger.warn(
        `No activation timestamp (current or historical) found for riverBasin ${riverBasin} and activeYear ${activeYear}`
      );
      return null;
    }

    return activatedAtRaw;
  }

  // Last redeem that actually paid a beneficiary (final leg only, same as
  // calculatePayoutStatus' anyPaid). Failed redeems are ignored so a payout
  // with some failures still gets a gap.
  private findLastPaidRedeem(payoutUuid: string) {
    return this.prisma.beneficiaryRedeem.findFirst({
      where: {
        payout: { uuid: payoutUuid },
        status: { in: REDEEM_PAID_STATUSES as PayoutTransactionStatus[] },
      },
      orderBy: { updatedAt: 'desc' },
    });
  }

  /**
   * Calculate group_gap: time from triggerPayout call to last paid beneficiary.
   * FSP payouts only. Uses the `payoutTriggeredAt` timestamp stashed in
   * extras by triggerPayout, and the last paid beneficiaryRedeem as the end time.
   *
   * @param payout - The payout (must have uuid, type, extras)
   * @returns { Promise<string | null> } - formatted gap, or null if trigger time unknown
   */
  async calculateGroupGap(
    payout: Pick<Payouts, 'uuid' | 'type' | 'extras'>
  ): Promise<string | null> {
    const payoutTriggeredAt = (payout.extras as { payoutTriggeredAt?: string })
      ?.payoutTriggeredAt;

    if (!payoutTriggeredAt) {
      this.logger.warn(
        `[calculateGroupGap] payoutTriggeredAt not found for payout ${payout.uuid}, skipping group_gap`
      );
      return null;
    }

    const payoutLastLog = await this.findLastPaidRedeem(payout.uuid);

    if (!payoutLastLog) {
      this.logger.warn(
        `[calculateGroupGap] payout last log not found for payout with UUID ${payout.uuid}`
      );
      return null;
    }

    const diffInMs =
      new Date(payoutLastLog.updatedAt).getTime() -
      new Date(payoutTriggeredAt).getTime();

    // same guard as payoutGap: last payment predating the trigger is bogus
    if (diffInMs < 0) {
      this.logger.warn(
        `[calculateGroupGap] trigger ${payoutTriggeredAt} is after last payment for payout ${payout.uuid}, skipping group_gap`
      );
      return null;
    }

    return getFormattedTimeDiff(diffInMs);
  }

  /**
   * Verifies manual payout by matching bank account data with beneficiaries
   * and initiating token transfers for matched records
   * @param payoutUUID - The UUID of the payout to verify
   * @param data - Manual payout data containing bank account information
   * @returns Verification result with matched and unmatched records
   */
  async verifyManualPayout(
    payoutUUID: string,
    data?: Record<string, ManualPayoutRowData>,
    matchBy: ManualPayoutMatchBy = 'bankAccount'
  ): Promise<ManualPayoutVerificationResult> {
    this.validatePayoutUUID(payoutUUID);
    await this.approvalsService.assertRunnable('PAYOUT', payoutUUID);

    this.logger.log(
      `Starting manual payout verification for payout UUID: '${payoutUUID}' (matchBy: ${matchBy})`
    );

    const payout = await this.fetchPayoutWithBeneficiaries(payoutUUID);
    const payoutRows = this.parseManualPayoutData(data, matchBy);
    const beneficiaries = await this.fetchBeneficiariesWithIncompleteRedeems(
      payoutUUID,
      payout
    );

    this.logger.log(
      `Fetched ${beneficiaries.length} beneficiaries with incomplete redeems for payout UUID: '${payoutUUID}'`
    );
    ``;

    const verificationResult = this.matchBeneficiariesWithPayoutRows(
      payoutRows,
      beneficiaries,
      payoutUUID,
      matchBy
    );

    this.logVerificationStats(verificationResult, payoutRows.length, matchBy);
    this.validateMatchedBeneficiaries(verificationResult, matchBy);

    const fieldOfficerAddress = await this.getFieldOfficerWalletAddress();
    const amountByWallet = this.getAmountByWallet(payout, beneficiaries);

    await this.processTokenTransfers(
      verificationResult.matched,
      fieldOfficerAddress,
      amountByWallet
    );

    this.logger.log(
      `Manual payout verification completed successfully for UUID: '${payoutUUID}'. ` +
        `Processed ${verificationResult.matched.length} matched records.`
    );

    return verificationResult;
  }

  /**
   * Validates the payout UUID parameter
   */
  private validatePayoutUUID(payoutUUID: string): void {
    if (!payoutUUID) {
      throw new RpcException({
        message:
          'Payout verification failed: Payout UUID is required but was not provided',
        code: 'PAYOUT_VERIFY_UUID_REQUIRED',
      });
    }

    if (!isUUID(payoutUUID)) {
      throw new RpcException({
        message: `Payout verification failed: Invalid UUID format provided: '${payoutUUID}'`,
        code: 'PAYOUT_VERIFY_INVALID_UUID_FORMAT',
        params: { payoutUUID },
      });
    }
  }

  /**
   * Fetches payout with beneficiary details
   */
  private async fetchPayoutWithBeneficiaries(
    payoutUUID: string
  ): Promise<PayoutWithBeneficiaryDetails> {
    const payout = await this.prisma.payouts.findUnique({
      where: { uuid: payoutUUID },
      include: {
        beneficiaryGroupToken: {
          include: {
            beneficiaryGroup: {
              include: {
                beneficiaries: true,
              },
            },
          },
        },
      },
    });

    // Ensure tokens have been disbursed to the beneficiary group
    if (
      payout?.beneficiaryGroupToken &&
      !payout.beneficiaryGroupToken.isDisbursed
    ) {
      throw new RpcException({
        message: `Payout cannot be verified as tokens have not been disbursed to the beneficiary group "${payout.beneficiaryGroupToken.beneficiaryGroup.name}" yet. Please wait until the fund disbursement is completed and try again later.`,
        code: 'PAYOUT_VERIFY_TOKENS_NOT_DISBURSED',
        params: {
          groupName: payout.beneficiaryGroupToken.beneficiaryGroup.name,
        },
      });
    }

    if (!payout) {
      throw new RpcException({
        message: `Payout verification failed: Payout with UUID '${payoutUUID}' not found in database`,
        code: 'PAYOUT_VERIFY_PAYOUT_NOT_FOUND',
        params: { payoutUUID },
      });
    }

    if (!payout.beneficiaryGroupToken?.beneficiaryGroup?.beneficiaries) {
      throw new RpcException({
        message: `Payout verification failed: No beneficiaries found for payout '${payoutUUID}'`,
        code: 'PAYOUT_VERIFY_NO_BENEFICIARIES_FOUND',
        params: { payoutUUID },
      });
    }

    return payout as PayoutWithBeneficiaryDetails;
  }

  /**
   * Parses and validates manual payout data
   */
  private parseManualPayoutData(
    data?: Record<string, ManualPayoutRowData>,
    matchBy: ManualPayoutMatchBy = 'bankAccount'
  ): ManualPayoutRowData[] {
    if (!data || typeof data !== 'object') {
      throw new RpcException({
        message:
          'Payout verification failed: Invalid or missing payout data provided',
        code: 'PAYOUT_VERIFY_INVALID_DATA',
      });
    }

    let rows = Object.values(data);

    if (rows.length === 0) {
      throw new RpcException({
        message:
          'Payout verification failed: No payout records found in provided data',
        code: 'PAYOUT_VERIFY_NO_RECORDS_FOUND',
      });
    }

    // Validate required fields in each row
    rows.forEach((row, index) => {
      if (!row['Transaction Status']) {
        throw new RpcException({
          message: `Payout verification failed: Missing transaction status in row ${
            index + 1
          }`,
          code: 'PAYOUT_VERIFY_MISSING_TRANSACTION_STATUS',
          params: { row: index + 1 },
        });
      }
      if (matchBy === 'phoneNumber') {
        if (!row['Phone Number']) {
          throw new RpcException({
            message: `Payout verification failed: Missing phone number in row ${
              index + 1
            }`,
            code: 'PAYOUT_VERIFY_MISSING_PHONE_NUMBER',
            params: { row: index + 1 },
          });
        }
      } else {
        if (!row['Bank Account Number']) {
          throw new RpcException({
            message: `Payout verification failed: Missing bank account number in row ${
              index + 1
            }`,
            code: 'PAYOUT_VERIFY_MISSING_BANK_ACCOUNT_NUMBER',
            params: { row: index + 1 },
          });
        }
        if (!row['Bank Account Holder Name ']) {
          throw new RpcException({
            message: `Payout verification failed: Missing bank account holder name in row ${
              index + 1
            }`,
            code: 'PAYOUT_VERIFY_MISSING_BANK_ACCOUNT_HOLDER_NAME',
            params: { row: index + 1 },
          });
        }
      }
    });

    this.logger.log(`Parsed ${rows.length} payout records from provided data`);

    rows = rows.filter(
      (row) => row['Transaction Status'].toLowerCase() === 'completed'
    );

    this.logger.log(
      `Filtered ${rows.length} payout records from provided data`
    );

    return rows;
  }

  /**
   * Matches beneficiaries with payout rows based on bank account numbers
   */
  private matchBeneficiariesWithPayoutRows(
    payoutRows: ManualPayoutRowData[],
    beneficiaries: BeneficiaryPayoutDetails[],
    payoutUUID: string,
    matchBy: ManualPayoutMatchBy = 'bankAccount'
  ): ManualPayoutVerificationResult {
    const enrichedRows: EnrichedManualPayoutRow[] = payoutRows.map((row) => {
      const matchedBeneficiary = beneficiaries.find((beneficiary) =>
        matchBy === 'phoneNumber'
          ? beneficiary.phoneNumber === String(row['Phone Number']).trim()
          : beneficiary.bankDetails.accountNumber ===
            String(row['Bank Account Number']).trim()
      );

      return {
        ...row,
        beneficiary: matchedBeneficiary || null,
        payoutId: payoutUUID,
      };
    });

    const result = enrichedRows.reduce<ManualPayoutVerificationResult>(
      (acc, row) => {
        if (row.beneficiary) {
          acc.matched.push(row);
        } else {
          acc.unmatched.push(row);
        }
        return acc;
      },
      { matched: [], unmatched: [] }
    );

    return result;
  }

  /**
   * Logs verification statistics
   */
  private logVerificationStats(
    result: ManualPayoutVerificationResult,
    totalRows: number,
    matchBy: ManualPayoutMatchBy = 'bankAccount'
  ): void {
    const matchPercentage = ((result.matched.length / totalRows) * 100).toFixed(
      1
    );

    this.logger.log(
      `Payout verification statistics: ` +
        `Total records: ${totalRows}, ` +
        `Matched: ${result.matched.length} (${matchPercentage}%), ` +
        `Unmatched: ${result.unmatched.length}`
    );

    if (result.unmatched.length > 0) {
      this.logger.warn(
        `Found ${result.unmatched.length} unmatched records. ` +
          `These beneficiaries may not be registered or have incorrect ${
            matchBy === 'phoneNumber' ? 'phone number' : 'bank account'
          } information.`
      );
    }
  }

  /**
   * Validates that we have matched beneficiaries to process
   */
  private validateMatchedBeneficiaries(
    result: ManualPayoutVerificationResult,
    matchBy: ManualPayoutMatchBy = 'bankAccount'
  ): void {
    if (result.matched.length === 0) {
      if (matchBy === 'phoneNumber') {
        throw new RpcException({
          message:
            'Payout verification failed: No beneficiary phone numbers matched with the provided data. ' +
            'Please verify that the phone numbers in your file match the registered beneficiaries.',
          code: 'PAYOUT_VERIFY_NO_PHONE_MATCHES',
        });
      }
      throw new RpcException({
        message:
          'Payout verification failed: No beneficiary bank accounts matched with the provided data. ' +
          'Please verify that the bank account numbers in your file match the registered beneficiaries.',
        code: 'PAYOUT_VERIFY_NO_BANK_ACCOUNT_MATCHES',
      });
    }
  }

  /**
   * Retrieves field officer wallet address from settings
   */
  private async getFieldOfficerWalletAddress(): Promise<string> {
    const fundManagementConfig = await this.getFromSettings(
      'FUNDMANAGEMENT_TAB_CONFIG'
    );

    const isProjectCashTracker = !fundManagementConfig.tabs?.some(
      (tab: any) => tab.value === 'cashTracker'
    );

    const deployerPrivateKey = await this.settingService.getPublic(
      'DEPLOYER_PRIVATE_KEY'
    );

    if (!isProjectCashTracker) {
      if (!deployerPrivateKey.value) {
        throw new RpcException({
          message:
            'Payout verification failed: Deployer private key not configured in system settings',
          code: 'PAYOUT_VERIFY_DEPLOYER_KEY_NOT_CONFIGURED',
        });
      }

      const deployerWalletAddress = new ethers.Wallet(
        deployerPrivateKey.value as string
      ).address;

      return deployerWalletAddress;
    }

    const entitiesSettings = await this.settingService.getPublic('ENTITIES');

    if (!entitiesSettings?.value) {
      throw new RpcException({
        message:
          'Payout verification failed: Entity configuration not found in system settings',
        code: 'PAYOUT_VERIFY_ENTITY_CONFIG_NOT_FOUND',
      });
    }

    const entities = entitiesSettings.value as unknown as EntityConfig[];

    if (!Array.isArray(entities)) {
      throw new RpcException({
        message:
          'Payout verification failed: Invalid entity configuration format in system settings',
        code: 'PAYOUT_VERIFY_INVALID_ENTITY_CONFIG_FORMAT',
      });
    }

    const fieldOfficer = entities.find((entity) => entity.isFieldOffice);

    if (!fieldOfficer?.address) {
      throw new RpcException({
        message:
          'Payout verification failed: Field officer wallet address not configured in system settings',
        code: 'PAYOUT_VERIFY_FIELD_OFFICER_ADDRESS_NOT_CONFIGURED',
      });
    }

    this.logger.log(
      `Using field officer wallet address (Smart contract account): ${fieldOfficer.smartAccount}`
    );
    return fieldOfficer.smartAccount;
  }

  /**
   * Token amount for each wallet with an open redeem. The amounts come from
   * fetchBeneficiariesWithIncompleteRedeems (saved allocation, else equal
   * split), which also covers people who have since left the group.
   */
  private getAmountByWallet(
    payout: PayoutWithBeneficiaryDetails,
    beneficiaries: BeneficiaryPayoutDetails[]
  ): Map<string, number> {
    const { allocations, beneficiaryGroup } = payout.beneficiaryGroupToken;

    // the equal split divides by the current members
    if (!allocations && beneficiaryGroup.beneficiaries.length === 0) {
      throw new RpcException({
        message:
          'Payout verification failed: Cannot calculate token amount - no beneficiaries found',
        code: 'PAYOUT_VERIFY_CANNOT_CALCULATE_TOKEN_AMOUNT',
      });
    }

    return new Map(beneficiaries.map((b) => [b.walletAddress, b.amount]));
  }

  /**
   * Processes token transfers for matched beneficiaries
   */
  private async processTokenTransfers(
    matchedRows: EnrichedManualPayoutRow[],
    fieldOfficerAddress: string,
    amountByWallet: Map<string, number>
  ): Promise<void> {
    // Check every row before any of them is completed or queued. Outside the
    // try below, which would swallow the error and fall through to EVM.
    for (const row of matchedRows) {
      const wallet = row.beneficiary!.walletAddress;
      if (!(amountByWallet.get(wallet) > 0)) {
        throw new RpcException({
          message: `Payout verification failed: No token amount for wallet '${wallet}'`,
          code: 'PAYOUT_VERIFY_CANNOT_CALCULATE_TOKEN_AMOUNT',
        });
      }
    }

    // Manual bank transfer is off-chain fiat: complete redeems DB-only.
    try {
      const chainSettings = await this.settingService.getPublic(
        'CHAIN_SETTINGS'
      );
      if ((chainSettings?.value as any)?.type === 'stellar') {
        await this.completeStellarManualPayoutRedeems(
          matchedRows,
          fieldOfficerAddress,
          amountByWallet
        );
        return;
      }
    } catch (err: any) {
      this.logger.warn(
        `Failed to load CHAIN_SETTINGS, defaulting to EVM batch transfer: ${err?.message}`
      );
    }

    const transfers = matchedRows.map((row) => ({
      beneficiaryWalletAddress: row.beneficiary!.walletAddress,
      vendorWalletAddress: fieldOfficerAddress,
      amount: String(amountByWallet.get(row.beneficiary!.walletAddress)),
      date: row['Date'],
      approvalDate: row['Approval Date'],
    }));

    const batchTransferPayload: ManualPayoutBatchTransferDto = {
      transfers,
    };

    const job = await this.batchTransferQueue.add(
      JOBS.BATCH_TRANSFER.PROCESS_MANUAL_PAYOUT_BATCH,
      batchTransferPayload,
      {
        attempts: 3,
        delay: 1000,
        removeOnComplete: true,
        backoff: {
          type: 'exponential',
          delay: 2000,
        },
      }
    );

    this.logger.log(
      `Successfully queued batch transfer job with ID: ${job.id} ` +
        `for ${transfers.length} token transfers`
    );
  }
  //manual bank transfer is off-chain fiat: complete redeems.
  private async completeStellarManualPayoutRedeems(
    matchedRows: EnrichedManualPayoutRow[],
    fieldOfficerAddress: string,
    amountByWallet: Map<string, number>
  ): Promise<void> {
    // Guard 2: Stellar field officer must be G...56; amounts must be positive ints.
    if (
      typeof fieldOfficerAddress !== 'string' ||
      fieldOfficerAddress.length !== 56 ||
      !fieldOfficerAddress.startsWith('G')
    ) {
      throw new RpcException({
        message: `Payout verification failed: Invalid Stellar field officer address '${fieldOfficerAddress}'`,
        code: 'PAYOUT_VERIFY_FIELD_OFFICER_ADDRESS_NOT_CONFIGURED',
      });
    }
    const amounts = new Map<string, number>();
    for (const row of matchedRows) {
      const wallet = row.beneficiary!.walletAddress;
      const tokenAmount = String(amountByWallet.get(wallet));
      const parsedAmount = parseInt(tokenAmount);
      if (!Number.isSafeInteger(parsedAmount) || parsedAmount <= 0) {
        throw new RpcException({
          message: `Payout verification failed: Invalid token amount '${tokenAmount}'`,
          code: 'PAYOUT_VERIFY_CANNOT_CALCULATE_TOKEN_AMOUNT',
        });
      }
      amounts.set(wallet, parsedAmount);
    }

    this.logger.log(
      `Completing ${matchedRows.length} Stellar manual payout redeems DB-only`
    );
    for (const row of matchedRows) {
      const beneficiaryWalletAddress = row.beneficiary!.walletAddress;
      const payoutId = row.payoutId;
      const parsedAmount = amounts.get(beneficiaryWalletAddress);
      try {
        // Guard 1+4: only INITIATED + incomplete; skip already COMPLETED (idempotent).
        const alreadyCompleted = await this.prisma.beneficiaryRedeem.findFirst({
          where: {
            beneficiaryWalletAddress,
            payoutId,
            status: 'FIAT_TRANSACTION_COMPLETED',
            isCompleted: true,
          },
          select: { uuid: true },
        });
        if (alreadyCompleted) {
          this.logger.log(
            `Skipping ${beneficiaryWalletAddress}: already FIAT_TRANSACTION_COMPLETED`
          );
          continue;
        }

        const existingRedeem = await this.prisma.beneficiaryRedeem.findFirst({
          where: {
            beneficiaryWalletAddress,
            payoutId,
            status: 'FIAT_TRANSACTION_INITIATED',
            isCompleted: false,
          },
          orderBy: { createdAt: 'desc' },
        });

        if (existingRedeem) {
          await this.prisma.beneficiaryRedeem.update({
            where: { uuid: existingRedeem.uuid },
            data: {
              isCompleted: true,
              status: 'FIAT_TRANSACTION_COMPLETED',
              amount: parsedAmount,
              info: {
                ...((typeof existingRedeem.info === 'object' &&
                existingRedeem.info !== null
                  ? existingRedeem.info
                  : {}) as object),
                offrampWalletAddress: fieldOfficerAddress,
                date: row['Date'],
                approvalDate: row['Approval Date'],
                message:
                  'Fiat transfer to field officer completed successfully',
                mode: 'MANUAL_BANK_TRANSFER',
              },
            },
          });
          if (existingRedeem.payoutId) {
            await this.checkAndCompletePayout(existingRedeem.payoutId);
          }
        } else {
          const created = await this.prisma.beneficiaryRedeem.create({
            data: {
              beneficiaryWalletAddress,
              amount: parsedAmount,
              transactionType: 'FIAT_TRANSFER',
              status: 'FIAT_TRANSACTION_COMPLETED',
              isCompleted: true,
              payoutId,
              info: {
                offrampWalletAddress: fieldOfficerAddress,
                date: row['Date'],
                approvalDate: row['Approval Date'],
                message:
                  'Fiat transfer to field officer completed successfully',
                mode: 'MANUAL_BANK_TRANSFER',
              },
            },
          });
          if (created.payoutId) {
            await this.checkAndCompletePayout(created.payoutId);
          }
        }
      } catch (error: any) {
        this.logger.error(
          `Failed to complete Stellar manual redeem for ${beneficiaryWalletAddress}: ${error.message}`,
          error.stack
        );
        // Continue with next beneficiary; do not block whole batch.
      }
    }
  }

  /**
   * Adds matched records to offramp verification queue
   */
  private async addToOfframpVerificationQueue(
    matchedRows: EnrichedManualPayoutRow[]
  ): Promise<void> {
    try {
      await this.offrampService.addToVerifyManualPayoutQueue(matchedRows);
      this.logger.log(
        `Successfully added ${matchedRows.length} records to offramp verification queue`
      );
    } catch (error) {
      this.logger.error(
        `Failed to add records to offramp verification queue: ${error.message}`,
        error.stack
      );
      throw new RpcException({
        message:
          'Payout verification completed but failed to queue offramp verification. ' +
          'Manual intervention may be required.',
        code: 'PAYOUT_VERIFY_FAILED_TO_QUEUE_OFFRAMP',
      });
    }
  }

  async downloadPayoutLogs(uuid: string): Promise<DownloadPayoutLogsType[]> {
    this.logger.log(
      `Getting payout log for beneficiary redeem with UUID: ${uuid}`
    );

    try {
      const log = await this.prisma.payouts.findUnique({
        where: { uuid },
        include: {
          beneficiaryRedeem: {
            include: {
              Beneficiary: true,
              payout: true,
              Vendor: true,
            },
          },
          beneficiaryGroupToken: {
            select: {
              numberOfTokens: true,
              allocations: true,
              status: true,
              beneficiaryGroup: {
                select: {
                  _count: {
                    select: {
                      beneficiaries: true,
                    },
                  },
                },
              },
            },
          },
        },
      });

      if (!log) {
        throw new RpcException({
          message: `Beneficiary redeem log with UUID '${uuid}' not found`,
          code: 'PAYOUT_ERR_REDEEM_LOG_NOT_FOUND',
          params: { uuid },
        });
      }

      let redeemLogs = log.beneficiaryRedeem;

      if (log.type === 'FSP') {
        redeemLogs = await this.getFilteredFspRedeems({
          payoutUUID: uuid,
        });
      }

      const result = redeemLogs.map((redeemLog) => {
        const extras = parseJsonField(redeemLog.Beneficiary?.extras);
        const info = parseJsonField(redeemLog.info);
        const extrasFullName = `${extras?.firstName || ''} ${
          extras?.lastName || ''
        }`.trim();
        const extrasName =
          typeof extras?.name === 'string' ? extras.name.trim() : '';
        const beneficiaryName = extrasFullName || extrasName || '';

        const municipality = extras?.municipality || '';
        const district = extras?.district || extras?.location || '';
        const ward = extras?.ward || extras?.ward_number || '';
        const tole = extras?.tole || '';
        const governmentIdType = extras?.governmentIdType || '';
        const governmentIdNumber =
          extras?.govtIDNumber || extras?.governmentId || '';

        const transaction = info?.cipsResponseData?.transaction;
        const offrampRequest = info?.cipsResponseData?.offrampRequest;
        const paymentDetails = offrampRequest?.paymentDetails;

        const payoutType = redeemLog.payout?.type;

        const actualBudget = (() => {
          if (log.beneficiaryGroupToken?.allocations) {
            return (redeemLog.amount || 0) * ONE_TOKEN_VALUE;
          }

          const totalTokens = log?.beneficiaryGroupToken?.numberOfTokens || 0;

          const beneficiaryCount =
            log?.beneficiaryGroupToken?.beneficiaryGroup?._count
              ?.beneficiaries || 1;

          return (totalTokens / beneficiaryCount) * ONE_TOKEN_VALUE;
        })();

        const amountDisbursed = [
          'COMPLETED',
          'FIAT_TRANSACTION_COMPLETED',
          'TOKEN_TRANSACTION_COMPLETED',
        ].includes(redeemLog.status)
          ? (redeemLog.amount || 0) * ONE_TOKEN_VALUE
          : 0;

        const remarks =
          offrampRequest?.status === 'REJECTED'
            ? transaction?.cipsTxnResponseList?.[0]?.responseMessage || ''
            : offrampRequest?.status === 'FAILED'
            ? info?.error || ''
            : '';

        const base = {
          'Beneficiary Wallet Address': redeemLog.beneficiaryWalletAddress,
          'Beneficiary Name': beneficiaryName,
          'Phone number': extras?.phone || '',
          // txHash is the canonical value written by both the token and the
          // fiat legs; info.transactionHash is a duplicate of it.
          'Transaction Hash': redeemLog.txHash || '',
          'Payout Status': redeemLog.status || '',
          'Transaction Type': redeemLog.transactionType || '',
          'Updated At': redeemLog.updatedAt,
          'Actual Budget': actualBudget,
          'Amount Disbursed': amountDisbursed,

          ...(municipality && {
            Municipality: municipality,
          }),

          ...(district && {
            Location: district,
          }),

          ...(ward && {
            Ward: ward,
          }),

          ...(tole && {
            Tole: tole,
          }),

          ...(governmentIdType && {
            'Government ID Type': governmentIdType,
          }),

          ...(governmentIdNumber && {
            'Government ID Number': governmentIdNumber,
          }),
        };

        if (payoutType !== 'FSP') {
          return base;
        }

        return {
          ...base,

          ...(extras?.bank_ac_name && {
            'Bank a/c name': extras.bank_ac_name,
          }),

          ...(extras?.bank_ac_number && {
            'Bank a/c number': extras.bank_ac_number,
          }),

          ...(extras?.bank_name && {
            'Bank Name': extras.bank_name,
          }),

          ...(transaction?.cipsBatchResponse?.batchId && {
            'Batch ID': transaction.cipsBatchResponse.batchId,
          }),

          ...(transaction?.cipsTxnResponseList?.[0]?.responseMessage && {
            'Response Message':
              transaction.cipsTxnResponseList[0].responseMessage,
          }),

          ...(paymentDetails?.creditorName && {
            'Creditor Name': paymentDetails.creditorName,
          }),

          ...(offrampRequest?.status && {
            Status: offrampRequest.status,
          }),

          ...(paymentDetails?.creditorAccount && {
            'Creditor Account': paymentDetails.creditorAccount,
          }),

          ...(paymentDetails?.creditorAgent && {
            'Creditor Agent': paymentDetails.creditorAgent,
          }),

          ...(offrampRequest?.paymentProviderId && {
            'Payment Provider ID': offrampRequest.paymentProviderId,
          }),

          ...(remarks && {
            Remarks: remarks,
          }),
        };
      });

      return result;
    } catch (error) {
      this.logger.error(
        `Failed to get payout log: ${error.message}`,
        error.stack
      );
      if (error instanceof RpcException) throw error;
      throw new RpcException(error.message);
    }
  }

  async completePayout(payoutUuid: string, user?: any) {
    const chain = this.moduleRef.get(StellarChainService, { strict: false });
    const PAID = ['COMPLETED', 'FIAT_TRANSACTION_COMPLETED'];
    const payout = await this.prisma.payouts.findUnique({
      where: { uuid: payoutUuid },
      include: {
        beneficiaryGroupToken: { where: { isDisbursed: true } },
        beneficiaryRedeem: true,
      },
    });
    if (!payout) {
      throw new RpcException({
        message: `Payout with uuid ${payoutUuid} not found`,
        code: 'PAYOUT_NOT_FOUND',
        params: { payoutUuid },
      });
    }

    const { beneficiaryGroupToken } = payout;

    if (payout?.status === 'COMPLETED') {
      throw new RpcException({
        message: `Payout with uuid '${payout.uuid}' is already completed`,
        code: 'PAYOUT_ALREADY_COMPLETED',
        params: { payoutUuid },
      });
    }
    // check if the fund is disbursed for the beneficiary group token
    if (!beneficiaryGroupToken?.isDisbursed) {
      throw new RpcException({
        message: `Fund for beneficiaryGroupToken with uuid ${beneficiaryGroupToken?.uuid} is not disbursed`,
        code: 'FUND_NOT_DISBURSED',
        params: { payoutUuid },
      });
    }
    // fetching the beneficiary group to get the wallet addresses of the beneficiaries in the group
    const beneficiaryGroup = await this.prisma.beneficiaryToGroup.findMany({
      where: { groupId: beneficiaryGroupToken?.groupId },
      include: {
        beneficiary: { select: { walletAddress: true } },
      },
    });

    // getting the wallet addresses of the beneficiaries in the group
    const walletAddressWithGroupId = beneficiaryGroup.map(
      (item) => item.beneficiary.walletAddress
    );

    // separating the beneficiaryRedeem records into two arrays: one for the records that are paid and one for the records that are not paid
    const { toCancel, walletNotForReturn } = payout.beneficiaryRedeem.reduce(
      (acc, r) => {
        if (PAID.includes(r.status)) {
          acc.walletNotForReturn.push(r.beneficiaryWalletAddress);
        } else {
          acc.toCancel.push(r.uuid);
        }
        return acc;
      },
      { toCancel: [], walletNotForReturn: [] }
    );

    // filtering the wallet addresses of the beneficiaries that are not paid and need to be returned
    const walletForReturn = walletAddressWithGroupId.filter(
      (wallet) => !walletNotForReturn.includes(wallet)
    );

    // calculating the amount of tokens to be returned from each wallet address
    const returnCap = beneficiaryGroupToken.allocations
      ? {
          amountByWallet: getReturnAmounts(
            beneficiaryGroupToken,
            beneficiaryGroup.map((item) => ({
              uuid: item.beneficiaryId,
              walletAddress: item.beneficiary.walletAddress,
            })),
            walletForReturn
          ),
        }
      : {
          amountPerWallet:
            beneficiaryGroupToken.numberOfTokens /
            walletAddressWithGroupId.length,
        };

    // extras.cancelledBy marks this payout as cancelled — syncPayoutStatus and
    // checkAndCompletePayout treat it as terminal and never auto-recompute it,
    // otherwise a lingering queued job that fails afterwards would flip the
    // status back to FAILED on the next read (the reported bug).
    const updatedPayout = await this.prisma.$transaction(async (tx) => {
      if (toCancel?.length) {
        await tx.beneficiaryRedeem.updateMany({
          where: { uuid: { in: toCancel } },
          data: { status: 'CANCELLED', isCompleted: true },
        });
      }
      return tx.payouts.update({
        where: { uuid: payoutUuid },
        data: {
          status: 'COMPLETED',
          // spread: preserve payoutTriggeredAt/paymentProvider/gap snapshots
          extras: {
            ...((payout.extras as object) ?? {}),
            cancelledBy: user?.email,
          },
        },
      });
    });

    this.logger.log(
      `Payout ${payoutUuid} cancelled by ${user?.email}: ${
        toCancel?.length ?? 0
      } redeems marked CANCELLED`
    );

    try {
      const approval = await this.approvalsService.findLive(
        'PAYOUT',
        payoutUuid
      );
      if (approval && approval.status !== 'REJECTED' && !approval.executedAt) {
        await this.approvalsService.closeRequest(
          approval,
          'the payout was cancelled'
        );
      }
    } catch (err: any) {
      this.logger.warn(
        `Payout ${payoutUuid} cancelled, but its approval request could not be closed: ${err?.message}`
      );
    }
    // Block: Token returning from cancelled wallets in beneficiaryRedeem
    // Skip when every redeem already succeeded — nothing to return.
    if (walletForReturn.length) {
      try {
        await chain.queueReturnTokens({
          payoutUuid: payout.uuid,
          wallets: walletForReturn,
          ...returnCap,
        });
      } catch (err: any) {
        // Redis down etc. — don't block the reservation; surface on the payout for ops.
        this.logger.error(
          `[SkipOldPayout] payout=${payout.uuid} step 4/4 FAILED to queue token return (reservation continues, tokenReturn marked FAILED): ${err?.message}`
        );
        await chain.setTokenReturnState(payout.uuid, {
          status: 'FAILED',
          returned: {},
          error: `enqueue failed: ${err?.message}`,
        });
      }
    } else {
      this.logger.log(
        `[SkipOldPayout] payout=${payout.uuid} no unpaid wallets, skipping token return`
      );
    }

    this.logger.log(
      'Token returned from the cancelled wallets in beneficiaryRedeem'
    );

    return {
      message: 'Payout is completed and pending redeemed is cancelled',
      code: 'PAYOUT_COMPLETED_AND_REDEEMED_CANCELLED',
      data: updatedPayout,
    };
  }
  /**
   * Normalize every supported photo-evidence shape in
   * BeneficiaryRedeem.info into a deduped URL list.
   */
  private extractPhotoUrls(info: any): string[] {
    try {
      if (!info || typeof info !== 'object') return [];
      const out: string[] = [];
      const push = (v: unknown) => {
        if (typeof v === 'string' && v.trim()) out.push(v.trim());
      };
      const media = (info as Record<string, unknown>).mediaUrl;
      if (typeof media === 'string') {
        // legacy single
        push(media);
      } else if (Array.isArray(media)) {
        // new multi: [{ filename, mediaUrl }, ...] (also tolerates plain strings)
        for (const item of media) {
          if (typeof item === 'string') push(item);
          else if (item && typeof item === 'object') {
            const o = item as Record<string, unknown>;
            push(o['mediaUrl']);
            push(o['mediaURL']);
            push(o['url']);
            push(o['src']);
          }
        }
      }
      // tolerate alternate keys just in case
      push((info as Record<string, unknown>).mediaURL);
      push((info as Record<string, unknown>).photoUrl);
      const alt = (info as Record<string, unknown>).mediaUrls;
      if (Array.isArray(alt)) alt.forEach(push);
      return [...new Set(out)];
    } catch {
      return [];
    }
  }

  /**
   * Summarize non-photo BeneficiaryRedeem.info keys into a short display
   * note. Returns undefined when there is nothing meaningful to show.
   * Never throws.
   */
  private buildPayoutInfoNote(info: any): string | undefined {
    try {
      if (!info || typeof info !== 'object') return undefined;
      if (info.otpSkip) {
        const reason =
          typeof info.otpSkipReason === 'string' && info.otpSkipReason.trim()
            ? ` — Reason: ${info.otpSkipReason.trim()}`
            : '';
        const note = `OTP verification was skipped${reason}`;
        return note.length > 200 ? `${note.slice(0, 200)}…` : note;
      }
      const parts: string[] = [];
      if (typeof info.mode === 'string' && info.mode.trim()) {
        parts.push(`Mode: ${info.mode.trim()}`);
      }
      if (typeof info.error === 'string' && info.error.trim()) {
        parts.push(info.error.trim());
      }
      // Only show File: fallback when there is no photo URL at all

      const hasAnyPhotoUrl = this.extractPhotoUrls(info).length > 0;
      if (
        !hasAnyPhotoUrl &&
        typeof info.fileName === 'string' &&
        info.fileName.trim()
      ) {
        parts.push(`File: ${info.fileName.trim()}`);
      }
      if (parts.length === 0) return undefined;
      const note = parts.join(' • ');
      return note.length > 200 ? `${note.slice(0, 200)}…` : note;
    } catch {
      return undefined;
    }
  }

  /**
   * Collect slim payout log rows for the PDF table (name, phone, disbursed
   * amount, municipality/ward, gov ID, location, photo evidence + info note),
   * honoring applied list filters. Never fails when photo evidence is
   * missing (photoUrl: null).
   */
  private async getPayoutLogsPdfRows(
    payload: ExportPayoutLogsPdfFileDto
  ): Promise<DownloadPayoutLogsPdfType[]> {
    const {
      payoutUUID,
      transactionType,
      transactionStatus,
      search,
      sort,
      order,
    } = payload;

    this.logger.log(
      `Exporting payout logs for PDF, payout: ${payoutUUID} filters: ${JSON.stringify(
        { transactionType, transactionStatus, search }
      )}`
    );

    try {
      const payout = await this.prisma.payouts.findUnique({
        where: { uuid: payoutUUID },
      });

      if (!payout) {
        throw new RpcException({
          message: `Payout with UUID '${payoutUUID}' not found`,
          code: 'PAYOUT_ERR_NOT_FOUND',
          params: { uuid: payoutUUID },
        });
      }
      const redeemLogs = await this.prisma.beneficiaryRedeem.findMany({
        where: {
          payoutId: payoutUUID,
          ...(transactionType && { transactionType }),
          ...(transactionStatus && { status: transactionStatus }),
          ...(search && {
            OR: [
              {
                beneficiaryWalletAddress: {
                  contains: search,
                  mode: 'insensitive',
                },
              },
              { txHash: { contains: search, mode: 'insensitive' } },
              {
                Beneficiary: {
                  phone: { contains: search, mode: 'insensitive' },
                },
              },
            ],
          }),
        },
        include: {
          Beneficiary: true,
        },
        ...(sort && {
          orderBy: { [sort]: order || 'asc' },
        }),
      });

      return redeemLogs.map((redeemLog) => {
        const extras = parseJsonField(redeemLog.Beneficiary?.extras);
        const info = parseJsonField(redeemLog.info);

        const amountDisbursed =
          redeemLog.status === 'COMPLETED'
            ? (redeemLog.amount || 0) * ONE_TOKEN_VALUE
            : 0;

        // Name and phone come only from the beneficiary extras synced from
        // the project; absent values render as '-' in the PDF.
        const firstName = extras?.firstName || '';
        const lastName = extras?.lastName || '';
        const fallbackName =
          typeof extras?.name === 'string' ? extras.name : '';
        const beneficiaryName =
          `${firstName} ${lastName}`.trim() || fallbackName || '';
        const beneficiaryPhone =
          extras?.phone || redeemLog.Beneficiary?.phone || '';
        const photoUrls = this.extractPhotoUrls(info);
        const photoUrl = photoUrls[0] ?? null;
        const infoNote = this.buildPayoutInfoNote(info);

        return {
          uuid: redeemLog.uuid,
          'Beneficiary First Name': firstName,
          'Beneficiary Last Name': lastName,
          'Phone number': beneficiaryPhone,
          'Amount Disbursed': amountDisbursed,
          photoUrl,
          photoUrls,
          beneficiaryName,
          beneficiaryPhone,
          municipality: extras?.municipality,
          district: extras?.district || extras?.location,
          ward: extras?.ward || extras?.ward_number,
          tole: extras?.tole,
          governmentIdNumber:
            extras?.govtIDNumber || extras?.governmentId
              ? String(extras.govtIDNumber || extras.governmentId)
              : '',
          infoNote,
        };
      });
    } catch (error) {
      this.logger.error(
        `Failed to export payout logs for PDF: ${error.message}`,
        error.stack
      );
      if (error instanceof RpcException) throw error;
      throw new RpcException(error.message);
    }
  }

  /**
   * Generate the CVA payout logs PDF server-side (table only, no header)
   * and return it as base64 for download. Honors the same filters as the
   * log list; missing photo evidence leaves the cell blank (or shows the
   * info note) and never fails generation.
   */
  async exportPayoutLogsPdfFile(
    payload: ExportPayoutLogsPdfFileDto
  ): Promise<PayoutLogsPdfFile> {
    const { payoutUUID } = payload;

    this.logger.log(
      `Generating payout logs PDF file for payout: ${payoutUUID}`
    );

    try {
      const rows = await this.getPayoutLogsPdfRows(payload);

      const buffer = await buildPayoutLogsPdf(rows);

      return toPayoutLogsPdfFile(buffer, payoutUUID);
    } catch (error) {
      this.logger.error(
        `Failed to generate payout logs PDF file: ${error.message}`,
        error.stack
      );
      if (error instanceof RpcException) throw error;
      throw new RpcException(error.message);
    }
  }

  private async getFilteredFspRedeems(params: {
    payoutUUID: string;
    transactionType?: PayoutTransactionType;
    transactionStatus?: PayoutTransactionStatus;
    search?: string;
  }) {
    const { payoutUUID, transactionType, transactionStatus, search } = params;

    const allRedeems = await this.prisma.beneficiaryRedeem.findMany({
      where: {
        payoutId: payoutUUID,
        ...(transactionType && { transactionType }),
        ...(transactionStatus && { status: transactionStatus }),
        ...(search && {
          OR: [
            {
              beneficiaryWalletAddress: {
                contains: search,
                mode: 'insensitive',
              },
            },
            { txHash: { contains: search, mode: 'insensitive' } },
            {
              info: {
                path: ['error'],
                string_contains: search,
              },
            },
            {
              Vendor: {
                walletAddress: { contains: search, mode: 'insensitive' },
              },
            },
            {
              Beneficiary: {
                phone: { contains: search, mode: 'insensitive' },
              },
            },
          ],
        }),
      },
      include: {
        Beneficiary: true,
        Vendor: true,
        payout: true,
      },
    });

    // Group by beneficiary wallet address
    const redeemsByWallet = allRedeems.reduce((acc, redeem) => {
      const walletAddress = redeem.beneficiaryWalletAddress;
      if (!acc[walletAddress]) {
        acc[walletAddress] = {
          TOKEN_TRANSFER: null,
          FIAT_TRANSFER: null,
        };
      }
      acc[walletAddress][redeem.transactionType] = redeem;
      return acc;
    }, {} as Record<string, any>);

    // Apply filtering logic
    const filteredRedeems = [];
    for (const walletAddress in redeemsByWallet) {
      const walletRedeems = redeemsByWallet[walletAddress];
      if (walletRedeems.FIAT_TRANSFER) {
        filteredRedeems.push(walletRedeems.FIAT_TRANSFER);
      } else if (walletRedeems.TOKEN_TRANSFER) {
        if (
          walletRedeems.TOKEN_TRANSFER.status !== 'TOKEN_TRANSACTION_COMPLETED'
        ) {
          filteredRedeems.push(walletRedeems.TOKEN_TRANSFER);
        }
      }
    }

    return filteredRedeems;
  }

  private async getFromSettings(key: string): Promise<any> {
    try {
      const settings = await this.prisma.setting.findUnique({
        where: {
          name: key,
        },
      });

      if (!settings?.value) {
        throw new RpcException({
          message: `${key} not found`,
          code: 'SETTING_KEY_NOT_FOUND',
          params: { key },
        });
      }

      return settings.value;
    } catch (error) {
      if (error instanceof RpcException) throw error;
      this.logger.error(`Error getting setting ${key}: ${error.message}`);
      throw error;
    }
  }
}
