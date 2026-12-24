import { Test, TestingModule } from '@nestjs/testing';
import { AppService } from './app.service';
import { SettingsService } from '@rumsan/settings';
import { PrismaService } from '@rumsan/prisma';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { EVENTS } from '../constants';

jest.mock('./settings.config', () => ({
  setSettings: jest.fn(),
  getSettings: jest.fn().mockReturnValue({ UUID: 'test-uuid' }),
}));

describe('AppService', () => {
  let service: AppService;
  let settingsService: SettingsService;

  const mockSettingsService = {
    create: jest.fn(),
    listAll: jest.fn(),
    getPublic: jest.fn(),
    listPublic: jest.fn(),
    bulkCreate: jest.fn(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AppService,
        {
          provide: SettingsService,
          useValue: mockSettingsService,
        },
        {
          provide: PrismaService,
          useValue: {},
        },
        {
          provide: EventEmitter2,
          useValue: { emit: jest.fn() },
        },
      ],
    }).compile();

    service = module.get<AppService>(AppService);
    settingsService = module.get<SettingsService>(SettingsService);

    // Reset all mocks before each test
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('getData', () => {
    it('should return "Hello API" message', () => {
      expect(service.getData()).toEqual({ message: 'Hello API' });
    });
  });

  describe('addSettings', () => {
    const mockSettingsDto = { name: 'test', value: 'value' };

    it('should call settingsService.create with correct parameters', async () => {
      mockSettingsService.create.mockResolvedValue({ success: true });
      
      const result = await service.addSettings(mockSettingsDto);
      
      expect(settingsService.create).toHaveBeenCalledWith(mockSettingsDto);
      expect(result).toEqual({ success: true });
    });
  });

  describe('listSettings', () => {
    it('should return lowercase settings list', async () => {
      const mockSettings = [{ name: 'TEST', value: 'VALUE' }];
      mockSettingsService.listAll.mockResolvedValue(mockSettings);
      
      const result = await service.listSettings();
      
      expect(settingsService.listAll).toHaveBeenCalled();
      expect(result).toEqual([{ name: 'TEST', value: 'VALUE' }]);
    });

    it('should exclude private settings from the list', async () => {
      const mockSettings = [
        { name: 'PUBLIC_SETTING', value: { a: 1 }, isPrivate: false },
        { name: 'SECRET_SETTING', value: { b: 2 }, isPrivate: true },
      ];
      mockSettingsService.listAll.mockResolvedValue(mockSettings);

      const result = await service.listSettings();

      expect(result).toEqual([{ name: 'PUBLIC_SETTING', value: { a: 1 }, isprivate: false }]);
    });
  });

  describe('getSettings', () => {
    const mockGetSettingsDto = { name: 'test' };

    it('should return lowercase settings', async () => {
      mockSettingsService.getPublic.mockResolvedValue({ NAME: 'TEST', VALUE: 'VALUE' });
      
      const result = await service.getSettings(mockGetSettingsDto);
      
      expect(settingsService.getPublic).toHaveBeenCalledWith('test');
      expect(result).toEqual({ name: 'TEST', value: 'VALUE' });
    });
  });

  describe('resetAll', () => {
    it('should return "ok"', async () => {
      const result = await service.resetAll();
      expect(result).toBe('ok');
    });
  });

  describe('setupProjectSettings', () => {
    const mockSetupDto = {
      CONTRACTS: { address: '0x123' },
      BLOCKCHAIN: { network: 'testnet' },
      SUBGRAPH_URL: 'http://test.com',
      RAHAT_ADMIN_PRIVATE_KEY: '0xkey',
      DEPLOYER_PRIVATE_KEY: '0xkey2',
      ADMIN: { address: '0x456' },
    };

    it('should create settings for all provided configurations', async () => {
      mockSettingsService.bulkCreate.mockResolvedValue({ success: true });
      
      const result = await service.setupProjectSettings(mockSetupDto);
      
      expect(settingsService.bulkCreate).toHaveBeenCalledWith(expect.arrayContaining([
        expect.objectContaining({ name: 'CONTRACTS' }),
        expect.objectContaining({ name: 'BLOCKCHAIN' }),
        expect.objectContaining({ name: 'SUBGRAPH_URL' }),
        expect.objectContaining({ name: 'RAHAT_ADMIN_PRIVATE_KEY' }),
        expect.objectContaining({ name: 'DEPLOYER_PRIVATE_KEY' }),
        expect.objectContaining({ name: 'ADMIN' }),
      ]));
      expect(result).toEqual({ message: 'Project Setup Successfully' });
    });

    it('should only create settings for provided configurations', async () => {
      const partialSetupDto = {
        CONTRACTS: { address: '0x123' },
        BLOCKCHAIN: { network: 'testnet' },
      };

      mockSettingsService.bulkCreate.mockResolvedValue({ success: true });
      
      await service.setupProjectSettings(partialSetupDto);
      
      expect(settingsService.bulkCreate).toHaveBeenCalledWith(expect.arrayContaining([
        expect.objectContaining({ name: 'CONTRACTS' }),
        expect.objectContaining({ name: 'BLOCKCHAIN' }),
      ]));
      expect(settingsService.bulkCreate).toHaveBeenCalledWith(
        expect.not.arrayContaining([
          expect.objectContaining({ name: 'SUBGRAPH_URL' }),
          expect.objectContaining({ name: 'RAHAT_ADMIN_PRIVATE_KEY' }),
          expect.objectContaining({ name: 'DEPLOYER_PRIVATE_KEY' }),
          expect.objectContaining({ name: 'ADMIN' }),
        ])
      );
    });
  });

  describe('refreshSettings', () => {
    it('should refresh settings and update config', async () => {
      const mockSettings = [{ name: 'test', value: 'value' }];
      mockSettingsService.listPublic.mockResolvedValue(mockSettings);
      
      await service.refreshSettings();
      
      expect(settingsService.listPublic).toHaveBeenCalled();
      expect(require('./settings.config').setSettings).toHaveBeenCalledWith(mockSettings);
    });
  });

  describe('generateMessagePattern', () => {
    it('should generate correct message pattern', () => {
      const pattern = AppService.generateMessagePattern('test.pattern');
      expect(pattern).toEqual({
        cmd: 'test.pattern',
        uuid: 'test-uuid',
      });
    });
  });

  describe('approval settings change', () => {
    const settingsService = {
      create: jest.fn().mockResolvedValue({}),
      listPublic: jest.fn().mockResolvedValue({}),
    };
    const prisma = {
      setting: {
        findUnique: jest.fn().mockResolvedValue({
          isReadOnly: false,
          isPrivate: false,
        }),
        upsert: jest.fn(async ({ where }) => ({ name: where.name })),
      },
    };
    const events = { emit: jest.fn() };
    const build = () =>
      new AppService(
        settingsService as unknown as SettingsService,
        prisma as unknown as PrismaService,
        events as unknown as EventEmitter2
      );

    beforeEach(() => events.emit.mockClear());

    it('announces a change to APPROVAL_FLOW_SETTINGS written by name', async () => {
      await build().updateSettingsByName({
        settings: [{ name: 'approval_flow_settings', value: { layers: [] } }],
      } as any);

      expect(events.emit).toHaveBeenCalledWith(
        EVENTS.APPROVAL.SETTINGS_CHANGED
      );
    });

    it('announces a change written in bulk', async () => {
      await build().updateSettingsBulk({
        projectId: 'p1',
        settings: [
          { name: 'APPROVAL_FLOW_SETTINGS', value: {}, dataType: 'OBJECT' },
        ],
      } as any);

      expect(events.emit).toHaveBeenCalledWith(
        EVENTS.APPROVAL.SETTINGS_CHANGED
      );
    });

    it('announces a newly created approval setting', async () => {
      await build().addSettings({ name: 'APPROVAL_FLOW_SETTINGS', value: {} });

      expect(events.emit).toHaveBeenCalledWith(
        EVENTS.APPROVAL.SETTINGS_CHANGED
      );
    });

    it('stays quiet for other settings', async () => {
      await build().updateSettingsByName({
        settings: [{ name: 'PROJECTINFO', value: {} }],
      } as any);
      await build().addSettings({ name: 'CHAIN_SETTINGS', value: {} });

      expect(events.emit).not.toHaveBeenCalled();
    });

    it('stays quiet when the approval setting was skipped', async () => {
      prisma.setting.findUnique.mockResolvedValueOnce({
        isReadOnly: true,
        isPrivate: false,
      });

      await build().updateSettingsByName({
        settings: [{ name: 'APPROVAL_FLOW_SETTINGS', value: {} }],
      } as any);

      expect(events.emit).not.toHaveBeenCalled();
    });
  });
});
