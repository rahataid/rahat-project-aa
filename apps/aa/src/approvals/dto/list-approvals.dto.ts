import { ApiProperty } from '@nestjs/swagger';
import { ApprovalEntityType, ApprovalStatus } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  Allow,
  ArrayMaxSize,
  IsArray,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Min,
} from 'class-validator';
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

  @ApiProperty({
    description: 'Only requests for these items (payout or reservation uuids)',
    required: false,
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  entityUuids?: string[];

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
