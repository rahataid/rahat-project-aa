import { ApiProperty } from '@nestjs/swagger';
import { Allow, IsOptional, IsString, IsUUID } from 'class-validator';
import { ApprovalActor } from './approval-actor.dto';

export class ApproveRequestDto {
  @ApiProperty({ description: 'UUID of the approval request' })
  @IsUUID()
  uuid: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  note?: string;

  @ApiProperty({ description: 'User signing the current layer' })
  @Allow()
  user: ApprovalActor;

  @ApiProperty({ description: 'Project id used for the ability check' })
  @IsString()
  appId: string;
}
