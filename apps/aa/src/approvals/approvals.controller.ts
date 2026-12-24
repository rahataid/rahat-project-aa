import { Controller, UseGuards } from '@nestjs/common';
import { MessagePattern, Payload } from '@nestjs/microservices';
import { MicroserviceAuthGuard } from '@rumsan/user/ability/ms-rpc-auth';
import { JOBS } from '../constants';
import { ApprovalsService } from './approvals.service';
import { ApproveRequestDto } from './dto/approve-request.dto';
import { GetApprovalDto } from './dto/get-approval.dto';
import { ListApprovalsDto } from './dto/list-approvals.dto';
import { RejectRequestDto } from './dto/reject-request.dto';

@Controller()
@UseGuards(MicroserviceAuthGuard)
export class ApprovalsController {
  constructor(private readonly approvalsService: ApprovalsService) {}

  @MessagePattern({ cmd: JOBS.APPROVALS.LIST, uuid: process.env.PROJECT_ID })
  list(@Payload() payload: ListApprovalsDto) {
    return this.approvalsService.list(payload);
  }

  @MessagePattern({ cmd: JOBS.APPROVALS.GET, uuid: process.env.PROJECT_ID })
  get(@Payload() payload: GetApprovalDto) {
    return this.approvalsService.get(payload);
  }

  @MessagePattern({ cmd: JOBS.APPROVALS.APPROVE, uuid: process.env.PROJECT_ID })
  approve(@Payload() payload: ApproveRequestDto) {
    return this.approvalsService.approve(payload);
  }

  @MessagePattern({ cmd: JOBS.APPROVALS.REJECT, uuid: process.env.PROJECT_ID })
  reject(@Payload() payload: RejectRequestDto) {
    return this.approvalsService.reject(payload);
  }
}
