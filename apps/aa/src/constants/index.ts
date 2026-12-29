import { STELLAR } from 'libs/stellar-sdk/src/constants/routes';

export const NAMESPACE = 'rahat.projects';

export const CORE_MODULE = 'RAHAT_CORE_PROJECT_CLIENT';
export const STELLAR_CLIENT = 'STELLAR_CLIENT';
export const STELLAR_SPONSOR_BATCH_SIZE = 12;
// Keep in sync with MAX_TRANSFERS_PER_BATCH in libs/stellar/src/operations/payment.ts
export const STELLAR_TRANSFER_BATCH_SIZE = 6;
// QR PDF card layout is fixed (4 cards/page), so the number of dynamic
// extra fields printed per card is capped to keep the card from overflowing.
export const QR_PDF_MAX_FIELDS = 5;
export const TRIGGGERS_MODULE = 'RAHAT_TRIGGERS_CLIENT';
export const CHAIN_SERVICE = 'CHAIN_SERVICE';

export const STELLER_UID = 'stellar';

export const DATA_SOURCES = {
  DHM: 'DHM',
  MANUAL: 'MANUAL',
  GLOFAS: 'GLOFAS',
};

export const TRIGGER_ACTIVITY = {
  EMAIL: 'EMAIL',
};

export const CONTROLLERS = {
  VENDOR: {
    CREATE: NAMESPACE + '.vendor.create',
    LIST: NAMESPACE + '.vendor.list',
    LISTONE: NAMESPACE + '.vendor.listone',
    UPDATE: NAMESPACE + '.vendor.update',
  },
  BENEFICIARY: {
    CREATE: NAMESPACE + '.beneficiary.create',
    LIST: NAMESPACE + '.beneficiary.list',
    LISTONE: NAMESPACE + '.beneficiary.listone',
    UPDATE: NAMESPACE + '.beneficiary.update',
  },
  PAYOUTS: {
    CREATE: NAMESPACE + '.payouts.create',
    LIST: NAMESPACE + '.payouts.list',
    GET: NAMESPACE + '.payouts.get',
    UPDATE: NAMESPACE + '.payouts.update',
    REMOVE: NAMESPACE + '.payouts.remove',
  },
};

