import { Controller } from '@nestjs/common';
import { MessagePattern, Payload } from '@nestjs/microservices';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { CONTROLLERS, EVENTS, JOBS } from '../constants';
import { BeneficiaryService } from './beneficiary.service';
import {
  AddTokenToGroup,
  CreateBeneficiaryDto,
  CreateBenfAddGroupToProjectDto,
  CreateBulkBeneficiaryDto,
} from './dto/create-beneficiary.dto';
import { UpdateBeneficiaryDto } from './dto/update-beneficiary.dto';
import { UUID } from 'crypto';
import { CVA_JOBS } from '@rahat-project/cva';
import { GetBenfGroupDto, getGroupByUuidDto } from './dto/get-group.dto';
import { GroupUuidDto } from './dto/group-uuid.dto';
import { RevokeSponsorshipForGroupDto } from './dto/revoke-sponsorship.dto';
import {
  ExportGroupExcelDto,
  GenerateQrPdfDto,
  RegenerateQrPdfDto,
} from './dto/qr-pdf.dto';
import { BeneficiaryMultisigService } from './beneficiary.multisig.service';

@Controller()
export class BeneficiaryController {
  constructor(
    private readonly beneficiaryService: BeneficiaryService,
    private readonly beneficiaryMultisigService: BeneficiaryMultisigService,
    private readonly eventEmitter: EventEmitter2
  ) {}

  // @MessagePattern({ cmd: JOBS.BENEFICIARY.LIST, uuid: process.env.PROJECT_ID })
  // findAll(data) {
  //   return this.beneficiaryService.findAll(data);
  // }

  @MessagePattern({
    cmd: JOBS.BENEFICIARY.ADD_TO_PROJECT,
    uuid: process.env.PROJECT_ID,
  })
  create(data: CreateBeneficiaryDto) {
    return this.beneficiaryService.create(data);
  }

  @MessagePattern({ cmd: JOBS.BENEFICIARY.GET, uuid: process.env.PROJECT_ID })
  findOne(payload) {
    return this.beneficiaryService.findOne(payload);
  }

  @MessagePattern({
    cmd: JOBS.BENEFICIARY.GET_TOKEN_DETAILS,
    uuid: process.env.PROJECT_ID,
  })
  findTokenDetails(payload) {
    return this.beneficiaryService.findTokenDetails(payload);
  }

  @MessagePattern({
    cmd: JOBS.BENEFICIARY.GET_ONE_BENEFICIARY,
    uuid: process.env.PROJECT_ID,
  })
  findOneBeneficiary(payload) {
    return this.beneficiaryService.findOneBeneficiary(payload);
  }

  @MessagePattern({
    cmd: JOBS.BENEFICIARY.LIST_PROJECT_PII,
    uuid: process.env.PROJECT_ID,
  })
  findAllPii(data) {
    return this.beneficiaryService.findAll(data);
  }

  @MessagePattern({
    cmd: JOBS.BENEFICIARY.BULK_ASSIGN_TO_PROJECT,
    uuid: process.env.PROJECT_ID,
  })
  createMany(data) {
    console.log(
      'Received bulk beneficiary creation request with data JOBS.BENEFICIARY.BULK_ASSIGN_TO_PROJECT',
      JOBS.BENEFICIARY.BULK_ASSIGN_TO_PROJECT
    );
    return this.beneficiaryService.createMany(data);
  }

  @MessagePattern({ cmd: JOBS.BENEFICIARY.REMOVE })
  async remove(payload: any) {
    return this.beneficiaryService.remove(payload);
  }

  @MessagePattern({ cmd: CONTROLLERS.BENEFICIARY.UPDATE })
  update(@Payload() updateBeneficiaryDto: UpdateBeneficiaryDto) {
    return this.beneficiaryService.update(
      updateBeneficiaryDto.id,
      updateBeneficiaryDto
    );
  }

  //NOTE: used in group-assignment to project in platform
  @MessagePattern({
    cmd: JOBS.BENEFICIARY.ADD_BULK_TO_PROJECT,
    uuid: process.env.PROJECT_ID,
  })
  createBulk(data: CreateBulkBeneficiaryDto) {
    console.log(
      'Received bulk beneficiary creation request with data JOBS.BENEFICIARY.ADD_BULK_TO_PROJECT',
      JOBS.BENEFICIARY.ADD_BULK_TO_PROJECT
    );
    return this.beneficiaryService.createBulk(data);
  }

  // ***** groups start ********** //
  //NOTE: used in group-assignment to project in platform
  @MessagePattern({
    cmd: JOBS.BENEFICIARY.ADD_GROUP_TO_PROJECT,
    uuid: process.env.PROJECT_ID,
  })
  async addGroupToProject(payload) {
    console.log(
      `Adding beneficiary group to project with command BENEFICIARY.ADD_GROUP_TO_PROJECT`,
      JOBS.BENEFICIARY.ADD_GROUP_TO_PROJECT
    );
    return this.beneficiaryService.addGroupToProject(payload);
  }

