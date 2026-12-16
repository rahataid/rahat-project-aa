import { SettingDataType } from '@prisma/client';
import { PrismaService } from '@rumsan/prisma';

const prismaService = new PrismaService();

const SETTINGS_NAME = 'APPROVAL_FLOW_SETTINGS';

export const seedApprovalFlowSettings = async () => {
  await prismaService.setting.upsert({
    where: { name: SETTINGS_NAME },
    create: {
      name: SETTINGS_NAME,
      value: {
        enabledFor: { PAYOUT: false, DISBURSEMENT: false },
        layers: [],
      },
      dataType: SettingDataType.OBJECT,
      isPrivate: false,
      requiredFields: [],
      isReadOnly: false,
    },
    update: {},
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