export const JOBS = {
  APP: {
    RESET_ALL: 'rahat.jobs.beneficiary.create',
  },
  NOTIFICATION: {
    CREATE: 'rahat.jobs.notification.create',
  },
  PROJECT: {
    SETUP: 'rahat.jobs.project.setup',
    CREATE: 'rahat.jobs.project.create',
    LIST: 'rahat.jobs.project.list',
    GET: 'rahat.jobs.project.get',
    UPDATE: 'rahat.jobs.project.update',
    UPDATE_ADMIN: 'rahat.jobs.project.add_admin',
  },
  BENEFICIARY: {
    CREATE: 'rahat.jobs.beneficiary.create',
    ADD_BULK_TO_PROJECT: 'rahat.jobs.beneficiary.create_bulk',
    LIST: 'rahat.jobs.beneficiary.list',
    LIST_PROJECT_PII: 'rahat.jobs.beneficiary.list_project_pii',
    GET: 'rahat.jobs.beneficiary.get',
    GET_ONE_BENEFICIARY: 'rahat.jobs.beneficiary.find_one_beneficiary',
    GET_BENEFICIARY_BANK_ACCOUNT:
      'rahat.jobs.beneficiary.get_beneficiary_bank_account',
    UPDATE: 'rahat.jobs.beneficiary.update',
    REFER: 'rahat.jobs.beneficiary.get_referred',
    ADD_TO_PROJECT: 'rahat.jobs.beneficiary.add_to_project',
    BULK_ASSIGN_TO_PROJECT: 'rahat.jobs.beneficiary.bulk_assign',
    REMOVE: 'rahat.jobs.beneficiary.remove',
    ADD_GROUP: 'aa.jobs.beneficiary.addGroup',
    VALIDATE_TOKEN_ASSIGNMENT: 'aa.jobs.beneficiary.validate_token_assignment',
    RESERVE_TOKEN_TO_GROUP: 'aa.jobs.beneficiary.reserve_token_to_group',
    SUGGEST_ALLOCATION: 'aa.jobs.beneficiary.suggest_allocation',
    GET_ALL_GROUPS: 'aa.jobs.beneficiary.getAllGroups',
    GET_ALL_GROUPS_BY_UUIDS: 'aa.jobs.beneficiary.getAllGroupsByUuids',
    GET_ONE_GROUP: 'aa.jobs.beneficiary.getOneGroup',
    ADD_GROUP_TO_PROJECT: 'rahat.jobs.beneficiary.add_group_to_project',
    CREATE_BENF_ADD_GROUP_TO_PROJECT:
      'rahat.jobs.beneficiary.create_benf_add_group_to_project',
    GROUP_ASSIGN_SYNC_RESULT: 'rahat.jobs.beneficiary.group_assign_sync_result',
    SPONSOR_BENEFICIARY_GROUP: 'aa.jobs.beneficiary.sponsorBeneficiaryGroup',
    GET_ALL_TOKEN_RESERVATION: 'aa.jobs.beneficiary.getAllTokenReservation',
    GET_ONE_TOKEN_RESERVATION: 'aa.jobs.beneficiary.getOneTokenReservation',
    GET_RESERVATION_STATS: 'aa.jobs.beneficiary.getReservationStats',
    GET_REDEEM_INFO: 'aa.jobs.beneficiary.getRedeemInfo',
    GET_REDEEM_INFO_INKIND: 'aa.jobs.beneficiary.getRedeemInfoInkind',
    GET_BALANCE: 'aa.jobs.beneficiary.getBalance',
    CREATE_BENEFICIARY_WITH_DB_TRANSACTION:
      'aa.jobs.beneficiary.create_beneficiary_with_db_transaction',
    CREATE_BENEFICIARIES_IN_BATCHES:
      'aa.jobs.beneficiary.create_beneficiaries_in_batches',
    GET_TOKEN_DETAILS: 'aa.jobs.beneficiary.getTokenDetails',
    GENERATE_QR_PDF: 'aa.jobs.beneficiary.generateQrPdf',
    REGENERATE_QR_PDF: 'aa.jobs.beneficiary.regenerateQrPdf',
    GET_QR_PDF: 'aa.jobs.beneficiary.getQrPdf',
    EXPORT_GROUP_EXCEL: 'aa.jobs.beneficiary.exportGroupExcel',
    SYNC_IMPORTED_GROUP_BENEFICIARIES:
      'rahat.jobs.beneficiary.sync_imported_group_beneficiaries',
    SYNC_GROUP_BENEFICIARIES_TO_PROJECT_COMPLETED:
      'rahat.jobs.beneficiary.sync_group_beneficiaries_to_project_completed',
    REVOKE_SPONSORSHIP_FOR_GROUP:
      'aa.jobs.beneficiary.revokeSponsorshipForGroup',
    GET_SPONSORSHIP_STATUS_FOR_GROUP:
      'aa.jobs.beneficiary.getSponsorshipStatusForGroup',
    RETRY_SPONSORSHIP_FOR_GROUP: 'aa.jobs.beneficiary.retrySponsorshipForGroup',
    GET_PAYOUT_MODE: 'aa.jobs.beneficiary.getPayoutMode',
  },
  STELLAR: {
    DISBURSE: 'aa.jobs.stellar.disburse',
    DISBURSEMENT_QUEUE: `aa.jobs.stellar.disburse`,
    SEND_OTP: 'aa.jobs.stellar.sendOtp',
    SEND_ASSET_TO_VENDOR: 'aa.jobs.stellar.sendAssetToVendor',
    RETURN_TOKENS: 'aa.jobs.stellar.returnTokens',
    REDEEM_INKIND: 'aa.jobs.stellar.redeemInkind',
    SEND_ASSET_TO_VENDOR_BY_WALLET: `aa.jobs.stellar.sendAssetWithAddress`,
    // No longer used as a Bull job name directly — queued under
    // SPONSOR_QUEUE_SERIAL (see below) with 'FUND_STELLAR_ACCOUNT' as the
    // `type` tag in job data instead. Kept as documentation/history.
    FUND_STELLAR_ACCOUNT: 'aa.jobs.stellar.fundStellarAccount',
    CHECK_TRUSTLINE: 'aa.jobs.stellar.checkTrustline',
    CHECK_BULK_TRUSTLINE: 'aa.jobs.stellar.checkBulkTrustline',
    CHECK_BULK_TRUSTLINE_QUEUE: `aa.jobs.stellar.checkBulkTrustlineQueue`,
    ADD_ONCHAIN_TRIGGER: 'aa.jobs.stellar.addTriggerOnChain',
    UPDATE_ONCHAIN_TRIGGER: 'aa.jobs.stellar.updateTriggerOnChain',
    ADD_ONCHAIN_TRIGGER_QUEUE: `aa.jobs.stellar.getTriggerOnChainQueue`,
    UPDATE_ONCHAIN_TRIGGER_PARAMS_QUEUE: `aa.jobs.stellar.updateTriggerParamsOnChainQueue`,
    DISBURSE_ONCHAIN_QUEUE: `aa.jobs.stellar.disburseOnChainQueue`,
    DISBURSEMENT_STATUS_UPDATE: `aa.jobs.stellar.disburse_status_update`,
    GET_ONCHAIN_TRIGGER: 'aa.jobs.stellar.getTriggerOnChain',
    GET_STELLAR_STATS: 'aa.jobs.stellar.getStellarStats',
    GET_TRANSACTIONS: 'aa.jobs.stellar.getTransactions',
    FAUCET_TRUSTLINE: 'aa.jobs.stellar.faucetTrustline',
    INTERNAL_FAUCET_TRUSTLINE_QUEUE: `aa.jobs.stellar.internalFaucetTrustlineQueue`,
    INTERNAL_FAUCET_TRUSTLINE: `aa.jobs.stellar.internalFaucetTrustline`,
    GET_WALLET_BALANCE: 'aa.jobs.stellar.getWalletBalance',
    GET_VENDOR_STATS: 'aa.jobs.stellar.getVendorStats',
    TRANSFER_TO_OFFRAMP: `aa.jobs.stellar.transferToOfframp`,
    TRANSFER_TO_OFFRAMP_BATCH: `aa.jobs.stellar.transferToOfframpBatch`,
    GET_REDEMPTION_REQUEST: 'aa.jobs.stellar.getRedemptionRequest',
    RAHAT_FAUCET: 'aa.jobs.stellar.rahatFaucet',
    // No longer used as actual Bull job names — all three route through
    // SPONSOR_QUEUE_SERIAL below, with one of these as the `type` tag in job
    // data instead (see StellarSponsorProcessor). Kept as documentation/history.
    SPONSOR_ACCOUNTS_BATCH: 'aa.jobs.stellar.sponsorAccountsBatch',
    REVOKE_SPONSORSHIP_BATCH: 'aa.jobs.stellar.revokeSponsorshipBatch',
    // Single Bull job name all three sponsor-account operations (sponsor batch,
    // revoke batch, fund-vendor-XLM) are queued under, so Bull's per-job-name
    // `concurrency: 1` serializes all of them against each other — they share
    // one sponsor account's sequence number, so different job NAMES on the same
    // queue would otherwise still run concurrently against each other.
    SPONSOR_QUEUE_SERIAL: 'aa.jobs.stellar.sponsorQueueSerial',
  },
  STELLAR_SDP: {
    DISBURSE: 'aa.jobs.stellar_sdp.disburse',
    DISBURSEMENT_STATUS_UPDATE:
      'aa.jobs.stellar_sdp.disbursement_status_update',
    RECEIVER_PHONE_SYNC: 'aa.jobs.stellar_sdp.receiver_phone_sync', // PATCH a beneficiary's new phone to their SDP receiver
  },
  STELLAR_DIRECT: {
    DISBURSE: 'aa.jobs.stellar_direct.disburse',
  },
  WALLET: {
    GET_SECRET_BY_WALLET: 'rahat.jobs.wallet.getSecretByWallet',
    GET_BULK_SECRET_BY_WALLET: 'rahat.jobs.wallet.getBulkSecretByWallet',
  },
  OFFRAMP: {
    CREATE_OFFRAMP: 'aa.jobs.offramp.createOfframp',
    EXECUTE_OFFRAMP: 'aa.jobs.offramp.executeOfframp',
    LIST_OFFRAMP: 'aa.jobs.offramp.listOfframp',
    GET_OFFRAMP: 'aa.jobs.offramp.getOfframp',
    INSTANT_OFFRAMP: `aa.jobs.offramp.instantOfframp`,
    INSTANT_MANUAL_PAYOUT: `aa.jobs.offramp.instantManualPayout`,
    VERIFY_MANUAL_PAYOUT: `aa.jobs.offramp.verifyManualPayout`,
  },
  PAYOUT: {
    ASSIGN_TOKEN: 'aa.jobs.payout.assignToken',
    SEND_OTP: 'aa.jobs.payout.sendOtp',
    TRIGGER_PAYOUT: 'aa.jobs.payout.triggerPayout',
    TRIGGER_FAILED_PAYOUT_REQUEST: 'aa.jobs.payout.triggerFailedPayoutRequest',
    TRIGGER_ONE_FAILED_PAYOUT_REQUEST:
      'aa.jobs.payout.triggerOneFailedPayoutRequest',
    GET_PAYOUT_LOGS: 'aa.jobs.payout.getPayoutLogs',
    GET_PAYOUT_LOG: 'aa.jobs.payout.getPayoutLog',
    GET_PAYOUT_DETAILS: 'aa.jobs.payout.getPayoutDetails',
    CREATE: 'aa.jobs.payout.create',
    LIST: 'aa.jobs.payout.list',
    GET: 'aa.jobs.payout.get',
    GET_STATS: 'aa.jobs.payout.get_stats',
    UPDATE: 'aa.jobs.payout.update',
    GET_PAYMENT_PROVIDERS: 'aa.jobs.payout.getPaymentProviders',
    EXPORT_PAYOUT_LOGS: 'aa.jobs.payout.exportPayoutLogs',
    EXPORT_PAYOUT_LOGS_PDF_FILE: 'aa.jobs.payout.exportPayoutLogsPdfFile',
    VERIFY_MANUAL_PAYOUT: 'aa.jobs.payout.verifyManualPayout',
    COMPLETE_PAYOUT: 'aa.jobs.payout.complete',
  },
  STAKEHOLDERS: {
    GET_ALL: 'aa.jobs.stakeholders.getAll',
    GET_ONE: 'aa.jobs.stakeholders.getOne',
    ADD: 'aa.jobs.stakeholders.add',
    VALIDATE_BULK_STAKEHOLDERS: 'aa.jobs.stakeholders.validateBulkStakeholders',
    BULK_ADD: 'aa.jobs.stakeholders.bulkAdd',
    REMOVE: 'aa.jobs.stakeholders.remove',
    UPDATE: 'aa.jobs.stakeholders.update',
    GET_ALL_GROUPS: 'aa.jobs.stakeholders.getAllGroups',
    GET_ALL_GROUPS_BY_UUIDS: 'aa.jobs.stakeholders.getAllGroupsByUuids',
    GET_GROUP_DETAILS_BY_UUIDS: 'aa.jobs.stakeholders.getGroupDetailsByUuids',
    GET_ONE_GROUP: 'aa.jobs.stakeholders.getOneGroup',
    ADD_GROUP: 'aa.jobs.stakeholders.addGroup',
    UPDATE_GROUP: 'aa.jobs.stakeholders.updateGroup',
    DELETE_GROUP: 'aa.jobs.stakeholders.deleteGroup',
    EXPORT_GROUP: 'aa.jobs.stakeholders.exportGroup',
  },
  ACTIVITIES: {
    GET_ALL: 'ms.jobs.activities.getAll',
    GET_BY_STAKEHOLDER_UUID: 'ms.jobs.activities.getByStakeholderUuid',
  },
  SETTINGS: {
    CREATE: 'rahat.jobs.settings.create',
    LIST: 'rahat.jobs.settings.list',
    GET: 'rahat.jobs.settings.get',
    UPDATE: 'rahat.jobs.settings.update',
    UPDATE_VALUES: 'aa.jobs.settings.updateValues',
    REMOVE: 'rahat.jobs.settings.remove',
  },
  VERSION: {
    GET: 'aa.jobs.version.get',
  },
  CONTRACT: {
    // Token Management
    ASSIGN_TOKENS: 'aa.jobs.contract.assignTokens',
    TRANSFER_TOKENS: 'aa.jobs.contract.transferTokens',
    MINT_TOKENS: 'aa.jobs.contract.mintTokens',
    BURN_TOKENS: 'aa.jobs.contract.burnTokens',

    // Disbursement Operations
    DISBURSE_BATCH: `aa.jobs.contract.disburseBatch_${process.env.PROJECT_ID}`,
    DISBURSEMENT_STATUS_UPDATE: `aa.jobs.contract.disbursementStatusUpdate_${process.env.PROJECT_ID}`,

    // Account Management
    FUND_ACCOUNT: 'aa.jobs.contract.fundAccount',
    CHECK_BALANCE: 'aa.jobs.contract.checkBalance',

    // Trigger Management
    ADD_TRIGGER: 'aa.jobs.contract.addTrigger',
    UPDATE_TRIGGER_PARAMS: 'aa.jobs.contract.updateTriggerParams',
    TRIGGER_STATUS: 'aa.jobs.contract.triggerStatus',

    // Project Management
    CREATE_PROJECT: 'aa.jobs.contract.createProject',
    ADD_BENEFICIARY: 'aa.jobs.contract.addBeneficiary',
    REMOVE_BENEFICIARY: 'aa.jobs.contract.removeBeneficiary',

    // Budget Management
    INCREASE_BUDGET: 'aa.jobs.contract.increaseBudget',
    DECREASE_BUDGET: 'aa.jobs.contract.decreaseBudget',

    // Transaction Monitoring
    WAIT_FOR_CONFIRMATION: 'aa.jobs.contract.waitForConfirmation',
    RETRY_TRANSACTION: 'aa.jobs.contract.retryTransaction',
  },
  STATS: {
    GET_ALL: 'aa.jobs.stats.getAll',
    BACK_FILL: 'aa.jobs.stats.backFill',
    GET_MAP_LOCATION: 'aa.jobs.stats.getMapLocation',
    GET_ONE: 'aa.jobs.stats.getOne',
    MS_TRIGGERS_STATS: 'rahat.jobs.ms.trigggers.stats',
  },
  DASHBOARD_REPORTS: {
    LIST_REPORTS: 'aa.jobs.dashboard.listReports',
    EXPORT_FILE: 'aa.jobs.dashboard.exportReport',
  },
  VENDOR: {
    REIMBURSE: {
      CREATE: 'rahat.jobs.vendor.reimburse.create',
      LIST: 'rahat.jobs.vendor.reimburse.list',
      GET: 'rahat.jobs.vendor.reimburse.get',
    },
    UPDATE_DETAILS: 'rahat.jobs.vendor.update',
    CREATE_TOKEN_REDEMPTION: 'aa.jobs.vendor.token_redemption.create',
    GET_TOKEN_REDEMPTION: 'aa.jobs.vendor.token_redemption.get',
    UPDATE_TOKEN_REDEMPTION_STATUS:
      'aa.jobs.vendor.token_redemption.update_status',
    LIST_TOKEN_REDEMPTIONS: 'aa.jobs.vendor.token_redemption.list',
    GET_VENDOR_REDEMPTIONS:
      'aa.jobs.vendor.token_redemption.get_vendor_redemptions',
    GET_TOKEN_REDEMPTION_STATS: 'aa.jobs.vendor.token_redemption.get_stats',
    VERIFY_TOKEN_REDEMPTION: 'aa.jobs.vendor.token_redemption.verify',
    GET: 'rahat.jobs.vendor.get',
    LIST: 'rahat.jobs.vendor.list',
    LIST_WITH_PROJECT_DATA: 'rahat.jobs.vendor.list_with_project_data',
    GET_BENEFICIARIES: 'rahat.jobs.vendor.get_beneficiaries',
    FETCH_OFFLINE_BENEFICIARIES: 'aa.jobs.vendor.fetch_offline_beneficiaries',
    VERIFY_OFFLINE_OTP: 'aa.jobs.vendor.verify_offline_otp',
    TEST_OFFLINE_PAYOUT: 'aa.jobs.vendor.test_offline_payout',
    CREATE: 'rahat.jobs.vendor.create',
    ADD_TO_PROJECT: 'rahat.jobs.vendor.add_to_project',
    OFFLINE_PAYOUT: 'aa.jobs.vendor.offline_payout',
    ONLINE_PAYOUT: 'aa.jobs.vendor.online_payout',
    SEND_GROUP_OTP: 'aa.jobs.vendor.send_group_otp',
    PROCESS_OFFLINE_TOKEN_TRANSFER:
      'aa.jobs.vendor.process_offline_token_transfer',
    OFFLINE_REDEEM_BATCH: 'aa.jobs.vendor.offline_redeem_batch',
    QUEUE_OFFLINE_REDEMPTION: 'aa.jobs.vendor.queue_offline_redemption',
    SYNC_OFFLINE_DATA: 'aa.jobs.vendor.sync_offline_data',
    SEND_BULK_OTP: 'rahat.jobs.otp.send_bulk_otp',
  },
  BATCH_TRANSFER: {
    PROCESS_BATCH: 'aa.jobs.batch_transfer.process_batch',
    PROCESS_MANUAL_PAYOUT_BATCH:
      'aa.jobs.batch_transfer.process_manual_payout_batch',
  },
  GRIEVANCES: {
    CREATE: 'aa.jobs.grievances.create',
    LIST: 'aa.jobs.grievances.list',
    GET: 'aa.jobs.grievances.get',
    UPDATE: 'aa.jobs.grievances.update',
    REMOVE: 'aa.jobs.grievances.remove',
    UPDATE_STATUS: 'aa.jobs.grievances.updateStatus',
    GET_OVERVIEW_STATS: 'aa.jobs.grievances.getOverviewStats',
  },
  IVR_TEMPLATES: {
    CREATE: 'aa.jobs.ivrTemplates.create',
    LIST: 'aa.jobs.ivrTemplates.list',
    GET: 'aa.jobs.ivrTemplates.get',
    UPDATE: 'aa.jobs.ivrTemplates.update',
    DELETE: 'aa.jobs.ivrTemplates.delete',
    SEND_TEST_CALL: 'aa.jobs.ivrTemplates.sendTestCall',
  },
  EVM: {
    // Generic dispatcher job names — all EVM jobs route through one of these two
    TX_JOB: `aa.jobs.evm.tx_${process.env.PROJECT_ID}`, // write ops: serial (concurrency 1), signer required
    QUERY_JOB: `aa.jobs.evm.query_${process.env.PROJECT_ID}`, // read ops:  concurrent (concurrency 5), no signer
    // Original job-type identifiers — used as `type` field inside job.data
    ASSIGN_TOKENS: `aa.jobs.evm.assignTokens_${process.env.PROJECT_ID}`,
    DISBURSE_BATCH: `aa.jobs.evm.disburseBatch_${process.env.PROJECT_ID}`,
    DISBURSEMENT_STATUS_UPDATE: `aa.jobs.evm.disbursementStatusUpdate_${process.env.PROJECT_ID}`,
    FUND_ACCOUNT: `aa.jobs.evm.fundAccount_${process.env.PROJECT_ID}`,
    CHECK_BALANCE: `aa.jobs.evm.checkBalance_${process.env.PROJECT_ID}`,
    ADD_TRIGGER: `aa.jobs.evm.addTrigger_${process.env.PROJECT_ID}`,
    UPDATE_TRIGGER_PARAMS: `aa.jobs.evm.updateTriggerParams_${process.env.PROJECT_ID}`,
    REDEEM_INKIND: `aa.jobs.evm.redeemInkind_${process.env.PROJECT_ID}`,
    REDEEM_INKIND_TOKEN_FOR_CASH: `aa.jobs.evm.redeemTokenForCash_${process.env.PROJECT_ID}`,
  },
  CASH_TRACKER: {
    EXECUTE_ACTION: 'aa.jobs.cash-tracker.executeAction',
    GET_TRANSACTIONS: 'aa.jobs.cash-tracker.getTransactions',
    CREATE_BUDGET: 'aa.jobs.cash-tracker.createBudget',
  },
  INKINDS: {
    BULK_REDEEM_BATCH: 'aa.jobs.inkinds.bulkRedeemBatch',
    CREATE: 'aa.jobs.inkinds.create',
    UPDATE: 'aa.jobs.inkinds.update',
    DELETE: 'aa.jobs.inkinds.delete',
    GET: 'aa.jobs.inkinds.get',
    GET_SUMMARY: 'aa.jobs.inkinds.getSummary',
    GET_ONE: 'aa.jobs.inkinds.getOne',
    ADD_INKIND_STOCK: 'aa.jobs.inkindStock.add',
    GET_ALL_STOCK_MOVEMENTS: 'aa.jobs.inkindStock.getAllMovements',
    REMOVE_INKIND_STOCK: 'aa.jobs.inkindStock.remove',
    ASSIGN_GROUP_INKIND: 'aa.jobs.groupInkinds.assign',
    GET_BY_GROUP: 'aa.jobs.groupInkinds.getByGroup',
    GET_UNASSIGNED_GROUP_INKIND:
      'aa.jobs.groupInkinds.getUnassignedGroupInkind',
    GET_AVAILABLE_INKIND_FOR_BENEFICIARY:
      'aa.jobs.groupInkinds.getAvailableInkindByBeneficiary',
    GET_GROUP_INKIND_LOGS: 'aa.jobs.groupInkinds.getLogs',
    GET_LOGS_DETAILS_BY_VENDOR: 'aa.jobs.groupInkinds.getLogsDetailsByVendor',
    GET_GROUP_INKIND_LOGS_BY_VENDOR: 'aa.jobs.groupInkinds.getLogsByVendor',
    GET_LOGS_DETAILS_BY_TX_HASH: 'aa.jobs.groupInkinds.getLogsDetailsByTxHash',
    BENEFICIARY_INKIND_REDEEM: 'aa.jobs.beneficiaryInkinds.redeem',
    SEND_BENEFICIARY_OTP: 'aa.jobs.inkinds.sendBeneficiaryOtp',
    VALIDATE_BENEFICIARY_OTP: 'aa.jobs.inkinds.validateBeneficiaryOtp',
    BENEFICIARY_INKIND_DETAILS: 'aa.jobs.beneficiary.inKindDetails',
    GET_ALL_OFFLINE_BENEFICIARY_BY_VENDOR:
      'aa.jobs.inkinds.getAllOfflineBeneficiaryByVendor',
    REDEEM_OFFLINE_INKIND_BY_VENDOR:
      'aa.jobs.inkinds.redeemOfflineInkindByVendor',
    SEND_BENEFICIARY_OTP_ON_QUEUE: `aa.jobs.inkinds.sendBeneficiaryOtpOnQueue`,
    CREATE_VENDOR_REDEMPTION: 'aa.jobs.inkinds.createVendorRedemption',
    GET_VENDOR_AVAILABLE_INKIND_DETAILS:
      'aa.jobs.inkinds.getVendorAvailableInkindsDetails',
    GET_VENDOR_REDEMPTIONS: 'aa.jobs.inkinds.getVendorRedemptions',
    UPDATE_VENDOR_REDEMPTION_STATUS:
      'aa.jobs.inkinds.updateVendorRedemptionStatus',
    UPDATE_VENDOR_REDEMPTION_TX_HASH:
      'aa.jobs.inkinds.updateVendorRedemptionTxHash',
  },
  GROUP_CASH_TRANSFER: {
    CREATE: 'aa.jobs.groupCashTransfer.create',
    UPDATE: 'aa.jobs.groupCashTransfer.update',
    DELETE: 'aa.jobs.groupCashTransfer.delete',
    GET: 'aa.jobs.groupCashTransfer.get',
    GET_ONE: 'aa.jobs.groupCashTransfer.getOne',
    ASSIGN_FUND: 'aa.jobs.groupCashTransfer.assignFund',
    DISBURSE: 'aa.jobs.groupCashTransfer.disburse',
    GET_RECORDS: 'aa.jobs.groupCashTransfer.getRecords',
    GET_ONE_RECORD: 'aa.jobs.groupCashTransfer.getOneRecord',
    VALIDATE_BANK_ACCOUNT: 'aa.jobs.groupCashTransfer.validateBankAccount',
    GET_ALL_VALID: 'aa.jobs.groupCashTransfer.getAllValid',
    UPDATE_RECORD: 'aa.jobs.groupCashTransfer.updateRecord',
    GET_GCT_DATA: 'aa.jobs.groupCashTransfer.getGCTData',
    CONFIRM_DISBURSE: 'aa.jobs.groupCashTransfer.confirmDisburse',
    GET_TREASURY_INFO: 'aa.jobs.groupCashTransfer.getTreasuryInfo',
    SEND_OTP: 'aa.jobs.groupCashTransfer.sendOtp',
    VERIFY_OTP: 'aa.jobs.groupCashTransfer.verifyOtp',
  },
  MULTISIG: {
    GET_SAFE_OWNER: 'aa.jobs.safe-wallet.getOwner',
    CREATE_SAFE_TRANSACTION: 'aa.jobs.safe-wallet.createSafeTransaction',
  },
  SMS: {
    SEND_SMS: 'aa.jobs.sms.sendSms',
  },
  CHAIN: {
    REDEEM_INKIND: 'aa.jobs.chain.redeemInkind',
    REDEEM_VENDOR_INKIND_TOKENS: 'aa.jobs.chain.redeemVendorInkindTokens',
  },
  FUND_MANAGEMENT: {
    ADD_FUND: 'aa.jobs.fundManagement.add',
    TOKEN_DETAILS: 'aa.jobs.fundManagement.tokenDetails',
    TRANSFER_LIST: 'aa.jobs.fundManagement.transferList',
  },
  HEALTH: {
    GET: 'rahat.jobs.health.getcheck',
  },
  APPROVALS: {
    LIST: 'aa.jobs.approvals.list',
    GET: 'aa.jobs.approvals.get',
    APPROVE: 'aa.jobs.approvals.approve',
    REJECT: 'aa.jobs.approvals.reject',
  },
};