  // Platform group assignment: returns QUEUED / IN_PROGRESS / COMPLETED, final result is
  // reported back via GROUP_ASSIGN_SYNC_RESULT.
  @MessagePattern({
    cmd: JOBS.BENEFICIARY.CREATE_BENF_ADD_GROUP_TO_PROJECT,
    uuid: process.env.PROJECT_ID,
  })
  createBenfAndAddGroupToProject(payload: CreateBenfAddGroupToProjectDto) {
    return this.beneficiaryService.createBeneficiariesInBatches(payload);
  }

  @MessagePattern({
    cmd: JOBS.BENEFICIARY.SPONSOR_BENEFICIARY_GROUP,
    uuid: process.env.PROJECT_ID,
  })
  sponsorBeneficiaryGroup(@Payload() payload: GroupUuidDto) {
    this.eventEmitter.emit(EVENTS.BENEFICIARY_GROUP_ADDED_TO_PROJECT, {
      groupUuid: payload.groupUuid,
    });
  }

  //NOTE: called from core repo when a group's Stellar sponsorship should be torn down (e.g. project closes)
  @MessagePattern({
    cmd: JOBS.BENEFICIARY.REVOKE_SPONSORSHIP_FOR_GROUP,
    uuid: process.env.PROJECT_ID,
  })
  async revokeSponsorshipForGroup(payload: RevokeSponsorshipForGroupDto) {
    return this.beneficiaryService.revokeSponsorshipForGroup(payload);
  }

  //NOTE: called from core repo to report Stellar sponsorship status for a group's beneficiaries (sponsored/pending/failed counts + per-account reasons)
  @MessagePattern({
    cmd: JOBS.BENEFICIARY.GET_SPONSORSHIP_STATUS_FOR_GROUP,
    uuid: process.env.PROJECT_ID,
  })
  async getSponsorshipStatusForGroup(@Payload() payload: GroupUuidDto) {
    return this.beneficiaryService.getSponsorshipStatusForGroup(payload);
  }

  //NOTE: called from core repo to re-attempt Stellar sponsorship for a group's not-yet-sponsored beneficiaries
  @MessagePattern({
    cmd: JOBS.BENEFICIARY.RETRY_SPONSORSHIP_FOR_GROUP,
    uuid: process.env.PROJECT_ID,
  })
  async retrySponsorshipForGroup(@Payload() payload: GroupUuidDto) {
    return this.beneficiaryService.retrySponsorshipForGroup(payload);
  }

  @MessagePattern({
    cmd: JOBS.BENEFICIARY.GET_ALL_GROUPS,
    uuid: process.env.PROJECT_ID,
  })
  async getAllGroups(payload: GetBenfGroupDto) {
    return this.beneficiaryService.getAllGroups(payload);
  }

  @MessagePattern({
    cmd: JOBS.BENEFICIARY.GET_ALL_GROUPS_BY_UUIDS,
    uuid: process.env.PROJECT_ID,
  })
  async getAllGroupsByUuids(payload: getGroupByUuidDto) {
    return this.beneficiaryService.getAllGroupsByUuids(payload);
  }

  @MessagePattern({
    cmd: JOBS.BENEFICIARY.GET_ONE_GROUP,
    uuid: process.env.PROJECT_ID,
  })
  async getOneGroup(payload: { uuid: UUID }) {
    return this.beneficiaryService.getOneGroup(payload.uuid);
  }

  @MessagePattern({
    cmd: JOBS.BENEFICIARY.GET_REDEEM_INFO,
    uuid: process.env.PROJECT_ID,
  })
  async getBeneficiaryRedeemInfo(payload: { beneficiaryUUID: string }) {
    return this.beneficiaryService.getBeneficiaryRedeemInfo(
      payload.beneficiaryUUID
    );
  }

  @MessagePattern({
    cmd: JOBS.BENEFICIARY.GET_REDEEM_INFO_INKIND,
    uuid: process.env.PROJECT_ID,
  })
  async getBeneficiaryRedeemInfoInkind(payload: { beneficiaryUUID: string }) {
    return this.beneficiaryService.getBeneficiaryRedeemInfoInkind(
      payload.beneficiaryUUID
    );
  }
  // ***** groups end ********** //

  // ***** groups fund mgmt ********** //
  @MessagePattern({
    cmd: JOBS.BENEFICIARY.VALIDATE_TOKEN_ASSIGNMENT,
    uuid: process.env.PROJECT_ID,
  })
  async validateTokenAssignment(payload: { groupId: UUID }) {
    return this.beneficiaryService.checkIsTokenAlreadyAssigned(
      payload.groupId as UUID
    );
  }

  @MessagePattern({
    cmd: JOBS.BENEFICIARY.SUGGEST_ALLOCATION,
    uuid: process.env.PROJECT_ID,
  })
  async suggestAllocation(payload: {
    beneficiaryGroupId: string;
    totalTokensReserved: number;
  }) {
    return this.beneficiaryService.suggestAllocation(payload);
  }

