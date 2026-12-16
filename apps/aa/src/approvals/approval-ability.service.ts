import { Inject, Injectable, Logger } from '@nestjs/common';
import { ClientProxy, RpcException } from '@nestjs/microservices';
import { ApprovalEntityType } from '@prisma/client';
import {
  AUTH_SERVICE_CLIENT,
  MS_AUTH_JOBS,
} from '@rumsan/user/ability/ms-rpc-auth';
import { firstValueFrom } from 'rxjs';
import { APPROVAL_SUBJECT, approvalAction } from './approval-settings';

@Injectable()
export class ApprovalAbilityService {
  private readonly logger = new Logger(ApprovalAbilityService.name);

  constructor(
    @Inject(AUTH_SERVICE_CLIENT) private readonly authClient: ClientProxy
  ) {}

  async can(input: {
    userId: number;
    appId: string;
    action: string;
    subject: string;
  }): Promise<boolean> {
    const { userId, appId, action, subject } = input;
    try {
      const result = await firstValueFrom(
        this.authClient.send(
          { cmd: MS_AUTH_JOBS.CHECK_ABILITY },
          { userId, projectId: appId, action, subject }
        )
      );
      return result?.allowed === true;
    } catch (error) {
      this.logger.warn(
        `Ability check denied or failed for user ${userId} (${action} on ${subject}): ${
          (error as Error)?.message ?? error
        }`
      );
      return false;
    }
  }

  async assertCanSign(input: {
    userId: number;
    appId: string;
    level: number;
    entityType: ApprovalEntityType;
  }): Promise<void> {
    const permission = approvalAction(input.level);
    const allowed = await this.can({
      userId: input.userId,
      appId: input.appId,
      action: permission,
      subject: APPROVAL_SUBJECT[input.entityType],
    });
    if (!allowed) {
      throw new RpcException({
        message: `You do not have permission to sign approval layer ${input.level}`,
        code: 'APPROVAL_ERR_NOT_AUTHORIZED',
        params: { level: input.level, permission },
      });
    }
  }
}
