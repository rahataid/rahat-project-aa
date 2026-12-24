import { BullModule } from '@nestjs/bull';
import { Module, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ScheduleModule } from '@nestjs/schedule';
import { MS_TRIGGER_CLIENTS, RahatCvaModule } from '@rahat-project/cva';
import { SettingsModule } from '@rumsan/settings';
import { BeneficiaryModule } from '../beneficiary/beneficiary.module';
import { CashTrackerModule } from '../cash-tracker';
import { GrievancesModule } from '../grievances/grievances.module';
import { InkindsModule } from '../inkinds';
import { ListenersModule } from '../listeners/listeners.module';
import { ProcessorsModule } from '../processors/processors.module';
import { StakeholdersModule } from '../stakeholders/stakeholders.module';
import { StatsModule } from '../stats';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { CommsModule } from '../comms/comms.module';
import { ClientsModule, Transport } from '@nestjs/microservices';
import { VendorsModule } from '../vendors/vendors.module';
import { AuthModule } from '../auth/auth.module';
import { ApprovalsModule } from '../approvals/approvals.module';
import { PayoutsModule } from '../payouts/payouts.module';
import { QueueService } from '../queue/queue.service';
import { QueueModule } from '../queue/queue.module';
import { AsyncQueueRecoveryService } from '../queue/async-queue-recovery.service';
import { BQUEUE } from '../constants';
import { ChainModule } from '../chain/chain.module';
import { OtpModule } from '../otp/otp.module';
import { FundallocationModule } from '../fundallocation/fundallocation.module';
import { GroupCashTransferModule } from '../group-cash-transfer/group-cash-transfer.module';
import { IvrTemplatesModule } from '../ivr-templates/ivr-templates.module';
import { StellarSponsorModule } from '../stellar-sponsor/stellar-sponsor.module';
import { HealthModule } from '../health/health.module';
import { CronModule } from '../cron/cron.module';
import { SseModule } from '../sse/sse.module';
import { RedisModule } from '../redis/redis.module';
import { DashboardReportsModule } from '../dashboard-reports';

@Module({
  imports: [
    RahatCvaModule.registerDefaultModules(),
    ConfigModule.forRoot({ isGlobal: true }),
    EventEmitterModule.forRoot({ maxListeners: 10, ignoreErrors: false }),
    BullModule.forRootAsync({
      imports: [ConfigModule],
      useFactory: async (configService: ConfigService) => ({
        redis: {
          host: configService.get('REDIS_HOST'),
          port: configService.get('REDIS_PORT'),
          password: configService.get('REDIS_PASSWORD'),
          connectionName: `nestjs-rahat-aa-${
            process.env.PROJECT_ID
          }-${Date.now()}`,
        },
      }),
      inject: [ConfigService],
    }),
    ClientsModule.register([
      {
        name: MS_TRIGGER_CLIENTS.RAHAT,
        transport: Transport.REDIS,
        options: {
          host: process.env['REDIS_HOST'],
          port: process.env['REDIS_PORT']
            ? parseInt(process.env['REDIS_PORT'])
            : 6379,
          password: process.env['REDIS_PASSWORD'],
        },
      },
    ]),
    BullModule.registerQueue({
      name: BQUEUE.STELLAR,
    }),
    BullModule.registerQueue({
      name: BQUEUE.OFFRAMP,
    }),
    BullModule.registerQueue({
      name: BQUEUE.VENDOR_CVA,
    }),
    BullModule.registerQueue({
      name: BQUEUE.COMMUNICATION,
    }),
    BullModule.registerQueue({
      name: BQUEUE.TRIGGER,
    }),
    BullModule.registerQueue({
      name: BQUEUE.SCHEDULE,
    }),
    BullModule.registerQueue({
      name: BQUEUE.CONTRACT,
    }),
    BullModule.registerQueue({ name: BQUEUE.EVM_TX }),
    BullModule.registerQueue({ name: BQUEUE.EVM_QUERY }),
    BullModule.registerQueue({ name: BQUEUE.QR_PDF }),
    BullModule.registerQueue({ name: BQUEUE.STELLAR_SPONSOR }),
    ProcessorsModule,
    StellarSponsorModule,
    BeneficiaryModule,
    StakeholdersModule,
    HealthModule,
    CronModule,
    SettingsModule,
    ScheduleModule.forRoot(),
    StatsModule,
    DashboardReportsModule,
    ListenersModule,
    CommsModule.forRoot(),
    VendorsModule,
    PayoutsModule,
    ChainModule,
    CashTrackerModule,
    GrievancesModule,
    InkindsModule,
    GroupCashTransferModule,
    IvrTemplatesModule,
    OtpModule,
    FundallocationModule,
    AuthModule,
    ApprovalsModule,
    SseModule,
    RedisModule,
    QueueModule,
  ],
  controllers: [AppController],
  providers: [AppService, QueueService],
})
export class AppModule implements OnModuleInit, OnModuleDestroy {
  constructor(
    private readonly queueService: QueueService,
    private readonly asyncQueueRecoveryService: AsyncQueueRecoveryService
  ) {}

  async onModuleInit() {
    console.log('🚀 Initializing application...');

    await this.queueService.waitForConnection();

    await this.setupProcessors();

    await this.asyncQueueRecoveryService.recoverAll();

    console.log('✅ All queue processors initialized successfully');
  }

  async onModuleDestroy() {
    console.log('🔄 Shutting down queue processors...');
    await this.queueService.closeAllConnections();
    console.log('✅ All queue connections closed');
  }

  private async setupProcessors() {
    try {
      await this.queueService.verifyProcessorsReady();

      console.log('📋 Queue processors verification completed');
    } catch (error) {
      console.error('❌ Failed to setup processors:', error);
      throw error;
    }
  }
}