  @MessagePattern({
    cmd: JOBS.BENEFICIARY.RESERVE_TOKEN_TO_GROUP,
    uuid: process.env.PROJECT_ID,
  })
  async reserveTokenToGroup(payload: AddTokenToGroup) {
    return this.beneficiaryService.reserveTokenToGroup(payload);
  }

  @MessagePattern({
    cmd: JOBS.BENEFICIARY.GET_ALL_TOKEN_RESERVATION,
    uuid: process.env.PROJECT_ID,
  })
  async getTokenReservations(payload) {
    return this.beneficiaryService.getAllTokenReservations(payload);
  }

  @MessagePattern({
    cmd: JOBS.BENEFICIARY.GET_ONE_TOKEN_RESERVATION,
    uuid: process.env.PROJECT_ID,
  })
  async getOneTokenReservations(payload) {
    return this.beneficiaryService.getOneTokenReservation(payload);
  }

  @MessagePattern({
    cmd: JOBS.BENEFICIARY.GET_RESERVATION_STATS,
    uuid: process.env.PROJECT_ID,
  })
  async getReservationStats(payload) {
    return this.beneficiaryService.getReservationStats(payload);
  }

  @MessagePattern({
    cmd: JOBS.BENEFICIARY.GET_BALANCE,
    uuid: process.env.PROJECT_ID,
  })
  async getBalance(payload) {
    return this.beneficiaryService.getBalance();
  }

  // ***** groups fund mgmt end ********** //
  @MessagePattern({
    cmd: CVA_JOBS.PAYOUT.ASSIGN_TOKEN,
    location: process.env['PROJECT_LOCATION'],
  })
  assignToken() {
    return this.beneficiaryService.assignToken();
  }

  @MessagePattern({
    cmd: JOBS.BENEFICIARY.GET_PAYOUT_MODE,
    uuid: process.env.PROJECT_ID,
  })
  async getBeneficiaryPayoutMode(payload: any) {
    return this.beneficiaryService.getBeneficiaryPayoutMode(payload);
  }

  // ***** multisig starts ********** //
  @MessagePattern({
    cmd: JOBS.MULTISIG.GET_SAFE_OWNER,
    uuid: process.env.PROJECT_ID,
  })
  getOwnersList() {
    return this.beneficiaryMultisigService.getOwnersList();
  }

  @MessagePattern({
    cmd: JOBS.MULTISIG.CREATE_SAFE_TRANSACTION,
    uuid: process.env.PROJECT_ID,
  })
  createSafeTransaction(@Payload() payload) {
    return this.beneficiaryMultisigService.createSafeTransaction(payload);
  }
  // ***** multisig ends ********** //

  @MessagePattern({
    cmd: JOBS.BENEFICIARY.GENERATE_QR_PDF,
    uuid: process.env.PROJECT_ID,
  })
  generateQrPdf(@Payload() payload: GenerateQrPdfDto) {
    return this.beneficiaryService.initiateQrPdf(payload);
  }

  @MessagePattern({
    cmd: JOBS.BENEFICIARY.REGENERATE_QR_PDF,
    uuid: process.env.PROJECT_ID,
  })
  regenerateQrPdf(@Payload() payload: RegenerateQrPdfDto) {
    return this.beneficiaryService.regenerateQrPdf(payload);
  }

  @MessagePattern({
    cmd: JOBS.BENEFICIARY.GET_QR_PDF,
    uuid: process.env.PROJECT_ID,
  })
  getQrPdfJob(@Payload() payload: { groupId: string }) {
    return this.beneficiaryService.getQrPdf(payload.groupId);
  }

  @MessagePattern({
    cmd: JOBS.BENEFICIARY.EXPORT_GROUP_EXCEL,
    uuid: process.env.PROJECT_ID,
  })
  exportGroupBeneficiariesExcel(@Payload() payload: ExportGroupExcelDto) {
    return this.beneficiaryService.exportGroupBeneficiariesExcel(payload);
  }

  @MessagePattern({
    cmd: JOBS.BENEFICIARY.CREATE_BENEFICIARY_WITH_DB_TRANSACTION,
    uuid: process.env.PROJECT_ID,
  })
  async createBeneficiaryWithDbTransaction(
    @Payload()
    dto: {
      action: string;
      dbTxId: string;
      payload: any;
    }
  ) {
    return this.beneficiaryService.createBeneficiaryWithDbTransaction(dto);
  }

  @MessagePattern({
    cmd: JOBS.BENEFICIARY.SYNC_IMPORTED_GROUP_BENEFICIARIES,
    uuid: process.env.PROJECT_ID,
  })
  async syncBeneficiaryGroupData(@Payload() dto: any) {
    return this.beneficiaryService.syncBeneficiaryGroupData(dto);
  }

  @MessagePattern({
    cmd: JOBS.BENEFICIARY.SYNC_GROUP_BENEFICIARIES_TO_PROJECT_COMPLETED,
    uuid: process.env.PROJECT_ID,
  })
  async syncGroupBeneficiariesToProjectCompleted(
    @Payload() dto: { groupUuid: string }
  ) {
    return this.beneficiaryService.syncGroupBeneficiariesToProjectCompleted(
      dto
    );
  }
}
