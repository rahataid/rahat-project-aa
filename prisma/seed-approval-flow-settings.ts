import { SettingDataType } from '@prisma/client';
import { PrismaService } from '@rumsan/prisma';

const prismaService = new PrismaService();

const SETTINGS_NAME = 'APPROVAL_FLOW_SETTINGS';

const APPROVAL_FLOW = {
  enabledFor: { PAYOUT: false, DISBURSEMENT: true },
  layers: [
    { label: 'Program review', role: 'Program Reviewer', notifyEmails: [] },
    { label: 'Finance review', role: 'Finance Reviewer', notifyEmails: [] },
  ],
};

export const seedApprovalFlowSettings = async () => {
  await prismaService.setting.upsert({
    where: { name: SETTINGS_NAME },
    create: {
      name: SETTINGS_NAME,
      value: APPROVAL_FLOW,
      dataType: SettingDataType.OBJECT,
      isPrivate: false,
      requiredFields: [],
      isReadOnly: false,
    },
    update: { value: APPROVAL_FLOW },
  });

  console.log(`${SETTINGS_NAME} seeded`);
};

seedApprovalFlowSettings()
  .then(async () => {
    await prismaService.$disconnect();
  })
  .catch(async (error) => {
    console.error(error);
    await prismaService.$disconnect();
  });
