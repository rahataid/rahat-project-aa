import { Process, Processor } from '@nestjs/bull';
import { Logger, Injectable } from '@nestjs/common';
import { Job } from 'bull';
import { BQUEUE, JOBS } from '../constants';
import { RpcException } from '@nestjs/microservices';
import { PrismaService } from '@rumsan/prisma';
import {
  VendorOfflinePayoutDto,
  BeneficiaryOtpData,
  CreateClaimDto,
  VendorOnlinePayoutDto,
} from '../vendors/dto/vendor-offline-payout.dto';
// TODO: STELLAR DETACH - re-enable once stellar module is rewritten and exposes
// equivalent OTP verification / asset transfer methods.
// import { StellarService } from '../stellar/stellar.service';
import { getOtpHash } from '../utils/hash';
import { OtpService } from '../otp/otp.service';
import { Prisma } from '@prisma/client';
import { ApprovalsService } from '../approvals/approvals.service';
import { getAllocations } from '../allocation/allocation';

@Processor(BQUEUE.VENDOR_CVA)
@Injectable()
export class VendorOfflinePayoutProcessor {
  private readonly logger = new Logger(VendorOfflinePayoutProcessor.name);

  constructor(
    private readonly otpService: OtpService,
    private readonly prismaService: PrismaService, // TODO: STELLAR DETACH - re-add once stellar module is rewritten. // private readonly stellarService: StellarService,
    private readonly approvalsService: ApprovalsService
  ) {}

  @Process({ name: JOBS.VENDOR.ONLINE_PAYOUT, concurrency: 5 })
  async processVendorOnlinePayout(job: Job<VendorOnlinePayoutDto>) {
    const { data } = job;
    try {
      this.logger.log(
        `Processing vendor online payout for group ${data.beneficiaryGroupUuid}`,
        VendorOfflinePayoutProcessor.name
      );

      // Fetch beneficiary group tokens and payout details
      const beneficiaryGroupTokens =
        await this.prismaService.beneficiaryGroupTokens.findFirst({
          where: data.beneficiaryGroupTokenUuid
            ? { uuid: data.beneficiaryGroupTokenUuid }
            : { groupId: data.beneficiaryGroupUuid, status: 'NOT_DISBURSED' },
          include: {
            payout: true,
            beneficiaryGroup: {
              include: {
                beneficiaries: {
                  include: {
                    beneficiary: true,
                  },
                },
              },
            },
          },
        });

      if (!beneficiaryGroupTokens) {
        throw new Error(
          `No beneficiary group tokens found for group ${data.beneficiaryGroupUuid}`
        );
      }

      const { payout, beneficiaryGroup } = beneficiaryGroupTokens;

      if (
        payout &&
        (await this.approvalsService.isBlocked('PAYOUT', payout.uuid))
      ) {
        this.logger.warn(
          `Payout ${payout.uuid} is not cleared by approval; no redeems created`,
          VendorOfflinePayoutProcessor.name
        );
        return;
      }

      // Validate amount is provided
      if (!data.amount) {
        throw new Error('Amount is required for vendor offline payout');
      }

      // Extract beneficiaries from the group
      const beneficiaries = beneficiaryGroup.beneficiaries.map(
        (bg) => bg.beneficiary
      );

      if (!beneficiaries || beneficiaries.length === 0) {
        throw new Error(
          `No beneficiaries found in group ${data.beneficiaryGroupUuid}`
        );
      }

      this.logger.log(
        `Found ${beneficiaries.length} beneficiaries in group ${data.beneficiaryGroupUuid}`,
        VendorOfflinePayoutProcessor.name
      );

      const { payees, amountByUuid } = this.resolvePayees(
        beneficiaryGroupTokens,
        beneficiaries,
        data.amount
      );

      const redeemLogPayloads: Prisma.BeneficiaryRedeemCreateManyInput[] =
        payees.map((beneficiary) => ({
          beneficiaryWalletAddress: beneficiary.walletAddress,

          amount: amountByUuid.get(beneficiary.uuid),
          transactionType: 'VENDOR_REIMBURSEMENT',
          status: 'PENDING',
          isCompleted: false,
          payoutId: payout.uuid,
          info: { mode: 'ONLINE' },
        }));

      // Create log entry for online payout processing
      await this.prismaService.beneficiaryRedeem.createMany({
        data: redeemLogPayloads,
      });

      this.logger.log(
        `Successfully processed vendor Online payout for group ${data.beneficiaryGroupUuid}`,
        VendorOfflinePayoutProcessor.name
      );
    } catch (error) {
      this.logger.error(
        `Failed to process vendor online payout for group ${job.data.beneficiaryGroupUuid}: ${error.message}`,
        error.stack,
        VendorOfflinePayoutProcessor.name
      );
      throw error;
    }
  }

