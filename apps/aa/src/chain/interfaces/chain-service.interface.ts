import type { MediaItem } from '../../utils/evidence';

export class SendAssetDto {
  amount: string | number;
  phoneNumber: string;
  receiverAddress: string;
  otp: string;
  /** Legacy: single URL string (paired with fileName). New: [{ mediaUrl, filename }]. */
  mediaUrl?: string | MediaItem[];
  fileName?: string;
  skipOtpVerification?: boolean;
  otpSkipReason?: string;
}

export interface IChainService {
  // Token operations
  assignTokens(data: AssignTokensDto): Promise<any>;
  transferTokens(data: TransferTokensDto): Promise<any>;

  // Disbursement operations
  disburse(data: DisburseDto): Promise<any>;
  preDisburse?(data: DisburseDto): Promise<any>;
  getDisbursementStatus(id: string): Promise<any>;
  getDisbursementProgress(groupUuid: string): Promise<any>;

  // Send otp operations
  sendOtp(data: SendOtpDto): Promise<any>;
  sendAssetToVendor(data: SendAssetDto): Promise<any>;
  // getWalletBalance, getRahatTokenBalance, getDisbursementStats
  // Account operations
  fundAccount(data: FundAccountDto): Promise<any>;
  checkBalance(address: string): Promise<any>;
  getWalletBalance?(data: { address: string }): Promise<any>;
  getRahatTokenBalance?(data: { address: string }): Promise<any>;
  getDisbursementStats(payload: {
    startDate?: string;
    endDate?: string;
  }): Promise<any[]>;

  // Authentication operations
  verifyOtp(data: VerifyOtpDto): Promise<any>;
  /** Side-effect-free OTP check: true/false, never throws on mismatch. */
  checkOtp(data: CheckOtpDto): Promise<boolean>;

  // CVA evidence: append media to the beneficiary's latest redeem record
  addCvaEvidence(data: AddCvaEvidenceDto): Promise<any>;

  addInkindEvidence(data: AddCvaEvidenceDto): Promise<any>;

  // Trigger operations (optional for chains that support it)
  addTrigger?(data: AddTriggerDto): Promise<any>;
  addTriggerOnChain?(data: AddTriggerDto): Promise<any>;
  updateTrigger?(data: UpdateTriggerDto): Promise<any>;

  // Utility methods
  validateAddress(address: string): boolean;
  getChainType(): ChainType;

  // Inkind redemption
  redeemInkind?(redeemDto: RedeemInkindDto): Promise<any>;
  redeemVendorInkindTokens?(
    redeemVendorInkindDto: RedeemInkindTokenForCashDto
  ): Promise<any>;

  // Offline redemption (batched, no OTP)
  transferOfflineRedemptionBatch(
    items: OfflineTransferItem[]
  ): Promise<OfflineTransferResult[]>;
}

export interface OfflineTransferItem {
  beneficiaryWalletAddress: string;
  vendorWalletAddress: string;
  amount: string | number;
}

export interface OfflineTransferResult {
  beneficiaryWalletAddress: string;
  txHash?: string;
  error?: string;
}

export type ChainType = 'stellar' | 'evm';

export interface AssignTokensDto {
  beneficiaryAddress: string;
  amount: number;
  tokenType?: string;
  metadata?: any;
}

export class DisburseDto {
  dName: string;
  groups?: string[];
  requestApproval?: boolean;
}

export interface FundAccountDto {
  walletAddress: string;
  amount?: number;
  secretKey?: string;
}

export interface SendOtpDto {
  phoneNumber: string;
  amount: number;
  vendorUuid: string;
}

export interface TransferTokensDto {
  fromAddress: string;
  toAddress: string;
  amount: number;
  tokenType?: string;
}

export interface VerifyOtpDto {
  phoneNumber: string;
  otp: string;
  transactionData: any;
}

export interface CheckOtpDto {
  otp: string;
  phoneNum: string;
}

export interface AddCvaEvidenceDto {
  phoneNumber: string;
  evidence: MediaItem[];
}

export interface AddTriggerDto {
  id: string;
  trigger_type: string;
  phase: string;
  title: string;
  source: string;
  params: any;
}

export interface UpdateTriggerDto {
  id: string;
  params?: any;
  source?: string;
  isTriggered?: boolean;
}

export interface RedeemInkindDto {
  beneficiaryAddress: string;
  inkindId: string[];
  vendorAddress: string;
  /** Total quantity redeemed across inkindId — used by chains that move real value (e.g. Stellar). */
  amount?: number;
  /** Redemption evidence, written to each redemption's info.mediaUrl once the tx confirms. */
  evidence?: { mediaUrl?: string | MediaItem[]; fileName?: string };
}

export interface RedeemInkindTokenForCashDto {
  vendorAddress: string;
  amount: string;
  redemptionUuid: string;
}