export const EVENTS = {
  BENEFICIARY_CREATED: 'events.beneficiary_created',
  BENEFICIARY_REMOVED: 'events.beneficiary_updated',
  BENEFICIARY_UPDATED: 'events.beneficiary_updated',
  AUTOMATED_TRIGGERED: 'events.automated_triggered',
  TOKEN_RESERVED: 'events.token_reserved',
  GROUP_TOKEN_RESERVED_FOR_DISBURSE: 'events.group_token_reserved_for_disburse',
  STAKEHOLDER_UPDATED: 'events.stakeholders_updated',
  STAKEHOLDER_CREATED: 'events.stakeholders_created',
  STAKEHOLDER_REMOVED: 'events.stakeholders_removed',
  TOKEN_DISBURSED: 'events.token_disbursed',
  BENEFICIARY_REDEEM_COMPLETED: 'events.beneficiary_redeem_completed',
  BENEFICIARY_GROUP_ADDED_TO_PROJECT:
    'events.beneficiary_group_added_to_project',
  BENEFICIARY_BATCH_ADDED_TO_GROUP: 'events.beneficiary_batch_added_to_group',
  BENEFICIARY_GROUP_SPONSORSHIP_REVOKE:
    'events.beneficiary_group_sponsorship_revoke',
  NOTIFICATION: {
    CREATE: 'events.notification.create',
  },
  APPROVAL: {
    COMPLETED: 'events.approval.completed',
    REJECTED: 'events.approval.rejected',
    SETTINGS_CHANGED: 'events.approval.settings_changed',
  },
};