  @Process({ name: JOBS.VENDOR.OFFLINE_PAYOUT, concurrency: 5 })
  async processVendorOfflinePayout(job: Job<VendorOfflinePayoutDto>) {
    const data = job.data;
    let status;
    if (data?.disbursementStatus) status = data.disbursementStatus;
    else status = 'DISBURSED';
    this.logger.log(
      `Processing vendor offline payout for group ${data.beneficiaryGroupUuid}`,
      VendorOfflinePayoutProcessor.name
    );

    try {
      // Fetch beneficiary group tokens and payout details
      const beneficiaryGroupTokens =
        await this.prismaService.beneficiaryGroupTokens.findFirst({
          where: data.beneficiaryGroupTokenUuid
            ? { uuid: data.beneficiaryGroupTokenUuid }
            : { groupId: data.beneficiaryGroupUuid, status: status },
          include: {
            payout: true,
            beneficiaryGroup: {
              include: {
                beneficiaries: {
                  include: {
                    beneficiary: true,
                  },
                },
              },
            },
          },
        });

      if (!beneficiaryGroupTokens) {
        throw new Error(
          `No beneficiary group tokens found for group ${data.beneficiaryGroupUuid}`
        );
      }

      const { payout, beneficiaryGroup } = beneficiaryGroupTokens;

      if (
        payout &&
        (await this.approvalsService.isBlocked('PAYOUT', payout.uuid))
      ) {
        this.logger.warn(
          `Payout ${payout.uuid} is not cleared by approval; no OTPs sent`,
          VendorOfflinePayoutProcessor.name
        );
        return;
      }

      // Validate amount is provided
      if (!data.amount) {
        throw new Error('Amount is required for vendor offline payout');
      }

      // Extract beneficiaries from the group
      const beneficiaries = beneficiaryGroup.beneficiaries.map(
        (bg) => bg.beneficiary
      );

      if (!beneficiaries || beneficiaries.length === 0) {
        throw new Error(
          `No beneficiaries found in group ${data.beneficiaryGroupUuid}`
        );
      }

      this.logger.log(
        `Found ${beneficiaries.length} beneficiaries in group ${data.beneficiaryGroupUuid}`,
        VendorOfflinePayoutProcessor.name
      );

      const { payees, amountByUuid } = this.resolvePayees(
        beneficiaryGroupTokens,
        beneficiaries,
        data.amount
      );

      // Send OTP to all beneficiaries in the group
      const result = await this.sendOtpToGroupDirect(
        payees,
        payout.payoutProcessorId,
        amountByUuid,
        payout.uuid // Pass the payout UUID
      );

      this.logger.log(
        `Successfully processed vendor offline payout for group ${data.beneficiaryGroupUuid}`,
        VendorOfflinePayoutProcessor.name
      );

      return result;
    } catch (error) {
      this.logger.error(
        `Failed to process vendor offline payout for group ${data.beneficiaryGroupUuid}: ${error.message}`,
        error.stack,
        VendorOfflinePayoutProcessor.name
      );
      throw error;
    }
  }

