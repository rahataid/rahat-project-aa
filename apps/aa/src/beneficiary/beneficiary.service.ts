import { forwardRef, Inject, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ClientProxy, RpcException } from '@nestjs/microservices';
import { SdpClient } from '@rahataid/stellar-sdp';
import { paginator, PaginatorTypes, PrismaService } from '@rumsan/prisma';
import { UUID } from 'crypto';
import { lastValueFrom, timeout } from 'rxjs';
import { BQUEUE, CORE_MODULE, EVENTS, JOBS } from '../constants';
import {
  AddTokenToGroup,
  AssignBenfGroupToProject,
  CreateBeneficiaryDto,
  CreateBulkBeneficiaryDto,
  CreateBenfAddGroupToProjectDto,
} from './dto/create-beneficiary.dto';
import { GetBenfGroupDto, getGroupByUuidDto } from './dto/get-group.dto';
import { UpdateBeneficiaryDto } from './dto/update-beneficiary.dto';
import { InjectQueue } from '@nestjs/bull';
import { Job, Queue } from 'bull';
import { UpdateBeneficiaryGroupTokenDto } from './dto/update-benf-group-token.dto';
import {
  ApprovalRequest,
  GroupPurpose,
  PayoutType,
  Prisma,
} from '@prisma/client';
import { QrPdfService } from './qr-pdf.service';
import axios from 'axios';
import { SettingsService } from '@rumsan/settings';
import { ethers } from 'ethers';
import { PayoutsService } from '../payouts/payouts.service';
import { REDEEM_COMPLETED_STATUSES } from '../utils/getBeneficiaryRedemStatus';
import { createContractInstance } from '../utils/web3';
import { SseService } from '../sse/sse.service';
import {
  ExportGroupExcelDto,
  GenerateQrPdfDto,
  RegenerateQrPdfDto,
} from './dto/qr-pdf.dto';
import { ModuleRef } from '@nestjs/core';
import { StellarChainService } from '../chain/chain-services/stellar-chain.service';
import { StellarSponsorService } from '../stellar-sponsor/stellar-sponsor.service';
import { getOtpHash } from '../utils/hash';
import { withFamilySize } from '../utils/family-size';
import { AsyncQueueService } from '../queue/async-queue.service';
import { ApprovalsService } from '../approvals/approvals.service';
import {
  AllocationFormula,
  parseFormula,
  suggestAmounts,
} from '../allocation/formulas';
import {
  assertAllocationsMatch,
  getAllocations,
  getReturnAmounts,
} from '../allocation/allocation';

const paginate: PaginatorTypes.PaginateFunction = paginator({ perPage: 20 });
const BENEFICIARY_BATCH_SIZE = 500;
// ponytail: one multicall tx per batch, keep small to stay under gas/size limits
const TOKEN_ASSIGN_BATCH_SIZE = 30;
interface DataItem {
  groupId: UUID;
  [key: string]: any;
}

interface PaginateResult<T> {
  data: T[];
  meta: any;
}

interface GroupBeneficiaryExcelRow {
  name: string;
  phone: string;
  gender: string;
  government_id_number: string;
  address: string;
  otp: string;
}

@Injectable()
export class BeneficiaryService {
  private rsprisma;
  private readonly logger = new Logger(BeneficiaryService.name);
  private sdpClient: SdpClient | null = null;
  constructor(
    protected prisma: PrismaService,
    private readonly settingsService: SettingsService,
    @Inject(CORE_MODULE) private readonly client: ClientProxy,
    @InjectQueue(BQUEUE.CONTRACT) private readonly contractQueue: Queue,
    @InjectQueue(BQUEUE.BENEFICIARY) private readonly beneficiaryQueue: Queue,
    // target queue for RECEIVER_PHONE_SYNC jobs enqueued from syncBeneficiaryGroupData
    @InjectQueue(BQUEUE.STELLAR_SDP) private readonly stellarSdpQueue: Queue,
    private eventEmitter: EventEmitter2,
    @Inject(forwardRef(() => PayoutsService))
    private readonly payoutService: PayoutsService,
    private readonly qrPdfService: QrPdfService,
    private readonly sseService: SseService,
    private readonly moduleRef: ModuleRef,
    private readonly asyncQueueService: AsyncQueueService,
    private readonly approvalsService: ApprovalsService
  ) {
    this.rsprisma = prisma.rsclient;
  }

  initiateQrPdf(payload: GenerateQrPdfDto) {
    return this.qrPdfService.initiateQrPdf(payload);
  }

  regenerateQrPdf(payload: RegenerateQrPdfDto) {
    return this.qrPdfService.regenerateQrPdf(payload);
  }

  getQrPdf(groupId: string) {
    return this.qrPdfService.getJobStatus(groupId);
  }

  async exportGroupBeneficiariesExcel(
    payload: ExportGroupExcelDto
  ): Promise<Record<string, any>[]> {
    const {
      groupId,
      includeOtp = true,
      onlyUnphonedBeneficiaries = false,
      excelFields = [],
    } = payload;
    const requested = excelFields;

    const withOtp = includeOtp !== false;

    const links = await this.prisma.beneficiaryToGroup.findMany({
      where: { groupId },
      include: {
        beneficiary: {
          select: {
            uuid: true,
            walletAddress: true,
            phone: true,
            gender: true,
            extras: true,
          },
        },
      },
    });

    const wallets = links
      .map((l) => l.beneficiary?.walletAddress)
      .filter((address): address is string => !!address);

    const otpMap: Record<string, string> = withOtp
      ? Object.fromEntries(
          (
            await this.prisma.otp.findMany({
              where: { walletAddress: { in: wallets } },
              select: { walletAddress: true, otp: true },
            })
          ).map((o) => [o.walletAddress, o.otp ?? ''])
        )
      : {};

    const rows: Record<string, any>[] = [];
    for (const { beneficiary: ben } of links) {
      if (!ben) continue;

      const extras = (ben.extras as Record<string, unknown>) ?? {};

      const rawPhone = ben.phone || (extras.phone as string) || '';
      const isRandomPhone = rawPhone.startsWith('+000');
      if (onlyUnphonedBeneficiaries && !isRandomPhone) continue;

      const syncedLocation =
        typeof extras.location === 'string' ? extras.location.trim() : '';
      const base: Record<string, any> = {
        name:
          typeof extras.name === 'string' && extras.name.trim()
            ? extras.name.trim()
            : `${
                typeof extras.firstName === 'string' ? extras.firstName : ''
              } ${
                typeof extras.lastName === 'string' ? extras.lastName : ''
              }`.trim(),
        phone: isRandomPhone
          ? ''
          : (rawPhone.startsWith('+977') ? rawPhone.slice(4) : rawPhone) || '',
        gender: ben.gender ?? 'UNKNOWN',
        address:
          syncedLocation ||
          [
            extras.district,
            extras.municipality,
            extras.ward ? `Ward ${extras.ward}` : null,
            extras.tole_name,
          ]
            .filter(Boolean)
            .join(', '),
        ...(withOtp ? { otp: otpMap[ben.walletAddress ?? ''] ?? '' } : {}),
      };

      const baseByLower = new Set(
        Object.keys(base).map((k) => k.toLowerCase())
      );
      for (const field of requested) {
        const lower = field.toLowerCase();
        if (baseByLower.has(lower)) continue;
        if (lower === 'otp' && !withOtp) continue;
        if (lower === 'walletaddress') {
          base[field] = ben.walletAddress ?? '';
          continue;
        }
        const extraKey = Object.keys(extras).find(
          (k) => k.toLowerCase() === lower
        );
        if (!extraKey) continue;
        const value = extras[extraKey];
        if (value === undefined || value === null) continue;
        const strValue = String(value).trim();
        if (!strValue) continue;
        base[field] = strValue;
      }
      rows.push(base);
    }

    return rows;
  }

  async getAllBenfs() {
    this.logger.debug('Fetching all beneficiaries');
    return this.prisma.beneficiary.findMany();
  }

  async getCount() {
    this.logger.debug('Getting active beneficiary count');
    return this.prisma.beneficiary.count({
      where: {
        deletedAt: null,
      },
    });
  }

  async getBenfBetweenIds(startId: number, endId: number) {
    this.logger.debug(`Fetching beneficiaries between ids ${startId}-${endId}`);
    return this.prisma.beneficiary.findMany({
      where: {
        id: {
          gte: startId,
          lte: endId,
        },
      },
    });
  }

  async create(dto: CreateBeneficiaryDto) {
    this.logger.debug('Creating beneficiary');
    const { isVerified, ...rest } = dto;
    const rdata = await this.rsprisma.beneficiary.create({
      data: { ...rest, extras: withFamilySize(rest.extras) },
    });
    this.logger.log(`Beneficiary created: ${rdata.uuid}`);
    this.eventEmitter.emit(EVENTS.BENEFICIARY_CREATED);
    await this.seedOtpsForBeneficiaries([dto]);
    return rdata;
  }

  async createBulk(dto: CreateBulkBeneficiaryDto) {
    const { beneficiaries } = dto;
    this.logger.debug(
      `Creating bulk beneficiaries, count: ${beneficiaries.length}`
    );

    const processedBeneficiaries = beneficiaries.map(
      ({ isVerified, ...rest }) => ({
        ...rest,
        extras: withFamilySize(rest.extras),
      })
    );

    const rdata = await this.rsprisma.beneficiary.createMany({
      data: processedBeneficiaries,
      skipDuplicates: true,
    });

    this.logger.log(`Bulk beneficiaries created: ${rdata.count}`);
    this.eventEmitter.emit(EVENTS.BENEFICIARY_CREATED);
    await this.seedOtpsForBeneficiaries(processedBeneficiaries);
    return rdata;
  }

  async createMany(dto) {
    this.logger.debug(
      `Creating many beneficiaries, count: ${dto?.length ?? 'unknown'}`
    );
    const rdata = await this.rsprisma.beneficiary.createMany({
      data: dto?.map((b) => ({ ...b, extras: withFamilySize(b.extras) })),
      skipDuplicates: true,
    });

    this.logger.log(`Beneficiaries created: ${rdata.count}`);
    this.eventEmitter.emit(EVENTS.BENEFICIARY_CREATED);

    return rdata;
  }

  async findAll(dto) {
    const { page, perPage, sort, order } = dto;
    this.logger.debug(
      `Finding all beneficiaries - page: ${page}, perPage: ${perPage}, sort: ${sort} ${order}`
    );

    const orderBy: Record<string, 'asc' | 'desc'> = {};
    orderBy[sort] = order;

    const projectData = await paginate(
      this.rsprisma.beneficiary,
      {
        where: {
          deletedAt: null,
        },
        orderBy,
      },
      {
        page,
        perPage,
      }
    );
    return this.client.send(
      { cmd: 'rahat.jobs.beneficiary.list_by_project' },
      projectData
    );
  }

  async getAllGroups(dto: GetBenfGroupDto) {
    this.logger.log('Getting all beneficiary groups data');
    const {
      page,
      perPage,
      sort,
      order,
      tokenAssigned,
      search,
      hasPayout,
      excludeGroupPurpose,
    } = dto;
    const orderBy: Record<string, 'asc' | 'desc'> = {};
    orderBy[sort] = order;

    const where: Prisma.BeneficiaryGroupsWhereInput = {
      AND: [
        { deletedAt: null },
        {
          ...(tokenAssigned === true
            ? { tokensReserved: { some: { isDisbursed: true } } }
            : tokenAssigned === false
            ? {
                OR: [
                  { tokensReserved: { none: {} } },
                  { tokensReserved: { some: { isDisbursed: true } } },
                ],
                groupPurpose: { not: GroupPurpose.COMMUNICATION },
              }
            : {}),
        },
        {
          ...(hasPayout === true
            ? { tokensReserved: { some: { payoutId: { not: null } } } }
            : hasPayout === false
            ? {
                tokensReserved: { some: { payoutId: null, isDisbursed: true } },
              }
            : {}),
        },
        {
          ...(search && {
            name: {
              contains: search,
              mode: 'insensitive',
            },
          }),
        },
        {
          ...(excludeGroupPurpose && {
            groupPurpose: { not: excludeGroupPurpose },
          }),
        },
      ],
    };

    const query = {
      where,
      include: {
        _count: {
          select: {
            beneficiaries: true,
          },
        },
        tokensReserved: true,
      },
      orderBy,
    };

    if (page === undefined || perPage === undefined) {
      const data = await this.prisma.beneficiaryGroups.findMany(query);

      return {
        data,
        meta: {
          total: data.length,
        },
      };
    }

    const benfGroups = await paginate(this.prisma.beneficiaryGroups, query, {
      page,
      perPage,
    });

    this.logger.debug(
      `Fetched ${benfGroups.data.length} groups, forwarding to project service`
    );

    // this code effect performance and this data is not needed for getAllGroups API, so commenting out for now. We can revisit if project service needs this data.
    // const res = await lastValueFrom(
    //   this.client.send(
    //     { cmd: 'rahat.jobs.beneficiary.list_group_by_project' },
    //     benfGroups
    //   )
    // );

    // res.data = res.data.map((group) => {
    //   let updatedGroup = group;
    //   benfGroups.data.forEach((benfGroup: any) => {
    //     if (group?.uuid === benfGroup?.uuid) {
    //       updatedGroup = {
    //         ...group,
    //         tokensReserved: benfGroup.tokensReserved,
    //       };
    //     }
    //   });
    //   return updatedGroup;
    // });

    return benfGroups;
  }

