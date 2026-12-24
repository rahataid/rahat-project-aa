import { ApiProperty } from '@nestjs/swagger';
import { ApprovalEntityType } from '@prisma/client';
import { Allow, IsEnum, IsOptional, IsString, IsUUID } from 'class-validator';
import { ApprovalActor } from './approval-actor.dto';

export class GetApprovalDto {
  @ApiProperty({ description: 'UUID of the approval request', required: false })
  @IsOptional()
  @IsUUID()
  uuid?: string;

  @ApiProperty({ enum: ApprovalEntityType, required: false })
  @IsOptional()
  @IsEnum(ApprovalEntityType)
  entityType?: ApprovalEntityType;

  @ApiProperty({ description: 'Payout uuid or reservation uuid', required: false })
  @IsOptional()
  @IsString()
  entityUuid?: string;

  @ApiProperty({ description: 'User asking for the request' })
  @Allow()
  user: ApprovalActor;

  @ApiProperty({ description: 'Project id used for the ability check' })
  @IsString()
  appId: string;
}
