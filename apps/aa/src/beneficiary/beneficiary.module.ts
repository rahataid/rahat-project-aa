import { forwardRef, Module } from '@nestjs/common';
import { ClientsModule, Transport } from '@nestjs/microservices';
import { PrismaModule } from '@rumsan/prisma';
import { BeneficiaryController } from './beneficiary.controller';
import { BeneficiaryService } from './beneficiary.service';
import { StatsModule } from '../stats';
import { BeneficiaryStatService } from './beneficiaryStat.service';
import { BullModule } from '@nestjs/bull';
import { BQUEUE, CORE_MODULE } from '../constants';
// TODO: STELLAR DETACH - re-add once stellar module is rewritten.
// import { StellarModule } from '../stellar/stellar.module';
import { SettingsModule } from '@rumsan/settings';
import { BeneficiaryMultisigService } from './beneficiary.multisig.service';
import { PayoutsModule } from '../payouts/payouts.module';
import { QrPdfService } from './qr-pdf.service';
import { PdfGenerationProcessor } from '../processors/pdf-generation.processor';
import { QueueModule } from '../queue/queue.module';
import { ApprovalsModule } from '../approvals/approvals.module';

@Module({
  imports: [
    forwardRef(() => PayoutsModule),
    QueueModule,
    ApprovalsModule,
    PrismaModule,
    // StellarModule,
    SettingsModule,
    ClientsModule.register([
      {
        name: CORE_MODULE,
        transport: Transport.REDIS,
        options: {
          host: process.env.REDIS_HOST,
          port: +process.env.REDIS_PORT,
          password: process.env.REDIS_PASSWORD,
        },
      },
    ]),
    StatsModule,
    BullModule.registerQueue({
      name: BQUEUE.CONTRACT,
    }),
    BullModule.registerQueue({
      name: BQUEUE.BENEFICIARY,
    }),
    // TODO: STELLAR DETACH - no provider in this module injects BQUEUE.STELLAR.
    // BullModule.registerQueue({
    //   name: BQUEUE.STELLAR,
    // }),
    BullModule.registerQueue({
      name: BQUEUE.QR_PDF,
    }),
    // BeneficiaryService enqueues RECEIVER_PHONE_SYNC jobs onto this queue on phone edits.
    BullModule.registerQueue({
      name: BQUEUE.STELLAR_SDP,
    }),
  ],
  controllers: [BeneficiaryController],
  providers: [
    BeneficiaryService,
    BeneficiaryStatService,
    BeneficiaryMultisigService,
    QrPdfService,
    PdfGenerationProcessor,
  ],
  exports: [BeneficiaryService, BeneficiaryStatService, QrPdfService],
})
export class BeneficiaryModule {}