  async getAllGroupsByUuids(payload: getGroupByUuidDto) {
    this.logger.log('Fetching all beneficiary group by group uuids');
    const { uuids, selectField } = payload;
    this.logger.debug(
      `Group uuids: ${uuids.length}, selectFields: ${
        selectField?.join(',') ?? 'all'
      }`
    );
    try {
      let selectFields;

      if (selectField && selectField.length > 0) {
        // Convert fields array into an object for Prisma select
        selectFields = selectField.reduce((acc, field) => {
          acc[field] = true;
          return acc;
        }, {});
      }

      const groups = await this.prisma.beneficiaryGroups.findMany({
        where: {
          uuid: {
            in: uuids,
          },
        },
        ...(selectFields ? { select: selectFields } : {}),
      });

      this.logger.debug(`Found ${groups.length} groups`);
      return groups;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `Error fetching beneficiary groups by uuids: ${errMsg}`
      );
      throw new RpcException({
        message: `Error while fetching beneficiary groups by uuids. ${errMsg}`,
        code: 'FAILED_TO_FETCH_BENEFICIARY_GROUPS_BY_UUIDS',
        params: { message: errMsg },
      });
    }
  }

  async findByUUID(uuid: UUID) {
    this.logger.debug(`Finding beneficiary by UUID: ${uuid}`);
    return await this.rsprisma.beneficiary.findUnique({ where: { uuid } });
  }

  async findOne(payload) {
    const { uuid, data } = payload;
    this.logger.debug(`Finding beneficiary: ${uuid}`);
    const projectBendata = await this.rsprisma.beneficiary.findUnique({
      where: { uuid },
    });
    if (data) return { ...data, ...projectBendata };
    return projectBendata;
  }

  async findTokenDetails(payload) {
    const { uuid } = payload;
    this.logger.debug(`Fetching token details for beneficiary: ${uuid}`);
    const contractSettings = await this.prisma.setting.findUnique({
      where: {
        name: 'CONTRACT',
      },
    });
    const formattedValue = contractSettings?.value as any;
    const rahatTokenAddress = formattedValue?.RAHATTOKEN?.ADDRESS;
    this.logger.debug(`Using token address: ${rahatTokenAddress}`);
    const projectContract = await createContractInstance(
      'AAPROJECT',
      this.prisma.setting
    );
    const tokenContract = await createContractInstance(
      'RAHATTOKEN',
      this.prisma.setting
    );

    const tokenAllocation = await projectContract.benTokens.staticCall(
      rahatTokenAddress
    );
    const decimal = await tokenContract?.decimals.staticCall();
    const benDetails = await this.prisma.beneficiary.findUnique({
      where: {
        uuid,
      },
      select: {
        benTokens: true,
        latestAssignedTokens: true,
        BeneficiaryRedeem: {
          select: {
            amount: true,
          },
        },
      },
    });

    const redemeedToken = benDetails?.BeneficiaryRedeem?.reduce(
      (sum, item) => sum + Number(item.amount ?? item?.amount ?? 0),
      0
    );
    this.logger.debug(
      `Token details for ${uuid} - available: ${ethers.formatUnits(
        tokenAllocation,
        decimal
      )}, assigned: ${benDetails?.benTokens}, redeemed: ${redemeedToken}`
    );
    return {
      availableToken: ethers.formatUnits(tokenAllocation, decimal),
      assignedToken: benDetails?.benTokens,
      latestAssignedToken: benDetails?.latestAssignedTokens,
      redemmedToken: redemeedToken,
    };
  }

  async findOneBeneficiary(payload) {
    const { uuid, data } = payload;
    this.logger.debug(`Finding one beneficiary for project: ${uuid}`);
    const projectBendata = await this.rsprisma.beneficiary.findUnique({
      where: { uuid },
    });
    return this.client.send(
      { cmd: 'rahat.jobs.beneficiary.find_one_beneficiary' },
      projectBendata
    );
  }

  async findOneBeneficiaryByWalletAddress(walletAddress: string) {
    this.logger.debug('Finding beneficiary by wallet address');
    return this.rsprisma.beneficiary.findUnique({
      where: { walletAddress },
    });
  }

  async update(id: number, updateBeneficiaryDto: UpdateBeneficiaryDto) {
    this.logger.debug(`Updating beneficiary id: ${id}`);
    const rdata = await this.rsprisma.beneficiary.update({
      where: { id: id },
      data: {
        ...updateBeneficiaryDto,
        extras: withFamilySize(updateBeneficiaryDto.extras),
      },
    });

    this.logger.log(`Beneficiary updated: ${rdata.uuid}`);
    this.eventEmitter.emit(EVENTS.BENEFICIARY_UPDATED);

    return rdata;
  }

  async remove(payload: any) {
    const uuid = payload.uuid;
    this.logger.debug(`Removing beneficiary: ${uuid}`);
    const findUuid = await this.rsprisma.beneficiary.findUnique({
      where: {
        uuid,
      },
    });

    if (!findUuid) {
      this.logger.warn(`Beneficiary not found for removal: ${uuid}`);
      return 'OK';
    }

    const rdata = await this.rsprisma.beneficiary.update({
      where: {
        uuid,
      },
      data: {
        deletedAt: new Date(),
      },
    });

    this.logger.log(`Beneficiary soft-deleted: ${uuid}`);
    this.eventEmitter.emit(EVENTS.BENEFICIARY_REMOVED);

    return rdata;
  }

  // *****  beneficiary groups ********** //
  async getOneGroup(uuid: UUID) {
    // Existence check only — the actual data returned comes from the microservice call below,
    // not from this row. Previously this fetched the full group with every beneficiary's full
    // record joined in (include: beneficiaries.beneficiary) and then discarded it entirely, on
    // every call — including once per row in the getAllTokenReservations listing loop.
    const benfGroup = await this.prisma.beneficiaryGroups.findUnique({
      where: {
        uuid: uuid,
        deletedAt: null,
      },
      select: { uuid: true },
    });

    if (!benfGroup)
      throw new RpcException({
        message: 'Beneficiary group not found.',
        code: 'BENEFICIARY_GROUP_NOT_FOUND',
      });

    const data = await lastValueFrom(
      this.client.send(
        { cmd: 'rahat.jobs.beneficiary.get_one_group_by_project' },
        benfGroup.uuid
      )
    );

    return data;
  }

  // Batch worker for createBeneficiariesInBatches; the group is created before batches are queued.
  async createBenfAndAddGroupToProject(dto: CreateBenfAddGroupToProjectDto) {
    const { beneficiaries, beneficiaryGroupId } = dto;

    this.logger.debug(
      `Creating bulk beneficiaries, count: ${beneficiaries.length}`
    );

    const processedBeneficiaries: Prisma.BeneficiaryCreateManyInput[] =
      beneficiaries.map(
        ({
          uuid,
          walletAddress,
          phone,
          extras,
          gender,
          createdAt,
          updatedAt,
        }) => ({
          uuid,
          walletAddress,
          phone,
          extras: withFamilySize(extras),
          gender,
          createdAt,
          updatedAt,
        })
      );

    try {
      const { group, groupedBeneficiaries } = await this.prisma.$transaction(
        async (txn) => {
          const rdata = await txn.beneficiary.createMany({
            data: processedBeneficiaries,
            skipDuplicates: true,
          });

          this.logger.log(`Bulk beneficiaries created: ${rdata.count}`);

          await this.seedOtpsForBeneficiaries(processedBeneficiaries, txn);

          const group = await txn.beneficiaryGroups.findUniqueOrThrow({
            where: { uuid: beneficiaryGroupId },
          });

          const groupedBeneficiaries = await txn.beneficiaryToGroup.createMany({
            data: beneficiaries.map((beneficiary) => ({
              beneficiaryId: beneficiary.uuid,
              groupId: beneficiaryGroupId,
            })),
            skipDuplicates: true,
          });

          return { group, groupedBeneficiaries };
        },
        { timeout: 30000, maxWait: 10000 }
      );

      // Sponsor only this batch; the group-level event re-reads the whole group.
      this.eventEmitter.emit(EVENTS.BENEFICIARY_BATCH_ADDED_TO_GROUP, {
        groupUuid: beneficiaryGroupId,
        beneficiaries: beneficiaries.map((b) => ({
          beneficiaryId: b.uuid,
          walletAddress: b.walletAddress,
        })),
      });

      return { group, groupedBeneficiaries };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Error in group creation and addition: ${msg}`, err);

      throw new RpcException(`Error in group creation and addition: ${msg}`);
    }
  }

  async addGroupToProject(payload: AssignBenfGroupToProject) {
    const { beneficiaryGroupData } = payload;

    this.logger.debug(`The payload received is:`, payload);
    this.logger.debug(
      `Adding beneficiary group ${beneficiaryGroupData.uuid} to project`
    );
    const group = await this.prisma.beneficiaryGroups.create({
      data: {
        uuid: beneficiaryGroupData.uuid,
        name: beneficiaryGroupData.name,
        groupPurpose: beneficiaryGroupData.groupPurpose,
      },
    });

    this.logger.log(`Group is: `, group);

    const groupedBeneficiaries =
      await this.prisma.beneficiaryToGroup.createMany({
        data: beneficiaryGroupData.groupedBeneficiaries.map((beneficiary) => ({
          beneficiaryId: beneficiary.beneficiaryId,
          groupId: beneficiaryGroupData.uuid,
        })),
      });

    this.logger.debug(
      `New Beneficiary group ${group.name} added to project with ${groupedBeneficiaries.count} beneficiaries.`
    );

    this.eventEmitter.emit(EVENTS.BENEFICIARY_GROUP_ADDED_TO_PROJECT, {
      groupUuid: beneficiaryGroupData.uuid,
    });

    return {
      group,
      groupedBeneficiaries,
    };
  }

  /**
   * Called from the core repo (e.g. when a project closes) to tear down a
   * group's Stellar sponsorship. Just emits the event — StellarSponsorService
   * (stellar-sponsor.service.ts) picks it up, batches the group's
   * beneficiaries, and closes out their sponsored accounts (trustline close +
   * accountMerge) if the chain is Stellar and sponsorship is configured; a
   * no-op otherwise. This method doesn't touch beneficiary records directly.
   */
  async revokeSponsorshipForGroup(payload: { groupUuid: string }) {
    const { groupUuid } = payload;
    this.logger.debug(
      `Received revoke-sponsorship request for group ${groupUuid}`
    );

    this.eventEmitter.emit(EVENTS.BENEFICIARY_GROUP_SPONSORSHIP_REVOKE, {
      groupUuid,
    });

    return { groupUuid, queued: true };
  }

  /**
   * Called from the core repo to re-attempt Stellar sponsorship for a
   * group's not-yet-sponsored beneficiaries — e.g. after a transient
   * failure (insufficient sponsor balance, network error) is resolved.
   * Checks current status first via `getSponsorshipStatusForGroup` and:
   *  - no-ops if the chain isn't Stellar, or every beneficiary is already sponsored.
   *  - otherwise re-emits BENEFICIARY_GROUP_ADDED_TO_PROJECT, the same event
   *    that first triggers sponsorship. Safe to re-run: the underlying batch
   *    (`createSponsoredAccountsBatch`) already skips accounts it finds
   *    already sponsored, so already-sponsored beneficiaries in the group
   *    aren't touched again.
   * `no-wallet` beneficiaries are reported separately since retrying can
   * never fix them — they need a wallet address before sponsorship can even
   * be attempted.
   */
  async retrySponsorshipForGroup(payload: { groupUuid: string }) {
    const { groupUuid } = payload;
    this.logger.debug(
      `Received retry-sponsorship request for group ${groupUuid}`
    );

    const status = await this.getSponsorshipStatusForGroup({ groupUuid });

    if (!status.isStellarChain) {
      return {
        ...status,
        queued: false,
        reason: 'Chain is not Stellar — sponsorship does not apply',
      };
    }

    const retriable = status.pending + status.failed;
    if (retriable === 0) {
      return {
        ...status,
        queued: false,
        reason: 'No pending or failed beneficiaries to retry',
      };
    }

    this.logger.log(
      `Retrying sponsorship for group ${groupUuid}: ${retriable} beneficiary/ies eligible (pending: ${status.pending}, failed: ${status.failed}, no-wallet skipped: ${status.noWallet})`
    );
    this.eventEmitter.emit(EVENTS.BENEFICIARY_GROUP_ADDED_TO_PROJECT, {
      groupUuid,
    });

    return { ...status, queued: true, retrying: retriable };
  }

  /**
   * Reports Stellar sponsorship status for every beneficiary in a group, by
   * reading what StellarSponsorProcessor has already written to
   * `beneficiary.extras` — no live Stellar calls. Returns `isStellarChain:
   * false` with all counts zeroed (no DB scan) when the project's chain
   * isn't Stellar — sponsorship doesn't apply, so there's nothing to report.
   * Status per beneficiary:
   *  - `sponsored`: extras.stellarSponsored === true (extras.stellarSponsorAction says how — create/trustline-only/already-sponsored)
   *  - `failed`: extras.stellarSponsorError is set (the error message is the reason)
   *  - `no-wallet`: beneficiary has no walletAddress on file — was never even queued
   *  - `pending`: none of the above — not yet processed (queued-but-not-run and never-triggered both land here; this doesn't inspect live queue state)
   */
  async getSponsorshipStatusForGroup(payload: { groupUuid: string }) {
    const { groupUuid } = payload;

    if (!(await this.isStellarChain())) {
      return {
        groupUuid,
        isStellarChain: false,
        total: 0,
        sponsored: 0,
        pending: 0,
        failed: 0,
        noWallet: 0,
        accounts: [],
      };
    }

    const records = await this.prisma.beneficiaryToGroup.findMany({
      where: { groupId: groupUuid },
      select: {
        beneficiary: {
          select: { uuid: true, walletAddress: true, extras: true },
        },
      },
    });

    const accounts = records.map(({ beneficiary }) => {
      const extras = (beneficiary.extras as Record<string, unknown>) ?? {};
      const base = {
        beneficiaryId: beneficiary.uuid,
        walletAddress: beneficiary.walletAddress || null,
      };

      if (!beneficiary.walletAddress) {
        return {
          ...base,
          status: 'no-wallet' as const,
          reason: 'No wallet address on file',
        };
      }
      if (extras.stellarSponsored === true) {
        return {
          ...base,
          status: 'sponsored' as const,
          action: extras.stellarSponsorAction as string | undefined,
        };
      }
      if (typeof extras.stellarSponsorError === 'string') {
        return {
          ...base,
          status: 'failed' as const,
          reason: extras.stellarSponsorError,
          failedAt: extras.stellarSponsorFailedAt as string | undefined,
        };
      }
      return { ...base, status: 'pending' as const };
    });

    return {
      groupUuid,
      isStellarChain: true,
      total: accounts.length,
      sponsored: accounts.filter((a) => a.status === 'sponsored').length,
      pending: accounts.filter((a) => a.status === 'pending').length,
      failed: accounts.filter((a) => a.status === 'failed').length,
      noWallet: accounts.filter((a) => a.status === 'no-wallet').length,
      accounts,
    };
  }

  private async isStellarChain(): Promise<boolean> {
    try {
      const chainSettings = await this.settingsService.getPublic(
        'CHAIN_SETTINGS'
      );
      return (chainSettings?.value as any)?.type === 'stellar';
    } catch (err: any) {
      this.logger.warn(`Failed to load CHAIN_SETTINGS: ${err?.message}`);
      return false;
    }
  }

  async checkIsTokenAlreadyAssigned(groupId: UUID) {
    this.logger.debug(`Checking token assignment for group: ${groupId}`);
    const group = await this.getOneGroup(groupId);

    const benfIdsAndWalletAddress = group.groupedBeneficiaries.map(
      (d: any) => ({
        uuid: d?.Beneficiary?.uuid,
        walletAddress: d?.Beneficiary?.walletAddress,
      })
    );

    const tokenAssignedBenfWallet: string[] = [];
    const foundAssignedBenf: string[] = [];
    const fiatRedeemNotCompleted: string[] = [];

    for (const benf of benfIdsAndWalletAddress) {
      // Step 1: get all groups this benf belongs to that have any token record
      const tokenAssignedGroups = await this.prisma.beneficiaryGroups.findMany({
        where: {
          tokensReserved: { some: {} },
          beneficiaries: { some: { beneficiaryId: { equals: benf.uuid } } },
        },
        include: { tokensReserved: { include: { payout: true } } },
      });

      if (tokenAssignedGroups.length === 0) continue;

      // Step 2: check across all groups - if ANY group has a NOT_DISBURSED token → blocked
      const hasNotDisbursed = tokenAssignedGroups.some((g) =>
        g.tokensReserved.some((t) => t.isDisbursed === false)
      );

      if (hasNotDisbursed) {
        tokenAssignedBenfWallet.push(benf.walletAddress);
        continue;
      }

      // Step 3: all tokens are DISBURSED — check payout status for each disbursed token
      const disbursedTokens = tokenAssignedGroups.flatMap((g) =>
        g.tokensReserved.filter((t) => t.isDisbursed)
      );
      console.log(disbursedTokens);

      for (const token of disbursedTokens) {
        // no payout created yet → still blocked
        if (!token.payoutId) {
          console.log('No payout', token);
          tokenAssignedBenfWallet.push(benf.walletAddress);
          break;
        }

        const payout = token.payout;

        if (payout && (payout.extras as any)?.skippedAt) {
          // explicitly skipped (skipOldPayoutForRemaining) — never blocks, whatever its status
          continue;
        }

        if (!payout || payout.status === 'NOT_STARTED') {
          console.log('Not started', benf.walletAddress);
          tokenAssignedBenfWallet.push(benf.walletAddress);
          break;
        }

        if (payout.status === 'COMPLETED' || payout.status === 'CANCELLED') {
          // this cycle is fully done — benf is eligible for a new assignment
          continue;
        }

        // payout in progress — first check token transaction is completed
        const tokenRedeem = await this.prisma.beneficiaryRedeem.findFirst({
          where: {
            beneficiaryWalletAddress: benf.walletAddress,
            payoutId: payout.uuid,
            status: 'TOKEN_TRANSACTION_COMPLETED',
          },
        });

        if (!tokenRedeem) {
          foundAssignedBenf.push(benf.walletAddress);
          break;
        }

        // token done — check fiat/cash redeem is also completed
        const fiatRedeem = await this.prisma.beneficiaryRedeem.findFirst({
          where: {
            beneficiaryWalletAddress: benf.walletAddress,
            payoutId: payout.uuid,
            status: { in: ['FIAT_TRANSACTION_COMPLETED', 'COMPLETED'] },
          },
        });

        if (!fiatRedeem) {
          fiatRedeemNotCompleted.push(benf.walletAddress);
          break;
        }
      }
    }

    if (tokenAssignedBenfWallet.length > 0 || foundAssignedBenf.length > 0) {
      this.logger.warn(
        `Token conflict found for group: ${groupId} — NOT_DISBURSED: ${tokenAssignedBenfWallet.length}, pending token redeem: ${foundAssignedBenf.length}, pending fiat redeem: ${fiatRedeemNotCompleted.length}`
      );
      return {
        isAssignable: false,
        status: 'error',
        message:
          'Tokens have already been assigned to the following beneficiaries wallet addresses',
        code: 'TOKENS_ALREADY_ASSIGNED',
        tokenAssignedBenfWallet,
        foundAssignedBenf,
        groupName: group.name,
      };
    }

    this.logger.debug(`No token conflicts found for group: ${groupId}`);
    return {
      isAssignable: true,
      status: 'success',
      message: 'No tokens have been assigned yet. Tokens can be assigned.',
      groupName: group.name,
      fiatRedeemNotCompleted,
    };
  }

  /**
   * Closes the group's open payout(s) so the group can be reserved again:
   * marks remaining beneficiaries' unfinished redeems CANCELLED and stamps
   * payout.extras.skippedAt (honoured by checkIsTokenAlreadyAssigned) — DB only, so the
   * new reservation + payout proceed immediately. Returning their tokens to the
   * distribution wallet runs in the background queue; progress/failure is recorded on
   * payout.extras.tokenReturn.
   */
  private async skipOldPayoutForRemaining(groupUuid: string, user?: any) {
    if (!(await this.isStellarChain())) {
      this.logger.warn(
        `[SkipOldPayout] group=${groupUuid} rejected: only supported on Stellar chain`
      );
      throw new RpcException({
        message:
          'skipOldPayoutForRemaining is only supported on Stellar chain.',
        code: 'SKIP_OLD_PAYOUT_STELLAR_ONLY',
      });
    }

    const tokens = await this.prisma.beneficiaryGroupTokens.findMany({
      where: { groupId: groupUuid, isDisbursed: true, payoutId: { not: null } },
      include: { payout: { include: { beneficiaryRedeem: true } } },
    });
    const openPayouts = tokens.flatMap((t) =>
      t.payout &&
      t.payout.status !== 'COMPLETED' &&
      !(t.payout.extras as any)?.skippedAt
        ? [
            {
              payout: t.payout,
              numberOfTokens: t.numberOfTokens,
              allocations: t.allocations,
            },
          ]
        : []
    );

    if (!openPayouts.length) {
      this.logger.log(
        `[SkipOldPayout] group=${groupUuid} step 1/4 nothing to skip (${tokens.length} disbursed token(s) checked, none with an open payout)`
      );
      return;
    }
    this.logger.log(
      `[SkipOldPayout] group=${groupUuid} step 1/4 found ${
        openPayouts.length
      } open payout(s): ${openPayouts
        .map((o) => `${o.payout.uuid}[${o.payout.status}]`)
        .join(', ')}`
    );

    const group = await this.getOneGroup(groupUuid as UUID);
    const members: { uuid: string; walletAddress: string }[] = (
      group.groupedBeneficiaries ?? []
    )
      .map((d: any) => d?.Beneficiary)
      .filter((b: any) => b?.walletAddress);
    const wallets = members.map((m) => m.walletAddress);

    const chain = this.moduleRef.get(StellarChainService, { strict: false });
    const PAID = ['COMPLETED', 'FIAT_TRANSACTION_COMPLETED'];
    const skippedAt = new Date().toISOString();

    for (const { payout, numberOfTokens, allocations } of openPayouts) {
      const startedAt = Date.now();
      const redeems = payout.beneficiaryRedeem;
      // per-beneficiary amount of the old reservation; caps the return so tokens from the
      // new reservation (possibly disbursed before the job runs) are never taken back
      const amountPerWallet = wallets.length
        ? numberOfTokens / wallets.length
        : 0;
      const paid = new Set(
        redeems
          .filter((r) => PAID.includes(r.status))
          .map((r) => r.beneficiaryWalletAddress)
      );
      const remaining = wallets.filter((w) => !paid.has(w));
      const amountByWallet = allocations
        ? getReturnAmounts({ numberOfTokens, allocations }, members, remaining)
        : undefined;
      this.logger.log(
        `[SkipOldPayout] payout=${payout.uuid} step 2/4 ${
          wallets.length
        } beneficiaries: ${paid.size} already paid (kept), ${
          remaining.length
        } remaining (to cancel + return); old reservation ${numberOfTokens} tokens => cap ${
          amountByWallet ? 'saved amount' : amountPerWallet
        }/wallet`
      );

      const skipInfo = { skipReason: 'skipOldPayoutForRemaining', skippedAt };
      const remainingSet = new Set(remaining);
      const hasRow = new Set(redeems.map((r) => r.beneficiaryWalletAddress));

      // Bulk statements only: an interactive tx looping one update per beneficiary blows the
      // default 5s tx timeout at ~1000 beneficiaries.
      const toCancel = redeems
        .filter(
          (r) =>
            remainingSet.has(r.beneficiaryWalletAddress) &&
            !PAID.includes(r.status) &&
            r.status !== 'CANCELLED'
        )
        .map((r) => r.uuid);
      const missing = remaining.filter((w) => !hasRow.has(w));
      const cancelled = toCancel.length;
      const created = missing.length;

      await this.prisma.$transaction(
        async (tx) => {
          if (toCancel.length) {
            await tx.beneficiaryRedeem.updateMany({
              where: { uuid: { in: toCancel } },
              data: { status: 'CANCELLED', isCompleted: false },
            });
          }

          tx.payouts.update({
            where: { uuid: payout.uuid },
            data: { status: 'COMPLETED' },
          });

          if (missing.length) {
            await tx.beneficiaryRedeem.createMany({
              data: missing.map((w) => ({
                beneficiaryWalletAddress: w,
                amount: amountByWallet
                  ? amountByWallet[w] ?? 0
                  : Math.round(amountPerWallet),
                transactionType:
                  payout.type === 'VENDOR'
                    ? ('VENDOR_REIMBURSEMENT' as const)
                    : ('FIAT_TRANSFER' as const),
                status: 'CANCELLED' as const,
                isCompleted: false,
                payoutId: payout.uuid,
                info: skipInfo,
              })),
            });
          }

          await tx.payouts.update({
            where: { uuid: payout.uuid },
            data: {
              extras: {
                ...((payout.extras as object) ?? {}),
                skippedAt,
                skippedBy: user?.name,
                skipReason: skipInfo.skipReason,
                tokenReturn: {
                  status: 'QUEUED',
                  updatedAt: skippedAt,
                },
              },
            },
          });
        },
        { timeout: 60000, maxWait: 10000 }
      );

      this.logger.log(
        `[SkipOldPayout] payout=${payout.uuid} step 3/4 DB committed in ${
          Date.now() - startedAt
        }ms: ${cancelled} redeem(s) set to CANCELLED, ${created} CANCELLED row(s) created, skippedAt stamped`
      );
      await this.payoutService.checkAndCompletePayout(payout.uuid);

      try {
        await chain.queueReturnTokens({
          payoutUuid: payout.uuid,
          wallets: remaining,
          ...(amountByWallet ? { amountByWallet } : { amountPerWallet }),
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
      this.logger.log(
        `[SkipOldPayout] payout=${
          payout.uuid
        } step 4/4 token return queued for ${
          remaining.length
        } wallet(s); total ${
          Date.now() - startedAt
        }ms in request. Track via payout.extras.tokenReturn`
      );
    }
  }

  async suggestAllocation(payload: {
    beneficiaryGroupId: string;
    totalTokensReserved?: number;
  }) {
    const { beneficiaryGroupId, totalTokensReserved } = payload;

    const benfGroup = await this.prisma.beneficiaryGroups.findUnique({
      where: { uuid: beneficiaryGroupId },
    });

    if (!benfGroup) {
      this.logger.warn(`Beneficiary group not found: ${beneficiaryGroupId}`);
      throw new RpcException({
        message: 'Beneficiary group not found.',
        code: 'BENEFICIARY_GROUP_NOT_FOUND',
      });
    }

    const members = await this.getAllocationMembers(beneficiaryGroupId);
    const formula = await this.getAllocationFormula();

    const amounts = suggestAmounts(members, formula, totalTokensReserved);
    const allocations = Object.entries(amounts).map(
      ([beneficiaryId, amount]) => ({ beneficiaryId, amount })
    );

    return {
      allocations,
      total: allocations.reduce((sum, a) => sum + a.amount, 0),
    };
  }

  // Suggest and reserve must see the same members in the same order.
  private async getAllocationMembers(groupId: string) {
    const rows = await this.prisma.beneficiaryToGroup.findMany({
      where: { groupId, beneficiary: { deletedAt: null } },
      select: { beneficiary: { select: { uuid: true, extras: true } } },
      // Fixed order so rounding leftovers land on the same people every time.
      orderBy: { id: 'asc' },
    });
    return rows.map((row) => row.beneficiary);
  }

  private async getAllocationFormula(): Promise<AllocationFormula> {
    const name = 'ALLOCATION_FORMULA_SETTINGS';
    let value: unknown;
    try {
      ({ value } = await this.settingsService.getPublic(name));
    } catch (error) {
      // A setting that was never created means equal; other errors don't.
      if (error?.message === `Public setting '${name}' not found`) {
        return parseFormula(undefined);
      }
      throw error;
    }
    return parseFormula(value);
  }

  async reserveTokenToGroup(payload: AddTokenToGroup) {
    const {
      beneficiaryGroupId,
      title,
      totalTokensReserved,
      allocations: submitted,
      user,
      isPayoutIntegrated,
      skipOldPayoutForRemaining,
      params,
    } = payload;

    this.logger.debug(
      `Reserving ${totalTokensReserved} tokens for group: ${beneficiaryGroupId}`
    );

    const isAlreadyReserved =
      await this.prisma.beneficiaryGroupTokens.findFirst({
        where: { groupId: beneficiaryGroupId, status: 'NOT_DISBURSED' },
      });

    if (isAlreadyReserved) {
      this.logger.warn(
        `Token already reserved for group: ${beneficiaryGroupId}`
      );
      throw new RpcException({
        message: 'Token already reserved.',
        code: 'TOKEN_ALREADY_RESERVED',
      });
    }

    const benfGroup = await this.prisma.beneficiaryGroups.findUnique({
      where: {
        uuid: beneficiaryGroupId,
      },
    });

    if (!benfGroup) {
      this.logger.warn(`Beneficiary group not found: ${beneficiaryGroupId}`);
      throw new RpcException({
        message: 'Beneficiary group not found.',
        code: 'BENEFICIARY_GROUP_NOT_FOUND',
      });
    }

    const allowedPurposes: (GroupPurpose | null)[] = [
      GroupPurpose.BANK_TRANSFER,
      GroupPurpose.MOBILE_MONEY,
      GroupPurpose.GENERAL,
    ];

    if (!allowedPurposes.includes(benfGroup.groupPurpose)) {
      this.logger.warn(
        `Invalid group purpose ${benfGroup.groupPurpose} for group: ${beneficiaryGroupId}`
      );
      throw new RpcException({
        message: `Invalid group purpose ${benfGroup.groupPurpose}. Allowed purposes: BANK_TRANSFER, MOBILE_MONEY, GENERAL.`,
        code: 'INVALID_GROUP_PURPOSE_WITH_GENERAL',
        params: { purpose: benfGroup.groupPurpose },
      });
    }

    if (benfGroup.groupPurpose === GroupPurpose.GENERAL) {
      const isVendorWithGeneral = params?.type === PayoutType.VENDOR;
      const isNoPayoutWithGeneral = !isPayoutIntegrated;

      if (!isVendorWithGeneral && !isNoPayoutWithGeneral) {
        this.logger.warn(
          `Group purpose GENERAL not allowed for group: ${beneficiaryGroupId} with payout type: ${params?.type}, isPayoutIntegrated: ${isPayoutIntegrated}`
        );
        throw new RpcException({
          message: `Group purpose GENERAL is only allowed for VENDOR payouts. Received payout type: ${
            params?.type ?? 'none'
          }, `,
          code: 'GROUP_PURPOSE_GENERAL_ONLY_FOR_VENDOR_PAYOUTS',
          params: { payoutType: params?.type ?? 'none' },
        });
      }
    }

    const members = await this.getAllocationMembers(beneficiaryGroupId);

    // Checked before skip-old, which cannot be undone.
    let allocations: Record<string, number> | undefined;
    if (submitted) {
      const formula = await this.getAllocationFormula();
      allocations = suggestAmounts(members, formula, totalTokensReserved);
      // family_size ignores the total, so the reserved one must be checked too
      const total = Object.values(allocations).reduce((sum, a) => sum + a, 0);
      assertAllocationsMatch(
        submitted,
        total === totalTokensReserved ? allocations : {}
      );
    }

    // Must finish before the new reservation: GROUP_TOKEN_RESERVED_FOR_DISBURSE can
    // start disbursing immediately and the return would otherwise claw back new tokens.
    if (skipOldPayoutForRemaining) {
      this.logger.log(
        `[SkipOldPayout] group=${beneficiaryGroupId} START requested by ${user?.name} (new reservation: ${totalTokensReserved} tokens, payoutIntegrated=${isPayoutIntegrated})`
      );
      await this.skipOldPayoutForRemaining(beneficiaryGroupId, user);
      this.logger.log(
        `[SkipOldPayout] group=${beneficiaryGroupId} DONE -> continuing with assignment check and new reservation`
      );
    }

    const tokenAssignmentCheck = await this.checkIsTokenAlreadyAssigned(
      beneficiaryGroupId as UUID
    );

    if (!tokenAssignmentCheck.isAssignable) {
      return tokenAssignmentCheck;
    }

    const sponsorshipStatus = await this.getSponsorshipStatusForGroup({
      groupUuid: beneficiaryGroupId,
    });
    if (sponsorshipStatus.isStellarChain) {
      const notSponsored =
        sponsorshipStatus.total - sponsorshipStatus.sponsored;
      if (notSponsored > 0) {
        this.logger.warn(
          `Group ${beneficiaryGroupId} has ${notSponsored}/${sponsorshipStatus.total} beneficiary/ies not yet sponsored on Stellar (pending: ${sponsorshipStatus.pending}, failed: ${sponsorshipStatus.failed}, no-wallet: ${sponsorshipStatus.noWallet}) — refusing to reserve tokens`
        );
        throw new RpcException(
          'Beneficiary sponsorship is still in progress for this group. Please wait until all beneficiaries are sponsored before assigning funds.'
        );
      }
    }

    // Disburse-on-create sends the money without a person, so it is exempt from approval.
    const disbursesOnCreate = await this.settingsService
      .getPublic('DISBURSED_ON_CREATE')
      .then((setting) => setting?.value === true)
      .catch(() => false);
    let approval: ApprovalRequest | null = null;

    // Tx definies a single transaction with a number of operations that either all succeed or all fail together
    // Which is crucial for maintaining data integrity when reserving tokens and creating payouts.
    const createTokenReservation = this.prisma.$transaction(async (tx) => {
      const data = await tx.beneficiaryGroupTokens.create({
        data: {
          title,
          groupId: beneficiaryGroupId,
          numberOfTokens: totalTokensReserved,
          createdBy: user?.name,
          ...(allocations && { allocations }),
        },
      });

      // One update per distinct amount rather than one per beneficiary.
      const byAmount = new Map<number, string[]>();
      for (const [uuid, share] of getAllocations(
        { numberOfTokens: totalTokensReserved, allocations },
        members.map((member) => member.uuid)
      )) {
        const amount = Math.floor(share);
        byAmount.set(amount, [...(byAmount.get(amount) ?? []), uuid]);
      }
      for (const [amount, uuids] of byAmount) {
        await tx.beneficiary.updateMany({
          where: { uuid: { in: uuids } },
          data: { latestAssignedTokens: amount },
        });
      }

      this.logger.log(
        `Tokens reserved for group ${beneficiaryGroupId}: ${totalTokensReserved}`
      );

      if (user?.id && !disbursesOnCreate) {
        approval = await this.approvalsService.createRequest(
          {
            entityType: 'DISBURSEMENT',
            entityUuid: data.uuid,
            requestedBy: user,
          },
          tx
        );
      }

      if (isPayoutIntegrated && params) {
        this.logger.debug(
          `Creating integrated payout for group: ${beneficiaryGroupId}`
        );
        await this.payoutService.create(
          {
            type: params.type,
            groupId: data.uuid,
            mode: params.mode,
            extras: params.extras,
            payoutProcessorId: params.payoutProcessorId,
            status: params.status,
            user: user,
            disbursementStatus: 'NOT_DISBURSED',
          },
          tx as any
        );
      }

      this.eventEmitter.emit(EVENTS.TOKEN_RESERVED);
      this.eventEmitter.emit(EVENTS.GROUP_TOKEN_RESERVED_FOR_DISBURSE, {
        groupUuid: beneficiaryGroupId,
        groupName: benfGroup.name,
        title,
      });

      return {
        status: 'success',
        message: `Successfully reserved ${totalTokensReserved} tokens for group ${benfGroup.name}.`,
        pendingApproval: !!approval,
      };
    });
    await this.sseService.publishEvent('fund.event', createTokenReservation);
    const result = await createTokenReservation;
    if (approval) await this.approvalsService.notifyCreated(approval);
    return result;
  }

  async getAllTokenReservations(dto) {
    const { page, perPage, sort, order } = dto;
    this.logger.debug(
      `Fetching all token reservations - page: ${page}, perPage: ${perPage}`
    );

    const orderBy: Record<string, 'asc' | 'desc'> = {};
    orderBy[sort] = order;

    const { data, meta }: PaginateResult<DataItem> = await paginate(
      this.prisma.beneficiaryGroupTokens,
      {
        orderBy,
      },
      {
        page,
        perPage,
      }
    );

    this.logger.debug(
      `Fetched ${data.length} token reservations, enriching with group data`
    );

    const disburseOnCreate = await this.settingsService
      .getPublic('DISBURSED_ON_CREATE')
      .catch(() => null);

    const shouldSyncFromSdp =
      disburseOnCreate?.value === true &&
      (await this.isTokenPayoutPhaseActive());

    // FE only ever reads group.name and a beneficiary count (never individual
    // records), so fetch that directly from the local mirror table instead of
    // round-tripping to core for the full group + all beneficiaries per row.
    const groupIds = [...new Set(data.map((d) => d['groupId'] as string))];
    const groups = await this.prisma.beneficiaryGroups.findMany({
      where: { uuid: { in: groupIds } },
      select: {
        uuid: true,
        name: true,
        _count: { select: { beneficiaries: true } },
      },
    });
    const groupByUuid = new Map(groups.map((g) => [g.uuid, g]));

    const enriched = await Promise.all(
      data.map(async (d) => {
        const g = groupByUuid.get(d['groupId'] as string);
        const synced = shouldSyncFromSdp
          ? await this.syncDisbursementStatusFromSdp(d)
          : null;

        // `info` carries batchStatus (up to ~334 entries per group, with
        // error objects/gasUsed/retryCount/etc per batch) — FE doesn't read
        // it in this list view, drop it from the response entirely.
        const { info, ...rest } = d;

        return {
          ...rest,
          ...synced,
          group: g
            ? {
                uuid: g.uuid,
                name: g.name,
                // Shim: FE only reads groupedBeneficiaries.length, never the
                // records themselves. Keep that shape without shipping the
                // full 10k-row array — avoids a coordinated FE deploy.
                groupedBeneficiaries: { length: g._count.beneficiaries },
              }
            : null,
        };
      })
    );

    return {
      data: enriched,
      meta,
    };
  }

  private async isTokenPayoutPhaseActive(): Promise<boolean> {
    try {
      const projectInfo = await this.settingsService.getPublic('PROJECTINFO');
      const activeYear = (projectInfo?.value as any)?.['ACTIVE_YEAR'];
      const riverBasin = (projectInfo?.value as any)?.['RIVER_BASIN'];

      if (!activeYear || !riverBasin) {
        this.logger.warn(
          'Active year or river basin not found in PROJECTINFO settings'
        );
        return false;
      }

      const { isPayoutMethodPhaseActivated } = await lastValueFrom(
        this.client.send(
          { cmd: 'ms.jobs.phase.getPhasePayoutStatus' },
          { activeYear, riverBasin, disbursementMethod: 'TOKEN' }
        )
      );

      return Boolean(isPayoutMethodPhaseActivated);
    } catch (error) {
      this.logger.error(`Failed to check token payout phase status: ${error}`);
      return false;
    }
  }

  private async syncDisbursementStatusFromSdp(
    tokenReservation: DataItem
  ): Promise<Partial<DataItem> | null> {
    if (tokenReservation['status'] === 'DISBURSED') return null;

    const disbursementId = (tokenReservation['info'] as any)?.disbursement?.id;
    if (!disbursementId) return null;

    try {
      const sdpClient = await this.getSdpClient();
      const disbursement = await sdpClient.disbursements.get(disbursementId);
      const sdpStatus = disbursement.status?.toUpperCase();

      if (!sdpStatus || sdpStatus === tokenReservation['status']) return null;

      const isDisbursed = sdpStatus === 'COMPLETED';
      const status = isDisbursed
        ? 'DISBURSED'
        : sdpStatus === 'FAILED' || sdpStatus === 'ERROR'
        ? 'FAILED'
        : sdpStatus === 'STARTED'
        ? 'STARTED'
        : tokenReservation['status'];

      if (status === tokenReservation['status']) return null;

      const groupUuid = tokenReservation['groupId'];
      const info = {
        ...(tokenReservation['info'] as any),
        disbursement,
        ...(isDisbursed && { completedAt: new Date().toISOString() }),
      };

      // COMPLETED goes through markGroupTokenDisbursed so TOKEN_DISBURSED fires
      // exactly once, even when concurrent list requests (or the SDP
      // status-update job) race on the same token.
      const persist = isDisbursed
        ? this.markGroupTokenDisbursed({
            beneficiaryGroupTokenUuid: tokenReservation['uuid'],
            groupUuid,
            info,
          })
        : this.updateGroupToken({ groupUuid, status, isDisbursed, info });

      persist.catch((error) =>
        this.logger.error(
          `Failed to persist synced disbursement status for group ${groupUuid}: ${error}`
        )
      );

      return { status, isDisbursed };
    } catch (error) {
      this.logger.error(
        `Failed to sync SDP disbursement status for ${disbursementId}: ${error}`
      );
      return null;
    }
  }

  /**
   * Mirrors StellarChainService's private getDisbursementSettings() mode check
   * (chain-services/stellar-chain.service.ts:1849-1868) — kept local here to avoid
   * a cross-module dependency for a single settings read. Defaults to 'SDP' when
   * unconfigured, same as the chain service.
   *
   * EVM projects never create SDP receivers, so they report 'DIRECT' without
   * reading the Stellar setting. A missing CHAIN_SETTINGS counts as EVM, the
   * same default as ChainServiceRegistry.detectChainFromSettings().
   */
  private async getStellarDisbursementMode(): Promise<'SDP' | 'DIRECT'> {
    try {
      const chainSettings = await this.settingsService.getPublic(
        'CHAIN_SETTINGS'
      );
      const chainType = (chainSettings?.value as any)?.type;
      if (!chainType || String(chainType).toLowerCase() === 'evm') {
        return 'DIRECT';
      }
    } catch (error) {
      this.logger.warn(
        `CHAIN_SETTINGS not readable, treating chain as evm: ${
          (error as Error)?.message
        }`
      );
      return 'DIRECT';
    }

    try {
      const settings = await this.settingsService.getPublic(
        'STELLAR_DISBURSEMENT_SETTINGS'
      );
      const value = (settings?.value as Record<string, unknown>) || {};
      return value.STELLAR_DISBURSMENT_MODE === 'DIRECT' ? 'DIRECT' : 'SDP';
    } catch (error) {
      this.logger.warn(
        `STELLAR_DISBURSEMENT_SETTINGS not readable, defaulting to SDP: ${
          (error as Error)?.message
        }`
      );
      return 'SDP';
    }
  }

  private async getSdpClient(): Promise<SdpClient> {
    if (this.sdpClient) return this.sdpClient;

    const sdpSettings = await this.settingsService.getPublic('SDP_SETTINGS');
    if (!sdpSettings?.value) {
      throw new RpcException({
        message: 'SDP_SETTINGS not found in settings table',
        code: 'SDP_SETTINGS_NOT_FOUND',
      });
    }

    const config = sdpSettings.value as Record<string, string>;
    this.sdpClient = new SdpClient({
      sdpUrl: config.sdpUrl,
      tenantName: config.tenantName,
      apiKey: config.apiKey,
    });

    return this.sdpClient;
  }

  async getOneTokenReservation(payload) {
    const { uuid } = payload;
    this.logger.debug(`Fetching token reservation: ${uuid}`);
    const benfGroupToken = await this.prisma.beneficiaryGroupTokens.findUnique({
      where: {
        uuid: uuid,
      },
    });

    if (!benfGroupToken)
      throw new RpcException({
        message: 'Token reservation not found.',
        code: 'TOKEN_RESERVATION_NOT_FOUND',
      });

    // Everything the fund detail page renders lives in the AA DB — no core call, and only
    // uuid/beneficiaryId/walletAddress per member (no PII) goes to the browser.
    const benfGroup = await this.prisma.beneficiaryGroups.findUnique({
      where: { uuid: benfGroupToken.groupId, deletedAt: null },
      select: {
        name: true,
        beneficiaries: {
          where: { beneficiary: { deletedAt: null } },
          select: {
            uuid: true,
            beneficiaryId: true,
            beneficiary: { select: { walletAddress: true, extras: true } },
          },
        },
      },
    });
    if (!benfGroup)
      throw new RpcException({
        message: 'Beneficiary group not found.',
        code: 'BENEFICIARY_GROUP_NOT_FOUND',
      });

    // Pick fields explicitly so group fields can't overwrite the reservation's uuid/createdAt/updatedAt.
    // `Beneficiary` (capital B) keeps the response shape the UI already reads.
    return {
      ...benfGroupToken,
      name: benfGroup.name,
      groupedBeneficiaries: benfGroup.beneficiaries.map(
        ({ beneficiary, ...rest }) => ({
          ...rest,
          Beneficiary: beneficiary,
        })
      ),
    };
  }

  async getOneTokenReservationByGroupId(groupId: string) {
    this.logger.debug(`Fetching token reservation for group: ${groupId}`);
    const benfGroupToken = await this.prisma.beneficiaryGroupTokens.findFirst({
      where: { groupId: groupId },
      include: {
        beneficiaryGroup: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    return benfGroupToken;
  }

  async getReservationStats(payload) {
    this.logger.debug('Fetching reservation stats');
    const totalReservedTokens = await this.prisma.beneficiary.aggregate({
      _sum: {
        benTokens: true,
      },
    });
    this.logger.debug(
      `Total reserved tokens: ${totalReservedTokens._sum.benTokens}`
    );
    return {
      totalReservedTokens,
    };
  }

  async assignToken() {
    this.logger.log('Starting token assignment process');
    const allBenfs = await this.getCount();
    const batches = this.createBatches(allBenfs, TOKEN_ASSIGN_BATCH_SIZE);
    this.logger.debug(
      `Total beneficiaries: ${allBenfs}, batches: ${batches.length}`
    );

    if (!batches.length) {
      this.logger.warn('No batches to process for token assignment');
      return;
    }

    if (!(await this.isQueueReady(this.contractQueue))) {
      throw new RpcException(
        'Contract queue is not available. Aborting token assignment.'
      );
    }

    try {
      await Promise.all(
        batches.map((batch) =>
          this.contractQueue.add(JOBS.PAYOUT.ASSIGN_TOKEN, batch, {
            attempts: 3,
            removeOnComplete: true,
            backoff: {
              type: 'exponential',
              delay: 1000,
            },
          })
        )
      );
      this.logger.log(`Queued ${batches.length} token assignment batches`);
    } catch (error) {
      this.logger.error('Failed to queue token assignment batches', error);
      throw new RpcException(
        `Failed to queue token assignment: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }

  async updateGroupToken(
    payload: UpdateBeneficiaryGroupTokenDto & { groupUuid: string }
  ) {
    try {
      const { groupUuid, ...data } = payload;
      this.logger.debug(`Updating group token for group: ${groupUuid}`);

      const activeToken = await this.prisma.beneficiaryGroupTokens.findFirst({
        where: { groupId: groupUuid, isDisbursed: false },
        orderBy: { createdAt: 'desc' },
      });

      if (!activeToken)
        throw new RpcException({
          message: 'No active token found for group.',
          code: 'NO_ACTIVE_TOKEN_FOUND_FOR_GROUP',
        });

      const benfGroupToken = await this.prisma.beneficiaryGroupTokens.update({
        where: { uuid: activeToken.uuid },
        data: {
          ...data,
          updatedAt: new Date(),
        },
      });

      this.logger.log(
        `Group token ${benfGroupToken.uuid} updated to status: ${data.status}`
      );

      return benfGroupToken;
    } catch (error) {
      this.logger.error(`Error updating group token: ${error}`);
      throw error;
    }
  }

  /**
   * Marks one specific group token reservation as DISBURSED and emits
   * EVENTS.TOKEN_DISBURSED — exactly once per token.
   *
   * The update is conditional (`isDisbursed: false` in the WHERE clause), so
   * Postgres applies it for only one caller even when several race on the same
   * token (concurrent list-page SDP syncs, the SDP status-update job, Bull
   * retries). Only the caller whose update actually flipped the row gets
   * `true` and emits; everyone else is a silent no-op. Payout status will be
   * driven off this event, so a duplicate emit must never happen.
   *
   * Targets the reservation by its own uuid (not "latest undisbursed for the
   * group" like updateGroupToken) so a group with multiple reservations can't
   * have the wrong row marked.
   *
   * @returns true if this call transitioned the token to DISBURSED (and emitted).
   */
  async markGroupTokenDisbursed(params: {
    beneficiaryGroupTokenUuid: string;
    groupUuid: string;
    info?: Prisma.InputJsonValue;
  }): Promise<boolean> {
    const { beneficiaryGroupTokenUuid, groupUuid, info } = params;

    const { count } = await this.prisma.beneficiaryGroupTokens.updateMany({
      where: { uuid: beneficiaryGroupTokenUuid, isDisbursed: false },
      data: {
        status: 'DISBURSED',
        isDisbursed: true,
        ...(info !== undefined && { info }),
        updatedAt: new Date(),
      },
    });

    if (count !== 1) {
      this.logger.log(
        `Group token ${beneficiaryGroupTokenUuid} (group ${groupUuid}) already DISBURSED — skipping ${EVENTS.TOKEN_DISBURSED}`
      );
      return false;
    }

    this.logger.log(
      `Group token ${beneficiaryGroupTokenUuid} (group ${groupUuid}) marked DISBURSED — emitting ${EVENTS.TOKEN_DISBURSED}`
    );
    this.eventEmitter.emit(EVENTS.TOKEN_DISBURSED, { groupUuid });
    return true;
  }

  /**
   * Get disbursement progress for a group
   * Reads batchStatus from info JSON field in beneficiaryGroupTokens
   * Calculates progress metrics based on batch statuses
   /**
   * Get disbursement progress for a beneficiary group
   * Reads batch status from the info JSON field of the active token reservation
   * Returns detailed progress metrics including batch counts, beneficiary counts, and percentage
   * 
   * Why this approach:
   * - Uses existing info JSON field (no schema changes needed)
   * - Provides granular per-batch visibility for monitoring
   * - Calculates progress based on confirmed beneficiaries only
   * - Distinguishes between failed (exhausted retries) and retrying batches
   */
  async getDisbursementProgress(groupUuid: string) {
    this.logger.debug(`Fetching disbursement progress for group: ${groupUuid}`);
    // Get the active (not yet disbursed) token reservation for this group
    const groupToken = await this.getOneTokenReservationByGroupId(groupUuid);

    // If no token reservation or no info field, return default progress
    // This handles groups that haven't started disbursement yet
    if (!groupToken || !groupToken.info) {
      return {
        totalBatches: 0,
        completedBatches: 0,
        failedBatches: 0,
        pendingBatches: 0,
        disbursedBeneficiariesCount: 0,
        totalBeneficiaries: 0,
        progressPercent: 0,
        status: 'NOT_STARTED',
      };
    }

    // Parse info field (stored as JSON string in database)
    const info = groupToken.info as any;
    const batchStatus = info.batchStatus || [];
    // Get total batches from info or fallback to batchStatus length
    const totalBatches = info.totalBatches || batchStatus.length;
    // Get total beneficiaries from info or default to 0
    const totalBeneficiaries = info.totalBeneficiaries || 0;
    // Get already disbursed beneficiaries count from info
    // This is maintained by updateBatchStatus in the processor
    const disbursedCount = info.disbursedBeneficiariesCount || 0;

    // Count batches by status for detailed progress tracking
    // CONFIRMED = successfully disbursed on-chain
    const completedBatches = batchStatus.filter(
      (b: any) => b.status === 'CONFIRMED'
    ).length;
    // FAILED with retryCount >= 3 = exhausted all retries, permanently failed
    const failedBatches = batchStatus.filter(
      (b: any) => b.status === 'FAILED' && (b.retryCount || 0) >= 3
    ).length;
    // PENDING = waiting to be processed or currently processing
    const pendingBatches = batchStatus.filter(
      (b: any) => b.status === 'PENDING'
    ).length;
    // FAILED with retryCount < 3 = will be retried automatically
    const retryingBatches = batchStatus.filter(
      (b: any) => b.status === 'FAILED' && (b.retryCount || 0) < 3
    ).length;

    return {
      totalBatches,
      completedBatches,
      failedBatches,
      pendingBatches,
      retryingBatches,
      disbursedBeneficiariesCount: disbursedCount,
      totalBeneficiaries,
      // Progress percentage based on confirmed beneficiaries / total beneficiaries
      progressPercent:
        totalBeneficiaries > 0
          ? Math.round((disbursedCount / totalBeneficiaries) * 100)
          : 0,
      status: groupToken.status,
      isDisbursed: groupToken.isDisbursed,
      lastUpdated: info.lastUpdated,
    };
  }

  private async seedOtpsForBeneficiaries(
    beneficiaries: Array<{
      phone?: string;
      walletAddress?: string;
      [key: string]: any;
    }>,
    db: Prisma.TransactionClient = this.prisma
  ) {
    this.logger.debug(`Seeding OTPs for ${beneficiaries.length} beneficiaries`);
    const CHUNK_SIZE = 100;
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    const eligible = beneficiaries.filter((b) => b.phone);
    if (!eligible.length) return;

    const isDev = process.env.NODE_ENV !== 'production';
    let devHash: string | null = null;
    if (isDev) {
      devHash = getOtpHash('1234');
    }

    const otpRecords: Array<{
      phoneNumber: string;
      walletAddress?: string;
      otp: string;
      otpHash: string;
      amount: number;
      expiresAt: Date;
    }> = [];

    for (let i = 0; i < eligible.length; i += CHUNK_SIZE) {
      this.logger.debug(`Processing OTP seed chunk: ${i} to ${i + CHUNK_SIZE}`);
      const chunk = eligible.slice(i, i + CHUNK_SIZE);
      const chunkRecords = await Promise.all(
        chunk.map(async (b) => {
          const otp = isDev
            ? '1234'
            : Math.floor(1000 + Math.random() * 9000).toString();
          const otpHash = isDev ? devHash! : getOtpHash(otp);
          return {
            phoneNumber: b.phone!,
            ...(b.walletAddress ? { walletAddress: b.walletAddress } : {}),
            otp,
            otpHash,
            amount: 0,
            expiresAt,
          };
        })
      );
      otpRecords.push(...chunkRecords);
    }

    this.logger.debug(
      `Generated OTP records for ${otpRecords.length} beneficiaries, seeding to database`
    );
    await db.otp.createMany({
      data: otpRecords,
      skipDuplicates: true,
    });

    this.logger.log(`Seeded OTPs for ${otpRecords.length} beneficiaries`);
  }

  createBatches(total: number, batchSize: number, start = 1) {
    const batches: { size: number; start: number; end: number }[] = [];
    let elementsRemaining = total; // Track remaining elements to batch

    while (elementsRemaining > 0) {
      const end = start + Math.min(batchSize, elementsRemaining) - 1;
      const currentBatchSize = end - start + 1;

      batches.push({
        size: currentBatchSize,
        start: start,
        end: end,
      });

      elementsRemaining -= currentBatchSize; // Subtract batched elements
      start = end + 1; // Move start to the next element
    }

    return batches;
  }

  async updateBeneficiaryRedeem(
    uuid: string,
    payload: Prisma.BeneficiaryRedeemUpdateInput
  ) {
    try {
      this.logger.debug(`Updating beneficiary redeem: ${uuid}`);
      const beneficiaryRedeem = await this.prisma.beneficiaryRedeem.update({
        where: { uuid },
        data: payload,
      });

      this.logger.log(`Beneficiary redeem updated: ${beneficiaryRedeem.uuid}`);

      // single chokepoint for every caller of this helper (offramp, stellar
      // transfer processors, etc.) — catch payout completion at the real
      // write instead of relying on each call site to remember to check
      if (
        beneficiaryRedeem.payoutId &&
        REDEEM_COMPLETED_STATUSES.includes(payload.status as string)
      ) {
        await this.payoutService.checkAndCompletePayout(
          beneficiaryRedeem.payoutId
        );
      }

      return beneficiaryRedeem;
    } catch (error) {
      this.logger.error(`Error updating beneficiary redeem: ${error}`);
      throw error;
    }
  }

  async updateBeneficiaryRedeemBulk(
    uuids: string[],
    payload: Prisma.BeneficiaryRedeemUpdateInput
  ) {
    this.logger.debug(`Bulk updating ${uuids.length} beneficiary redeems`);
    const result = await this.prisma.beneficiaryRedeem.updateMany({
      where: { uuid: { in: uuids } },
      data: payload,
    });
    this.logger.log(`Bulk updated ${result.count} beneficiary redeems`);

    if (REDEEM_COMPLETED_STATUSES.includes(payload.status as string)) {
      const updated = await this.prisma.beneficiaryRedeem.findMany({
        where: { uuid: { in: uuids } },
        select: { payoutId: true },
      });
      const payoutIds = [
        ...new Set(updated.map((r) => r.payoutId).filter(Boolean)),
      ];
      await Promise.all(
        payoutIds.map((id) => this.payoutService.checkAndCompletePayout(id))
      );
    }

    return result;
  }

  async createBeneficiaryRedeem(payload: Prisma.BeneficiaryRedeemCreateInput) {
    try {
      this.logger.debug('Creating beneficiary redeem');
      const beneficiaryRedeem = await this.prisma.beneficiaryRedeem.create({
        data: payload,
      });

      this.logger.log(`Beneficiary redeem created: ${beneficiaryRedeem.uuid}`);

      return beneficiaryRedeem;
    } catch (error) {
      this.logger.error(`Error creating beneficiary redeem: ${error}`);
      throw error;
    }
  }

  async createBeneficiaryRedeemBulk(
    payload: Prisma.BeneficiaryRedeemCreateManyInput[]
  ) {
    try {
      this.logger.debug(
        `Creating bulk beneficiary redeems, count: ${payload.length}`
      );
      const logs = await this.prisma.beneficiaryRedeem.createMany({
        data: payload,
      });

      this.logger.log(`Created ${logs.count} beneficiary redeem logs`);

      return logs;
    } catch (error) {
      this.logger.error(`Error creating beneficiary redeem bulk: ${error}`);
      throw error;
    }
  }

  async getBeneficiaryRedeem(uuid: string) {
    try {
      this.logger.debug(`Fetching beneficiary redeem: ${uuid}`);
      const beneficiaryRedeem = await this.prisma.beneficiaryRedeem.findUnique({
        where: { uuid },
        include: {
          payout: true,
          Beneficiary: true,
        },
      });

      return beneficiaryRedeem;
    } catch (error) {
      this.logger.error(`Error getting beneficiary redeem: ${error}`);
      throw error;
    }
  }

  async getBeneficiaryBankAccount(payload: {
    uuid?: string;
    walletAddress?: string;
  }) {
    return lastValueFrom(
      this.client.send(
        { cmd: JOBS.BENEFICIARY.GET_BENEFICIARY_BANK_ACCOUNT },
        payload
      )
    );
  }

  /**
   * Get failed beneficiary redeem by payout UUID
   * This is used to get failed beneficiary redeem by payout UUID grouped by status
   *
   * @param payoutUUID - The UUID of the payout
   * @returns { status: 'FIAT_TRANSACTION_FAILED' | 'TOKEN_TRANSACTION_FAILED', count: number, beneficiaryRedeems: Prisma.BeneficiaryRedeemGetPayload<{ include: { Beneficiary: true; } }>[] }[] - The failed beneficiary redeem
   */
  async getFailedBeneficiaryRedeemByPayoutUUID(payoutUUID: string): Promise<
    {
      status: 'FIAT_TRANSACTION_FAILED' | 'TOKEN_TRANSACTION_FAILED';
      count: number;
      beneficiaryRedeems: Prisma.BeneficiaryRedeemGetPayload<{
        include: {
          Beneficiary: true;
        };
      }>[];
    }[]
  > {
    this.logger.debug(
      `Fetching failed beneficiary redeems for payout: ${payoutUUID}`
    );
    return this.prisma.$queryRaw`
      SELECT
        status,
        COUNT(*)::int AS count,
        json_agg(tbl_beneficiary_redeem) AS "beneficiaryRedeems"
      FROM public.tbl_beneficiary_redeem
        WHERE "payoutId" = ${payoutUUID}
        AND status IN ('FIAT_TRANSACTION_FAILED', 'TOKEN_TRANSACTION_FAILED')
      GROUP BY status;
      `;
  }

  /**
   * Get beneficiary redeem information by beneficiary UUID
   * This is used to get all beneficiary redeem details including wallet, token amount, transaction type, status, and txHash
   *
   * @param beneficiaryUUID - The UUID of the beneficiary
   * @returns { beneficiaryWallet: string; tokenAmount: number; transactionType: string; status: string; txHash: string | null }[] - Array of beneficiary redeem information
   */
  async getBeneficiaryRedeemInfo(beneficiaryUUID: string): Promise<
    {
      uuid: string;
      beneficiaryWallet: string;
      tokenAmount: number;
      transactionType: string;
      status: string;
      txHash: string | null;
      createdAt: Date | null;
      updatedAt: Date | null;
      payoutType?: string;
      mode?: string;
      vendorName?: string;
      extras?: any;
    }[]
  > {
    this.logger.log(
      `Getting beneficiary redeem information for beneficiary UUID: ${beneficiaryUUID}`
    );

    if (!beneficiaryUUID) {
      throw new RpcException({
        message: 'Beneficiary UUID is required',
        code: 'BENEFICIARY_UUID_REQUIRED',
      });
    }

    // First get the beneficiary to get their wallet address
    const beneficiary = await this.prisma.beneficiary.findUnique({
      where: { uuid: beneficiaryUUID },
      select: { walletAddress: true },
    });

    if (!beneficiary) {
      this.logger.warn(`Beneficiary not found: ${beneficiaryUUID}`);
      throw new RpcException({
        message: 'Beneficiary not found',
        code: 'BENEFICIARY_NOT_FOUND',
      });
    }

    try {
      // Get all beneficiary redeem records for this beneficiary
      const beneficiaryRedeems = await this.prisma.beneficiaryRedeem.findMany({
        where: {
          beneficiaryWalletAddress: beneficiary.walletAddress,
          isCompleted: true,
          transactionType: {
            in: ['FIAT_TRANSFER', 'VENDOR_REIMBURSEMENT'],
          },
        },
        orderBy: {
          createdAt: 'desc',
        },
        select: {
          uuid: true,
          beneficiaryWalletAddress: true,
          amount: true,
          transactionType: true,
          status: true,
          txHash: true,
          payout: {
            select: {
              type: true,
              mode: true,
              extras: true,
            },
          },
          createdAt: true,
          updatedAt: true,
          Vendor: {
            select: {
              name: true,
            },
          },
        },
      });

      if (!beneficiaryRedeems || beneficiaryRedeems.length === 0) {
        this.logger.debug(
          `No completed redeems found for beneficiary: ${beneficiaryUUID}`
        );
        return [];
      }

      this.logger.debug(
        `Found ${beneficiaryRedeems.length} redeems for beneficiary: ${beneficiaryUUID}`
      );

      return beneficiaryRedeems.map((redeem) => ({
        uuid: redeem.uuid,
        beneficiaryWallet: redeem.beneficiaryWalletAddress,
        tokenAmount: redeem.amount,
        transactionType: String(redeem.transactionType),
        status: String(redeem.status),
        txHash: redeem.txHash,
        createdAt: redeem.createdAt,
        updatedAt: redeem.updatedAt,
        payoutType: redeem?.payout?.type,
        mode: redeem?.payout?.mode,
        vendorName: redeem?.Vendor?.name,
        extras: redeem?.payout?.extras,
      }));
    } catch (error) {
      this.logger.error(`Error getting beneficiary redeem info: ${error}`);
      throw error;
    }
  }

  async getBeneficiaryRedeemInfoInkind(beneficiaryUUID: string) {
    this.logger.log(
      `Getting beneficiary inkind redeem information for beneficiary UUID: ${beneficiaryUUID}`
    );

    if (!beneficiaryUUID) {
      throw new RpcException({
        message: 'Beneficiary UUID is required',
        code: 'BENEFICIARY_UUID_REQUIRED',
      });
    }

    // First get the beneficiary to get their wallet address
    const beneficiary = await this.prisma.beneficiary.findUnique({
      where: { uuid: beneficiaryUUID },
      select: { walletAddress: true },
    });

    if (!beneficiary) {
      this.logger.warn(`Beneficiary not found: ${beneficiaryUUID}`);
      throw new RpcException({
        message: 'Beneficiary not found',
        code: 'BENEFICIARY_NOT_FOUND',
      });
    }

    try {
      //fetch inkind redeems of the beneficiary
      const redeems = await this.prisma.beneficiaryInkindRedemption.findMany({
        where: {
          beneficiaryWallet: beneficiary.walletAddress,
          status: 'COMPLETED',
        },
        orderBy: {
          redeemedAt: 'desc',
        },
        select: {
          uuid: true,
          beneficiaryWallet: true,
          status: true,
          quantity: true,
          groupInkind: {
            select: {
              inkind: {
                select: {
                  name: true,
                  type: true,
                },
              },
            },
          },
          txHash: true,
          redeemedAt: true,
          Vendor: {
            select: {
              name: true,
            },
          },
        },
      });

      this.logger.debug(
        `Found ${redeems.length} inkind redeems for beneficiary: ${beneficiaryUUID}`
      );
      return redeems;
    } catch (error) {
      this.logger.error(
        `Error getting beneficiary inkind redeem info: ${error}`
      );
      throw error;
    }
  }

  async benTokensUpdate(payload) {
    const { groupUuid } = payload;
    this.logger.log(`Updating beneficiary tokens for group: ${groupUuid}`);
    try {
      const beneficiaryGroup = await this.prisma.beneficiaryGroups.findUnique({
        where: {
          uuid: groupUuid,
        },
        select: {
          tokensReserved: true,
          beneficiaries: true,
        },
      });

      if (!beneficiaryGroup) {
        this.logger.warn(`Beneficiary group with UUID ${groupUuid} not found.`);
        return;
      }

      const activeToken = beneficiaryGroup.tokensReserved.find(
        (t) => t.isDisbursed === false
      );

      if (!activeToken) {
        this.logger.warn(
          `No active tokens reserved for group with UUID ${groupUuid}.`
        );
        return;
      }

      if (
        !beneficiaryGroup.beneficiaries ||
        beneficiaryGroup.beneficiaries.length === 0
      ) {
        this.logger.warn(
          `No beneficiaries found in group with UUID ${groupUuid}.`
        );
        return;
      }

      const benfIds = beneficiaryGroup.beneficiaries.map(
        (benf) => benf.beneficiaryId
      );

      if (activeToken.allocations) {
        const idsByAmount = new Map<number, string[]>();
        for (const [id, amount] of getAllocations(activeToken, benfIds)) {
          // no saved amount: joined after the reservation
          if (amount <= 0) continue;
          idsByAmount.set(amount, [...(idsByAmount.get(amount) ?? []), id]);
        }

        await this.prisma.$transaction(
          [...idsByAmount].map(([amount, ids]) =>
            this.prisma.beneficiary.updateMany({
              where: { uuid: { in: ids } },
              data: { benTokens: { increment: amount } },
            })
          )
        );

        this.logger.log(
          `Updated beneficiary tokens with saved amounts for group ${groupUuid}.`
        );
        return;
      }

      const tokensPerBeneficiary = Math.floor(
        activeToken.numberOfTokens / beneficiaryGroup.beneficiaries.length
      );

      this.logger.debug(
        `Distributing ${tokensPerBeneficiary} tokens each to ${benfIds.length} beneficiaries in group ${groupUuid}`
      );

      await this.prisma.beneficiary.updateMany({
        where: {
          uuid: {
            in: benfIds,
          },
        },
        data: {
          benTokens: {
            increment: tokensPerBeneficiary,
          },
        },
      });

      this.logger.log(
        `Updated ${benfIds.length} beneficiaries with ${tokensPerBeneficiary} tokens each for group ${groupUuid}.`
      );

      return;
    } catch (error) {
      this.logger.error(`Error updating beneficiary tokens: ${error}`);
      const errMsg = error instanceof Error ? error.message : String(error);
      throw new RpcException({
        message: `Failed to update beneficiary tokens for group ${groupUuid}: ${errMsg}`,
        code: 'FAILED_TO_UPDATE_BENEFICIARY_TOKENS',
        params: { groupUuid, message: errMsg },
      });
    }
  }

  async getBalance() {
    this.logger.debug('Fetching beneficiary token balances');
    try {
      // Fetch all active beneficiaries with wallet addresses
      const redeems = await this.prisma.beneficiaryRedeem.findMany({
        where: {
          payoutId: { not: null },
        },
        select: {
          beneficiaryWalletAddress: true,
        },
        distinct: ['beneficiaryWalletAddress'],
      });

      const wallets = redeems.map((r) => r.beneficiaryWalletAddress);
      this.logger.debug(
        `Fetching balances for ${wallets.length} unique wallets`
      );

      // Get token contract address and Alchemy API URL
      const cashTokenSetting = await this.settingsService.getPublic(
        'CASH_TOKEN_CONTRACT'
      );
      const tokenAddress = cashTokenSetting.value;

      const alchemyApiUrl = (
        await this.settingsService.getPublic('CHAIN_SETTINGS')
      ).value as any;

      // Initialize total balance
      let totalBalance = 0n;
      const metadataResponse = await axios.post(alchemyApiUrl.rpcUrl, {
        jsonrpc: '2.0',
        id: 1,
        method: 'alchemy_getTokenMetadata',
        params: [tokenAddress],
      });
      const decimals = metadataResponse.data?.result?.decimals ?? 18;
      this.logger.debug(`Token decimals: ${decimals}`);

      // Fetch balances for each wallet
      await Promise.all(
        wallets.map(async (wallet) => {
          const response = await axios.post(alchemyApiUrl.rpcUrl, {
            jsonrpc: '2.0',
            id: 1,
            method: 'alchemy_getTokenBalances',
            params: [wallet, [tokenAddress]],
          });
          const tokenBalances = response.data?.result?.tokenBalances || [];
          for (const balance of tokenBalances) {
            if (balance.tokenBalance) {
              const rawBalance = BigInt(balance.tokenBalance);
              totalBalance += rawBalance;
            }
          }
        })
      );
      // Get the latest updatedAt from completed redeems
      const latestCompletedRedeem =
        await this.prisma.beneficiaryRedeem.findFirst({
          where: {
            payoutId: { not: null }, // Redeems with payouts
            isCompleted: true,
          },
          orderBy: {
            updatedAt: 'desc',
          },
          select: {
            updatedAt: true,
          },
        });
      const formattedData = Number(totalBalance);
      const formatted = ethers.formatUnits(formattedData.toString(), decimals);
      this.logger.log(
        `Total balance across ${wallets.length} wallets: ${formatted}`
      );
      return {
        totalBalance: formatted,
        latestCompletedRedeemAt: latestCompletedRedeem?.updatedAt || null,
      };
    } catch (error) {
      const errData =
        error instanceof Error
          ? (error as any).response?.data || error.message
          : String(error);
      this.logger.error(`Error fetching balances: ${errData}`);
      throw new RpcException({
        message: 'Failed to fetch balances',
        code: 'FAILED_TO_FETCH_BALANCES',
      });
    }
  }

  async createBeneficiaryWithDbTransaction(dto: {
    action: string;
    dbTxId: string;
    payload: any;
  }) {
    this.logger.log(
      `Creating beneficiary with database transaction - Action: ${dto.action}`
    );

    const { action, dbTxId, payload } = dto;
    const aaDbTxId = `aa_tx_${dbTxId}`;

    const actionHandlers: Record<string, () => Promise<string>> = {
      BEGIN: async () => {
        await this.prisma.$executeRawUnsafe('BEGIN;');
        return 'Transaction started';
      },
      CREATE: async () => {
        await this.prisma.beneficiary.create({
          data: { ...payload, extras: withFamilySize(payload?.extras) },
        });
        return 'Beneficiary created';
      },
      PREPARE: async () => {
        await this.prisma.$executeRawUnsafe(
          `PREPARE TRANSACTION '${aaDbTxId}';`
        );
        return 'Transaction prepared';
      },
      COMMIT: async () => {
        await this.prisma.$executeRawUnsafe(`COMMIT PREPARED '${aaDbTxId}';`);
        return 'Transaction committed';
      },
      ROLLBACK: async () => {
        try {
          await this.prisma.$executeRawUnsafe(
            `ROLLBACK PREPARED '${aaDbTxId}';`
          );
        } catch {
          await this.prisma.$executeRawUnsafe('ROLLBACK;');
        }
        return 'Transaction rolled back';
      },
    };

    const handler = actionHandlers[action];
    if (!handler)
      throw new RpcException({
        message: 'Invalid action',
        code: 'INVALID_DB_TRANSACTION_ACTION',
      });

    try {
      const message = await handler();
      this.logger.log(message);
      return { isSuccess: true, message };
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Database transaction failed [${action}] txId=${aaDbTxId}: ${errMsg}`
      );
      throw new RpcException({
        message: `Database transaction failed: ${errMsg}`,
        code: 'DATABASE_TRANSACTION_FAILED',
        params: { message: errMsg },
      });
    }
  }

  async syncBeneficiaryGroupData(dto: {
    groupUuid: string;
    isLastBatch?: boolean;
    groupPurpose?: GroupPurpose;
    beneficiariesData: {
      uuid: string;
      walletAddress: string;
      gender?: string;
      isVerified?: boolean;
      extras?: any;
      phone?: string;
    }[];
  }) {
    const { groupUuid, beneficiariesData, isLastBatch, groupPurpose } = dto;

    const group = await this.prisma.beneficiaryGroups.findUnique({
      where: { uuid: groupUuid },
    });
    if (!group)
      throw new RpcException({
        message: `Beneficiary group not found: ${groupUuid}`,
        code: 'BENEFICIARY_GROUP_NOT_FOUND_SYNC',
        params: { groupUuid },
      });

    if (groupPurpose && group.groupPurpose !== groupPurpose) {
      await this.prisma.beneficiaryGroups.update({
        where: { uuid: groupUuid },
        data: { groupPurpose },
      });
    }

    const BCRYPT_ROUNDS = 8;
    const isDev = process.env.NODE_ENV !== 'production';
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    let devHash: string | null = null;
    if (isDev) {
      devHash = getOtpHash('1234');
    }

    // Only beneficiaries disbursed via SDP get a mapping row — checked once up
    // front since it's the same for the whole batch. In DIRECT mode, or for an
    // EVM-chain beneficiary, there's no SDP receiver at all, so this whole block
    // is skipped below (phoneChanged && disbursementMode === 'SDP' guards it).
    const disbursementMode = await this.getStellarDisbursementMode();
    // Beneficiaries whose phone actually changed and who already have an SDP
    // receiver (tbl_beneficiary_sdp_receivers row) — need a phone-sync job after
    // this transaction commits. See docs/sdp/sdp-beneficiary-phone-sync-plan.md §3.
    const beneficiariesNeedingPhoneSync: string[] = [];

    await this.prisma.$transaction(
      async (tx) => {
        for (const benf of beneficiariesData) {
          // fetched pre-upsert so we still have the OLD phone to diff against below
          const existingBeneficiary = await tx.beneficiary.findUnique({
            where: { uuid: benf.uuid },
          });

          // existingBeneficiary is null for a brand-new beneficiary (nothing to diff);
          // otherwise true only when the incoming phone actually differs from the stored one
          const phoneChanged =
            !!existingBeneficiary &&
            existingBeneficiary.phone !== (benf.phone || null);

          if (phoneChanged && disbursementMode === 'SDP') {
            // this row can legitimately be null/absent — DIRECT mode or an EVM-chain
            // beneficiary never gets an SDP receiver created in the first place
            const sdpReceiver = await tx.beneficiarySdpReceiver.findUnique({
              where: { beneficiaryId: benf.uuid },
            });
            // No SDP receiver yet → beneficiary never disbursed via SDP; the next
            // disbursement will create the receiver fresh with the current phone,
            // nothing to sync.
            if (sdpReceiver) {
              // mark pending atomically with the phone write below; actual PATCH
              // job gets queued after this transaction commits (see loop further down)
              await tx.beneficiarySdpReceiver.update({
                where: { beneficiaryId: benf.uuid },
                data: { syncStatus: 'PENDING' },
              });
              beneficiariesNeedingPhoneSync.push(benf.uuid);
            }
          }

          const existingExtras = existingBeneficiary?.extras as any;
          const incomingExtras = withFamilySize(benf.extras);
          const extras =
            existingExtras?.stellarSponsored === true
              ? { ...incomingExtras, stellarSponsored: true }
              : incomingExtras;

          await tx.beneficiary.upsert({
            where: { uuid: benf.uuid },
            update: {
              walletAddress: benf.walletAddress,
              gender: (benf.gender as any) || 'UNKNOWN',
              isVerified: benf.isVerified ?? false,
              extras,
              phone: benf.phone || null,
            },
            create: {
              uuid: benf.uuid,
              walletAddress: benf.walletAddress,
              gender: (benf.gender as any) || 'UNKNOWN',
              isVerified: benf.isVerified ?? false,
              extras,
              phone: benf.phone || null,
            },
          });

          await tx.beneficiaryToGroup.upsert({
            where: {
              beneficiaryId_groupId: {
                beneficiaryId: benf.uuid,
                groupId: groupUuid,
              },
            },
            update: {},
            create: { beneficiaryId: benf.uuid, groupId: groupUuid },
          });

          if (benf.phone && benf.walletAddress) {
            const otp = isDev
              ? '1234'
              : Math.floor(1000 + Math.random() * 9000).toString();
            const otpHash = isDev ? devHash! : getOtpHash(otp);

            await tx.otp.upsert({
              where: { walletAddress: benf.walletAddress },
              update: {
                phoneNumber: benf.phone,
              },
              create: {
                phoneNumber: benf.phone,
                walletAddress: benf.walletAddress,
                otp,
                otpHash,
                amount: 0,
                expiresAt,
              },
            });
          }
        }
        // default 5s isn't enough for ~100 beneficiaries × 4-5 sequential queries in prod
      },
      { timeout: 30000, maxWait: 10000 }
    );

    // Enqueued after the transaction commits, not inside it — see plan doc §3 for
    // why, and §5 for the pre-disbursement guard that covers the resulting gap.
    for (const beneficiaryId of beneficiariesNeedingPhoneSync) {
      await this.asyncQueueService.enqueue({
        jobName: JOBS.STELLAR_SDP.RECEIVER_PHONE_SYNC,
        queue: this.stellarSdpQueue, // handled by SdpStellarProcessor.handleReceiverPhoneSync
        jobTypeData: { beneficiaryId }, // only the id — processor re-fetches current phone itself
      });
    }

    this.logger.log(`Beneficiary group data synced successfully: ${groupUuid}`);

    //THIS IS TAKING TOO MUCH RESOURCES, SO COMMENTING OUT FOR NOW. WILL REVISIT LATER

    // if (isLastBatch) {
    //   await this.initiateQrPdf(groupUuid);
    //   this.logger.log(`Last batch processed, PDF generation triggered for group: ${groupUuid}`);
    // }

    return { message: 'Sync process completed successfully' };
  }

  /**
   * Entry point for platform group assignment (CREATE_BENF_ADD_GROUP_TO_PROJECT).
   * Validates, creates the group and queues batches; the result is reported back to
   * platform via GROUP_ASSIGN_SYNC_RESULT once all batches finish or one finally fails.
   * Safe to call again for the same group (platform sweeper re-sends).
   */
  async createBeneficiariesInBatches(
    dto: CreateBenfAddGroupToProjectDto
  ): Promise<{
    status: 'QUEUED' | 'IN_PROGRESS' | 'COMPLETED';
    jobIds?: string[];
  }> {
    const { beneficiaryGroupId, beneficiaryGroupName, groupPurpose } = dto;
    const beneficiaries = dto.beneficiaries ?? [];

    if (!beneficiaryGroupId || !beneficiaryGroupName) {
      throw new RpcException(
        'beneficiaryGroupId and beneficiaryGroupName are required.'
      );
    }

    const existingGroup = await this.prisma.beneficiaryGroups.findUnique({
      where: { uuid: beneficiaryGroupId },
    });
    if (existingGroup) {
      if (groupPurpose && existingGroup.groupPurpose !== groupPurpose) {
        await this.prisma.beneficiaryGroups.update({
          where: { uuid: beneficiaryGroupId },
          data: { groupPurpose },
        });
      }
      const pendingJobs = await this.countGroupImportJobs(beneficiaryGroupId);
      return { status: pendingJobs > 0 ? 'IN_PROGRESS' : 'COMPLETED' };
    }

    // Resends for an existing group return above, so this only gates a new assignment.
    await this.moduleRef
      .get(StellarSponsorService, { strict: false })
      .assertSponsorFundsForGroup(beneficiaries);

    await this.assertNoWalletConflicts(beneficiaries);

    if (!(await this.isQueueReady(this.beneficiaryQueue))) {
      throw new RpcException(
        'Beneficiary queue is not available. Aborting before any data is persisted.'
      );
    }

    this.logger.debug(
      `Creating beneficiary group ${beneficiaryGroupId} upfront for batched processing`
    );
    await this.prisma.beneficiaryGroups.create({
      data: {
        uuid: beneficiaryGroupId,
        name: beneficiaryGroupName,
        groupPurpose: groupPurpose,
      },
    });

    if (!beneficiaries.length) {
      return { status: 'COMPLETED' };
    }

    const batches: { batch: any[]; index: number }[] = [];
    for (let i = 0; i < beneficiaries.length; i += BENEFICIARY_BATCH_SIZE) {
      const batch = beneficiaries.slice(i, i + BENEFICIARY_BATCH_SIZE);
      batches.push({ batch, index: Math.floor(i / BENEFICIARY_BATCH_SIZE) });
    }

    this.logger.log(
      `Queuing ${beneficiaries.length} beneficiaries in ${batches.length} batch(es) of ${BENEFICIARY_BATCH_SIZE}`
    );

    const jobIds: string[] = [];

    try {
      for (const { batch, index } of batches) {
        const jobData = {
          beneficiaries: batch,
          beneficiaryGroupId,
          beneficiaryGroupName,
          groupPurpose,
          totalBatches: batches.length,
          currentBatchIndex: index,
        };

        const { uuid } = await this.asyncQueueService.enqueue({
          jobName: JOBS.BENEFICIARY.CREATE_BENEFICIARIES_IN_BATCHES,
          queue: this.beneficiaryQueue,
          jobTypeData: jobData,
          metadata: {
            source: 'beneficiary.createBeneficiariesInBatches',
            totalBatches: batches.length,
          },
          attempts: 3,
          backoff: {
            type: 'exponential',
            delay: 1000,
          },
        });

        jobIds.push(uuid);
        this.logger.debug(
          `Queued batch ${index + 1}/${batches.length} with ${
            batch.length
          } beneficiaries (jobId: ${uuid})`
        );
      }
    } catch (error) {
      this.logger.error(
        `Failed to queue batches for group ${beneficiaryGroupId} after queuing ${jobIds.length}/${batches.length}. Rolling back group.`,
        error
      );
      await this.removeGroupImport(beneficiaryGroupId).catch((cleanupError) =>
        this.logger.error(
          `Rollback of group ${beneficiaryGroupId} failed`,
          cleanupError
        )
      );
      throw new RpcException(
        `Failed to queue beneficiary batches: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }

    return { status: 'QUEUED', jobIds };
  }

  /** Called after each batch completes; reports success once no batch of the group is left. */
  async onGroupImportBatchCompleted(beneficiaryGroupId: string) {
    if ((await this.countGroupImportJobs(beneficiaryGroupId)) > 0) return;

    // ponytail: a batch finishing right after failGroupImport can still slip past this check; row locks if it shows up
    const group = await this.prisma.beneficiaryGroups.findUnique({
      where: { uuid: beneficiaryGroupId },
    });
    if (!group) return;

    this.logger.log(`All batches completed for group ${beneficiaryGroupId}`);
    // Stats once per import instead of per batch
    this.eventEmitter.emit(EVENTS.BENEFICIARY_CREATED);
    await this.reportGroupAssignResult(beneficiaryGroupId, 'SUCCESS');
  }

  /** Called when a batch exhausts its retries: drops the group so the user can assign again. */
  async failGroupImport(beneficiaryGroupId: string, error: string) {
    this.logger.error(
      `Group import failed for ${beneficiaryGroupId}: ${error}`
    );
    try {
      await this.removeGroupImport(beneficiaryGroupId);
    } catch (cleanupError) {
      this.logger.error(
        `Cleanup of failed group ${beneficiaryGroupId} failed`,
        cleanupError
      );
    }
    // Beneficiaries from finished batches are kept, so stats still change
    this.eventEmitter.emit(EVENTS.BENEFICIARY_CREATED);
    await this.reportGroupAssignResult(beneficiaryGroupId, 'FAILED', error);
  }

  // Beneficiary rows are kept: other groups may reference them.
  private async removeGroupImport(beneficiaryGroupId: string) {
    await this.prisma.$transaction([
      this.prisma.asyncQueueJob.deleteMany({
        where: this.groupImportJobsWhere(beneficiaryGroupId),
      }),
      this.prisma.beneficiaryToGroup.deleteMany({
        where: { groupId: beneficiaryGroupId },
      }),
      this.prisma.beneficiaryGroups.deleteMany({
        where: { uuid: beneficiaryGroupId },
      }),
    ]);
  }

  private groupImportJobsWhere(
    beneficiaryGroupId: string
  ): Prisma.AsyncQueueJobWhereInput {
    return {
      jobName: JOBS.BENEFICIARY.CREATE_BENEFICIARIES_IN_BATCHES,
      jobTypeData: { path: ['beneficiaryGroupId'], equals: beneficiaryGroupId },
    };
  }

  private countGroupImportJobs(beneficiaryGroupId: string) {
    return this.prisma.asyncQueueJob.count({
      where: this.groupImportJobsWhere(beneficiaryGroupId),
    });
  }

  // Same wallet under a different uuid means platform and AA data drifted; fail loudly.
  private async assertNoWalletConflicts(
    beneficiaries: CreateBenfAddGroupToProjectDto['beneficiaries']
  ) {
    const uuidByWallet = new Map(
      beneficiaries
        .filter((b) => b.walletAddress)
        .map((b) => [b.walletAddress, b.uuid])
    );
    if (!uuidByWallet.size) return;

    const existing = await this.prisma.beneficiary.findMany({
      where: { walletAddress: { in: [...uuidByWallet.keys()] } },
      select: { uuid: true, walletAddress: true },
    });
    const conflicts = existing.filter(
      (b) => uuidByWallet.get(b.walletAddress) !== b.uuid
    );
    if (!conflicts.length) return;

    throw new RpcException({
      message: `[WALLET_ADDRESS_CONFLICT] ${conflicts.length} wallet address(es) already belong to a different beneficiary in this project.`,
      code: 'WALLET_ADDRESS_CONFLICT',
      params: { walletAddresses: conflicts.map((c) => c.walletAddress) },
    });
  }

  // Platform reconciles through its sweeper if this message is lost.
  private async reportGroupAssignResult(
    beneficiaryGroupId: string,
    status: 'SUCCESS' | 'FAILED',
    error?: string
  ) {
    try {
      await lastValueFrom(
        this.client
          .send(
            { cmd: JOBS.BENEFICIARY.GROUP_ASSIGN_SYNC_RESULT },
            {
              projectId: process.env.PROJECT_ID,
              beneficiaryGroupId,
              status,
              error,
            }
          )
          .pipe(timeout(10000))
      );
    } catch (err) {
      this.logger.warn(
        `Could not report ${status} for group ${beneficiaryGroupId} to platform; its sweeper will reconcile`,
        err
      );
    }
  }

  // isReady() never settles while Redis is unreachable, so bound it.
  private isQueueReady(queue: Queue): Promise<boolean> {
    return Promise.race([
      queue.isReady().then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5000)),
    ]).catch(() => false);
  }

  async syncGroupBeneficiariesToProjectCompleted(payload: {
    groupUuid: string;
  }) {
    const { groupUuid } = payload;

    await this.prisma.pdfGenerationJob.deleteMany({
      where: { groupId: groupUuid },
    });
    this.logger.log(`Cleared PDF generation jobs for group ${groupUuid}`);

    const retryResult = await this.retrySponsorshipForGroup({ groupUuid });

    return { pdfJobsCleared: true, ...retryResult };
  }

  async getBeneficiaryPayoutMode(payload: { benId: string }) {
    const { benId } = payload;
    const payoutDetails = await this.prisma.beneficiary.findUnique({
      where: { uuid: benId },
      include: {
        BeneficiaryToGroup: {
          include: {
            group: {
              include: {
                tokensReserved: {
                  where: { payoutId: { not: null } },
                  include: {
                    payout: { select: { mode: true } },
                  },
                  orderBy: { createdAt: 'desc' },
                },
              },
            },
          },
        },
      },
    });

    const payoutMode =
      payoutDetails?.BeneficiaryToGroup?.find(
        (btg) => btg.group?.tokensReserved?.[0]?.payout?.mode
      )?.group?.tokensReserved?.[0]?.payout?.mode ?? null;

    return { benId, payoutMode };
  }
}
