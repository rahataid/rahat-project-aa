import { ApiProperty } from '@nestjs/swagger';
import { ApprovalEntityType, ApprovalStatus } from '@prisma/client';
import { Type } from 'class-transformer';
import { Allow, IsEnum, IsInt, IsOptional, IsString, Min } from 'class-validator';
import { ApprovalActor } from './approval-actor.dto';

export class ListApprovalsDto {
  @ApiProperty({ enum: ApprovalEntityType, required: false })
  @IsOptional()
  @IsEnum(ApprovalEntityType)
  entityType?: ApprovalEntityType;

  @ApiProperty({ enum: ApprovalStatus, required: false })
  @IsOptional()
  @IsEnum(ApprovalStatus)
  status?: ApprovalStatus;

  @ApiProperty({
    description: 'Only pending requests waiting on this layer',
    required: false,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  waitingLevel?: number;

  @ApiProperty({ required: false })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiProperty({ required: false })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  perPage?: number;

  @ApiProperty({ description: 'User asking for the list' })
  @Allow()
  user: ApprovalActor;

  @ApiProperty({ description: 'Project id used for the ability check' })
  @IsString()
  appId: string;
}