  @Process({ name: JOBS.VENDOR.PROCESS_OFFLINE_TOKEN_TRANSFER, concurrency: 1 })
  async processOfflineTokenTransfer(
    job: Job<{
      vendorUuid: string;
      beneficiaryUuid: string;
      amount: number;
      otp: string;
    }>
  ) {
    try {
      const { vendorUuid, beneficiaryUuid, amount, otp } = job.data;

      this.logger.log(
        `Processing offline token transfer for vendor ${vendorUuid}, beneficiary ${beneficiaryUuid}`,
        VendorOfflinePayoutProcessor.name
      );

      // Get beneficiary
      const beneficiary = await this.prismaService.beneficiary.findUnique({
        where: { uuid: beneficiaryUuid },
      });
      if (!beneficiary) {
        throw new Error('Beneficiary not found');
      }

      // Get vendor
      const vendor = await this.prismaService.vendor.findUnique({
        where: { uuid: vendorUuid },
      });
      if (!vendor) {
        throw new Error('Vendor not found');
      }

      // Find the correct beneficiaryRedeem record
      const redeemRecord = await this.prismaService.beneficiaryRedeem.findFirst(
        {
          where: {
            vendorUid: vendorUuid,
            beneficiaryWalletAddress: beneficiary.walletAddress,
            transactionType: 'VENDOR_REIMBURSEMENT',
          },
          orderBy: { createdAt: 'desc' },
        }
      );
      if (!redeemRecord) {
        throw new Error(
          'No pending redeem record found for this beneficiary and vendor'
        );
      }

      // TODO: STELLAR DETACH - offline token transfer relied on
      // StellarService.verifyOTP and StellarService.sendAssetToVendor to validate
      // the OTP and move tokens from beneficiary to vendor on-chain. Re-implement
      // this flow once the stellar module is rewritten.
      // // Use StellarService.verifyOTP for OTP validation and marking as verified
      // await this.stellarService['verifyOTP'](
      //   otp,
      //   (beneficiary.extras as any).phone,
      //   amount
      // );
      //
      // // Send tokens from beneficiary to vendor using Stellar service (offline flow)
      // const transferResult = await this.stellarService.sendAssetToVendor(
      //   {
      //     phoneNumber: (beneficiary.extras as any).phone || '',
      //     receiverAddress: vendor.walletAddress,
      //     amount: amount.toString(),
      //     otp: otp,
      //   },
      //   true, // skipOtpVerification
      //   true // skipBeneficiaryRedeemCreation
      // );
      //
      // // Update the beneficiaryRedeem record
      // await this.prismaService.beneficiaryRedeem.update({
      //   where: { uuid: redeemRecord.uuid },
      //   data: {
      //     txHash: transferResult.txHash,
      //     isCompleted: true,
      //     status: 'COMPLETED',
      //     info: {
      //       ...(typeof redeemRecord.info === 'object' &&
      //       redeemRecord.info !== null
      //         ? redeemRecord.info
      //         : {}),
      //       message: 'Offline beneficiary redemption successful',
      //       transactionHash: transferResult.txHash,
      //       offrampWalletAddress: vendor.walletAddress,
      //       beneficiaryWalletAddress: beneficiary.walletAddress,
      //       otp: otp,
      //       mode: 'OFFLINE',
      //     },
      //   },
      // });
      //
      // this.logger.log(
      //   `Successfully processed offline token transfer for beneficiary ${beneficiaryUuid}. Transaction hash: ${transferResult.txHash}`,
      //   VendorOfflinePayoutProcessor.name
      // );
      //
      // return {
      //   success: true,
      //   transactionHash: transferResult.txHash,
      //   amount,
      //   beneficiaryUuid,
      //   vendorUuid,
      // };
      throw new RpcException(
        'Offline token transfer is temporarily disabled - stellar module detached. TODO: re-implement using the rewritten stellar module.'
      );
    } catch (error) {
      this.logger.error(
        `Failed to process offline token transfer for vendor/beneficiary: ${error.message}`,
        error.stack,
        VendorOfflinePayoutProcessor.name
      );
      throw new RpcException(error.message);
    }
  }

