import { Inject, Injectable, Logger } from '@nestjs/common';
import { ClientProxy, RpcException } from '@nestjs/microservices';
import { ApprovalEntityType } from '@prisma/client';
import {
  AUTH_SERVICE_CLIENT,
  MS_AUTH_JOBS,
} from '@rumsan/user/ability/ms-rpc-auth';
import { firstValueFrom } from 'rxjs';
import { ACTIONS, SUBJECTS } from '../common/ability.constants';
import {
  APPROVAL_SUBJECT,
  APPROVE_ACTION,
  ApprovalLayer,
} from './approval-settings';

const GET_USER_ROLES = 'auth.get_user_roles';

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
      console.log({ error });
      this.logger.warn(
        `Ability check denied or failed for user ${userId} (${action} on ${subject}): ${
          (error as Error)?.message ?? error
        }`
      );
      return false;
    }
  }

  async rolesOf(userId: number, appId: string): Promise<string[]> {
    try {
      const result = await firstValueFrom(
        this.authClient.send(
          { cmd: GET_USER_ROLES },
          { userId, projectId: appId }
        )
      );
      return Array.isArray(result?.roles) ? result.roles : [];
    } catch (error) {
      this.logger.warn(
        `Role lookup failed for user ${userId}: ${
          (error as Error)?.message ?? error
        }`
      );
      return [];
    }
  }

  async isLayerApprover(input: {
    userId: number;
    appId: string;
    entityType: ApprovalEntityType;
    layer: ApprovalLayer;
  }): Promise<boolean> {
    const { userId, appId, entityType, layer } = input;
    // Manage all covers approve, so a user denied approve is not an admin either.
    const permitted = await this.can({
      userId,
      appId,
      action: APPROVE_ACTION,
      subject: APPROVAL_SUBJECT[entityType],
    });
    console.log({ permitted });
    if (!permitted) return false;
    const wanted = layer.role.trim().toLowerCase();
    console.log({ wanted });
    const roles = await this.rolesOf(userId, appId);
    console.log(roles);
    console.log(userId, appId);
    if (roles.some((role) => role.trim().toLowerCase() === wanted)) {
      console.log(wanted);
      return true;
    }
    return this.can({
      userId,
      appId,
      action: ACTIONS.MANAGE,
      subject: SUBJECTS.ALL,
    });
  }

  async assertCanSign(input: {
    userId: number;
    appId: string;
    level: number;
    entityType: ApprovalEntityType;
    layer: ApprovalLayer;
  }): Promise<void> {
    if (!(await this.isLayerApprover(input))) {
      throw new RpcException({
        message: `Only ${input.layer.role} can sign approval layer ${input.level}`,
        code: 'APPROVAL_ERR_NOT_AUTHORIZED',
        params: { level: input.level, role: input.layer.role },
      });
    }
  }
}