export const BQUEUE = {
  SCHEDULE: `SCHEDULE_${process.env.PROJECT_ID}`,
  TRIGGER: `TRIGGER_${process.env.PROJECT_ID}`,
  CONTRACT: `CONTRACT_${process.env.PROJECT_ID}`,
  BENEFICIARY: `BENEFICIARY_${process.env.PROJECT_ID}`,
  COMMUNICATION: `COMMUNICATION_${process.env.PROJECT_ID}`,
  STELLAR: `STELLAR_${process.env.PROJECT_ID}`,
  STELLAR_SEND_ASSET: `STELLAR_SEND_ASSET_${process.env.PROJECT_ID}`,
  STELLAR_INKIND_REDEEM: `STELLAR_INKIND_REDEEM_${process.env.PROJECT_ID}`,
  STELLAR_CHECK_TRUSTLINE: `STELLAR_CHECK_TRUSTLINE_${process.env.PROJECT_ID}`,
  OFFRAMP: `OFFRAMP_${process.env.PROJECT_ID}`,
  EVM: `EVM_${process.env.PROJECT_ID}`,
  EVM_TX: `EVM_TX_${process.env.PROJECT_ID}`,
  EVM_QUERY: `EVM_QUERY_${process.env.PROJECT_ID}`,
  VENDOR_OFFLINE: `VENDOR_OFFLINE_${process.env.PROJECT_ID}`,
  VENDOR_CVA: `VENDOR_CVA_${process.env.PROJECT_ID}`,
  VENDOR: `VENDOR_${process.env.PROJECT_ID}`,
  BATCH_TRANSFER: `BATCH_TRANSFER_${process.env.PROJECT_ID}`,
  INKIND_BULK_REDEEM: `INKIND_BULK_REDEEM_${process.env.PROJECT_ID}`,
  NOTIFICATION: `NOTIFICATION_${process.env.PROJECT_ID}`,
  QR_PDF: `QR_PDF_${process.env.PROJECT_ID}`,
  STELLAR_SPONSOR: `STELLAR_SPONSOR_${process.env.PROJECT_ID}`,
  STELLAR_SDP: `STELLAR_SDP_${process.env.PROJECT_ID}`,
  STELLAR_DISBURSE: `STELLAR_DISBURSE_${process.env.PROJECT_ID}`,
  STELLAR_TRANSFER: `STELLAR_TRANSFER_${process.env.PROJECT_ID}`,
  STELLAR_TRANSFER_BATCH: `STELLAR_TRANSFER_BATCH_${process.env.PROJECT_ID}`,
  MANUAL_PAYOUT: `MANUAL_PAYOUT_${process.env.PROJECT_ID}`,
  OFFLINE_REDEEM: `OFFLINE_REDEEM_${process.env.PROJECT_ID}`,
};