  // Who a vendor job pays, and how much. Without saved amounts the job total is
  // divided equally. With them the job total must match, and a member with no
  // saved amount (joined after the reservation) is not paid.
  private resolvePayees<T extends { uuid: string }>(
    reservation: {
      uuid: string;
      numberOfTokens: number;
      allocations?: unknown;
    },
    beneficiaries: T[],
    jobAmount: string
  ): { payees: T[]; amountByUuid: Map<string, number> } {
    const total = parseFloat(jobAmount);

    if (!reservation.allocations) {
      const share = total / beneficiaries.length;
      return {
        payees: beneficiaries,
        amountByUuid: new Map(beneficiaries.map((b) => [b.uuid, share])),
      };
    }

    // includes people who have since left the group
    const savedTotal = Object.values(
      reservation.allocations as Record<string, number>
    ).reduce((sum, amount) => sum + amount, 0);
    if (total !== savedTotal) {
      throw new Error(
        `Job amount ${jobAmount} does not match the saved amounts (${savedTotal}) of reservation ${reservation.uuid}`
      );
    }

    const amountByUuid = getAllocations(
      reservation,
      beneficiaries.map((b) => b.uuid)
    );
    return {
      payees: beneficiaries.filter((b) => amountByUuid.get(b.uuid) > 0),
      amountByUuid,
    };
  }

