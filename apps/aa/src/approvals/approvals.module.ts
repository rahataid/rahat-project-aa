import { Module } from '@nestjs/common';
import { PrismaModule } from '@rumsan/prisma';
import { MicroserviceAuthModule } from '@rumsan/user/ability/ms-rpc-auth';
import { ApprovalAbilityService } from './approval-ability.service';
import { ApprovalNotifier } from './approval-notifier.service';
import { ApprovalsController } from './approvals.controller';
import { ApprovalsService } from './approvals.service';

@Module({
  imports: [PrismaModule, MicroserviceAuthModule],
  controllers: [ApprovalsController],
  providers: [ApprovalsService, ApprovalAbilityService, ApprovalNotifier],
  exports: [ApprovalsService],
})
export class ApprovalsModule {}
