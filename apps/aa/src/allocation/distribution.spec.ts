import { StellarChainService } from '../chain/chain-services/stellar-chain.service';
import { EVMCentralizedProcessor } from '../processors/evm-centralized.processor';

const logger = { log: jest.fn(), warn: jest.fn(), debug: jest.fn() };

const member = (id: string) => ({
  Beneficiary: {
    uuid: id,
    walletAddress: `wallet-${id}`,
    pii: { phone: `phone-${id}`, name: id },
  },
});

const group = (uuid: string, ids: string[]) => ({
  uuid,
  _count: { groupedBeneficiaries: ids.length },
  groupedBeneficiaries: ids.map(member),
});

describe.each([
  ['EVM', EVMCentralizedProcessor],
  ['Stellar', StellarChainService],
])('%s token distribution', (_chain, Service) => {
  const distribute = (groups: any[], tokens: any[]) =>
    Object.fromEntries(
      (Service.prototype as any).computeBeneficiaryTokenDistribution
        .call({ logger }, groups, tokens)
        .map((b: any) => [b.id, b.amount])
    );

  const token = (allocations?: unknown, groupId = 'g') => ({
    groupId,
    numberOfTokens: 100,
    allocations,
  });

  it('uses the saved amounts', () => {
    expect(
      distribute([group('g', ['a', 'b'])], [token({ a: 70, b: 30 })])
    ).toEqual({ a: '70', b: '30' });
  });

  it('splits equally when nothing is saved', () => {
    expect(distribute([group('g', ['a', 'b'])], [token(null)])).toEqual({
      a: '50',
      b: '50',
    });
  });

  it('leaves out members with no saved amount', () => {
    expect(distribute([group('g', ['a', 'b'])], [token({ a: 100 })])).toEqual({
      a: '100',
    });
  });

  it('keeps zero entries when nothing is saved', () => {
    expect(distribute([group('g', ['a', 'b'])], [])).toEqual({
      a: '0',
      b: '0',
    });
  });

  it('counts a saved amount once for a repeated member', () => {
    expect(
      distribute([group('g', ['a', 'a', 'b'])], [token({ a: 70, b: 30 })])
    ).toEqual({ a: '70', b: '30' });
  });

  it('merges saved and equal shares across groups', () => {
    expect(
      distribute(
        [group('g', ['a', 'b']), group('h', ['a', 'b'])],
        [token({ a: 100 }), token(null, 'h')]
      )
    ).toEqual({ a: '150', b: '50' });
  });
});