  private async sendOtpToGroupDirect(
    beneficiaries: any[],
    vendorUuid: string,
    amountByUuid: Map<string, number>,
    payoutUuid?: string
  ) {
    this.logger.log(
      `Sending OTP to ${beneficiaries.length} beneficiaries for vendor ${vendorUuid}`,
      VendorOfflinePayoutProcessor.name
    );

    // Verify vendor exists before proceeding
    const vendor = await this.prismaService.vendor.findUnique({
      where: { uuid: vendorUuid },
    });
    if (!vendor) {
      throw new Error(`Vendor with UUID ${vendorUuid} not found`);
    }

    const otpData: BeneficiaryOtpData[] = [];
    const bulkOtpRequests: CreateClaimDto[] = [];

    // Prepare bulk OTP requests
    for (const beneficiary of beneficiaries) {
      try {
        if (!beneficiary.extras.phone) {
          this.logger.warn(
            `Beneficiary ${beneficiary.uuid} has no phone number, skipping...`,
            VendorOfflinePayoutProcessor.name
          );
          continue;
        }
        const amount = String(amountByUuid.get(beneficiary.uuid));
        const beneficiaryAmount = parseInt(amount);
        if (isNaN(beneficiaryAmount) || beneficiaryAmount <= 0) {
          this.logger.warn(
            `Invalid amount for beneficiary ${beneficiary.uuid}: ${amount}`,
            VendorOfflinePayoutProcessor.name
          );
          continue;
        }
        bulkOtpRequests.push({
          phoneNumber: beneficiary.extras.phone,
          amount: beneficiaryAmount.toString(),
        });
      } catch (error) {
        this.logger.error(
          `Failed to prepare OTP for beneficiary ${beneficiary.uuid}: ${error.message}`,
          error.stack,
          VendorOfflinePayoutProcessor.name
        );
      }
    }

    if (bulkOtpRequests.length === 0) {
      this.logger.warn('No valid beneficiaries found for bulk OTP sending');
      return {
        success: true,
        otpData: [],
        totalBeneficiaries: beneficiaries.length,
        successfulOtps: 0,
      };
    }

    let bulkOtpResult = null;
    try {
      // Send bulk OTP using the bulk OTP service
      bulkOtpResult = await this.otpService.sendBulkOtp(bulkOtpRequests);
      this.logger.log(
        `Bulk OTP sent successfully for ${bulkOtpRequests.length} beneficiaries`,
        VendorOfflinePayoutProcessor.name
      );
    } catch (error) {
      this.logger.error(
        `Failed to send bulk OTP: ${error.message}`,
        error.stack,
        VendorOfflinePayoutProcessor.name
      );
      throw error;
    }

    // Process the bulk OTP results and store OTPs
    if (bulkOtpResult && bulkOtpResult.success) {
      for (const request of bulkOtpRequests) {
        const beneficiary = beneficiaries.find(
          (b) => b.extras.phone === request.phoneNumber
        );
        if (beneficiary) {
          try {
            // Store OTP with expiry date (1 month)
            const expiryDate = new Date();
            expiryDate.setMonth(expiryDate.getMonth() + 1);
            // Find the OTP for this request
            const result = bulkOtpResult.results.find(
              (r) => r.phoneNumber === request.phoneNumber && r.success
            );
            if (!result) {
              this.logger.error(
                `No OTP result found for phone ${request.phoneNumber}`,
                VendorOfflinePayoutProcessor.name
              );
              continue;
            }
            // Keep an existing OTP row untouched (hash, amount, expiry): sendBulkOtp reuses its code.
            // expiresAt is required by the schema, so it is only set when the row is created.
            let otpRow = await this.prismaService.otp.findUnique({
              where: { phoneNumber: request.phoneNumber },
            });
            if (otpRow && !otpRow.otp) {
              // plain code unknown, so sendBulkOtp generated a new one: only the code and its hash change
              otpRow = await this.prismaService.otp.update({
                where: { phoneNumber: request.phoneNumber },
                data: {
                  otp: `${result.otp}`,
                  otpHash: getOtpHash(`${result.otp}`),
                },
              });
            } else if (!otpRow) {
              otpRow = await this.prismaService.otp.create({
                data: {
                  phoneNumber: request.phoneNumber,
                  otp: `${result.otp}`,
                  otpHash: getOtpHash(`${result.otp}`),
                  amount: parseInt(request.amount),
                  expiresAt: expiryDate,
                },
              });
            }
            const otpHash = otpRow.otpHash;
            // Find or create beneficiaryRedeem record
            let redeemRecord =
              await this.prismaService.beneficiaryRedeem.findFirst({
                where: {
                  vendorUid: vendorUuid,
                  beneficiaryWalletAddress: beneficiary.walletAddress,
                  transactionType: 'VENDOR_REIMBURSEMENT',
                  // scope to this payout so rows of an earlier (e.g. skipped) payout are never re-pointed
                  payoutId: payoutUuid,
                },
                orderBy: { createdAt: 'desc' },
              });
            if (redeemRecord) {
              // Only update if not already completed or pending for this payout
              if (
                redeemRecord.status !== 'COMPLETED' &&
                redeemRecord.status !== 'PENDING'
              ) {
                const infoObj =
                  typeof redeemRecord.info === 'object' &&
                  redeemRecord.info !== null
                    ? redeemRecord.info
                    : {};
                await this.prismaService.beneficiaryRedeem.update({
                  where: { uuid: redeemRecord.uuid },
                  data: {
                    amount: parseInt(request.amount),
                    status: 'PENDING',
                    isCompleted: false,
                    payoutId: payoutUuid, // Include the payout ID for offline records
                    updatedAt: new Date(),
                    info: { ...infoObj, mode: 'OFFLINE' },
                  },
                });
              }
            } else {
              await this.prismaService.beneficiaryRedeem.create({
                data: {
                  vendorUid: vendorUuid,
                  beneficiaryWalletAddress: beneficiary.walletAddress,
                  amount: parseInt(request.amount),
                  transactionType: 'VENDOR_REIMBURSEMENT',
                  status: 'PENDING',
                  isCompleted: false,
                  payoutId: payoutUuid, // Include the payout ID for offline records
                  info: { mode: 'OFFLINE' },
                },
              });
            }
            otpData.push({
              phoneNumber: request.phoneNumber,
              walletAddress: beneficiary.walletAddress,
              amount: parseInt(request.amount),
              otpHash,
            });
          } catch (error) {
            this.logger.error(
              `Failed to store OTP for beneficiary ${beneficiary.uuid}: ${error.message}`,
              error.stack,
              VendorOfflinePayoutProcessor.name
            );
          }
        }
      }
    }

    this.logger.log(
      `Successfully processed OTP for ${otpData.length} out of ${beneficiaries.length} beneficiaries`,
      VendorOfflinePayoutProcessor.name
    );

    return {
      success: true,
      otpData,
      totalBeneficiaries: beneficiaries.length,
      successfulOtps: otpData.length,
      bulkOtpResult,
    };
  }
}
