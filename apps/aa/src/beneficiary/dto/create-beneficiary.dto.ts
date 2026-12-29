import {
  DisbursementStatus,
  GroupPurpose,
  PayoutMode,
  PayoutType,
} from '@prisma/client';
import { BaseBeneficiaryDto } from '@rahat-project/cva';
import { Enums } from '@rahataid/sdk';
import {
  IsArray,
  IsEnum,
  IsNumber,
  IsOptional,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { CreatePayoutDto } from '../../payouts/dto/create-payout.dto';

interface optionalBeneficiaryFields {
  benTokens?: number;
  gender?: Enums.Gender;
  isVerified?: boolean;
}

export class CreateBeneficiaryDto extends BaseBeneficiaryDto {
  constructor(data: CreateBeneficiaryDto & optionalBeneficiaryFields) {
    super(data);
    this.gender = data.gender;
    this.benTokens = data.benTokens;
  }

  @IsOptional()
  @IsNumber()
  benTokens?: number;

  @IsOptional()
  @IsEnum(Enums.Gender)
  gender?: Enums.Gender;
}

export interface AddBeneficiaryGroups {
  name: string;
  beneficiaries: Array<{
    uuid: string;
  }>;
}

export interface AddTokenToGroup {
  beneficiaryGroupId: string;
  numberOfTokens: number;
  totalTokensReserved: number;
  // Must equal what suggest_allocation returns now; omit to split equally.
  allocations?: { beneficiaryId: string; amount: number }[];
  title: string;
  user?: any;
  isPayoutIntegrated: boolean;
  // Stellar only: close the group's open payout (CANCELLED redeems), return remaining
  // beneficiary tokens to the distribution wallet, then reserve again.
  skipOldPayoutForRemaining?: boolean;
  params?: {
    type: PayoutType;
    mode: PayoutMode;
    status?: string;
    extras?: any;
    payoutProcessorId?: string;
    user?: any;
    disbursementStatus?: string;
  };
}

export interface AssignBenfGroupToProject {
  beneficiaryGroupData: {
    id: number;
    uuid: string;
    name: string;
    groupPurpose: GroupPurpose;
    groupedBeneficiaries?: Array<{
      id: number;
      uuid: string;
      beneficiaryGroupId: string;
      beneficiaryId: string;
      createdAt: Date;
      updatedAt: Date;
      deletedAt: Date | null;
    }>;
  };
}

export class CreateBulkBeneficiaryDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateBeneficiaryDto)
  beneficiaries: CreateBeneficiaryDto[];
}

export interface CreateBenfAddGroupToProjectDto {
  beneficiaryGroupId: string;
  beneficiaryGroupName: string;
  groupPurpose: GroupPurpose;
  projectId: string;
  beneficiaries: Array<{
    uuid: string;
    walletAddress: string;
    phone: string | null;
    extras: Record<string, any> | null;
    isVerified: boolean;
    type: string;
    beneficiaryGroupId: string;
    gender?: Enums.Gender;
    createdAt: string;
    updatedAt: string;
  }>;
}
