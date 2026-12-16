import { ApiProperty } from '@nestjs/swagger';
import { Allow, IsNotEmpty, IsString, IsUUID } from 'class-validator';
import { ApprovalActor } from './approval-actor.dto';

export class RejectRequestDto {
  @ApiProperty({ description: 'UUID of the approval request' })
  @IsUUID()
  uuid: string;

  @ApiProperty({ description: 'Why the request is rejected' })
  @IsString()
  @IsNotEmpty()
  reason: string;

  @ApiProperty({ description: 'User rejecting at the current layer' })
  @Allow()
  user: ApprovalActor;

  @ApiProperty({ description: 'Project id used for the ability check' })
  @IsString()
  appId: string;
}