export const SSE_EVENTS = {
  PUBLISHER: 'REDIS_EVENTS_PUBLISHER',
};

export const REDIS_CHANNELS = {
  SSE_LISTENER: 'sse:listener',
};

export const VULNERABILITY_FIELD = {
  HOW_MANY_LACTATING: 'if_yes_how_many_lactating',
  HOW_MANY_PREGNANT: 'if_yes_how_many_pregnant',
  TYPE_OF_SSA_1: 'type_of_ssa_1',
  TYPE_OF_SSA_2: 'type_of_ssa_2',
  TYPE_OF_SSA_3: 'type_of_ssa_3',
};

export const TYPE_OF_SSA = {
  SENIOR_CITIZEN_ABOVE_70: 'senior_citizen__70',
  SENIOR_CITIZEN_DALIT_ABOVE_60: 'senior_citizen__60__dalit',
  CHILD_NUTRITION: 'child_nutrition',
  SINGLE_WOMEN: 'single_woman',
  WIDOW: 'widow',
  RED_CARD: 'red_class',
  BLUE_CARD: 'blue_card',
  INDIGENOUS_COMMUNITY: 'indigenous_community',
};

export const AGE_GROUPS = {
  BELOW_20: '<20',
  AGE_19_TO_29: '20-29',
  AGE_30_TO_45: '30-45',
  AGE_46_TO_59: '46-59',
  ABOVE_60: '>60',
};

export const FIELD_MAP = {
  NO_OF_LACTATING_WOMEN: 'no_of_lactating_women',
  NO_OF_PERSONS_WITH_DISABILITY: 'no_of_persons_with_disability',
  NO_OF_PREGNANT_WOMEN: 'no_of_pregnant_women',
};
