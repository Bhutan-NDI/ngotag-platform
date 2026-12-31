import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { CreateCloudWalletDidDto } from '../../cloud-wallet/dtos/cloudWallet.dto';
import { AgentSpinupDto } from './agent-service.dto';
import { CreateNewDidDto } from './create-new-did.dto';

describe('DID method of a new DID', () => {
  const methodErrors = (dto: new () => object, method: string): string[] =>
    validateSync(plainToInstance(dto, { keyType: 'ed25519', method }))
      .filter(({ property }) => 'method' === property)
      .flatMap(({ constraints }) => Object.values(constraints ?? {}));

  it.each([
    ['CreateNewDidDto', CreateNewDidDto],
    ['AgentSpinupDto', AgentSpinupDto],
    ['CreateCloudWalletDidDto', CreateCloudWalletDidDto]
  ])('%s takes every method but web', (_name, dto) => {
    expect(methodErrors(dto, 'web')).toEqual(['did:web is not supported']);
    expect(methodErrors(dto, ' web ')).toEqual(['did:web is not supported']);
    for (const method of ['indy', 'key', 'polygon', 'ethr', 'peer']) {
      expect(methodErrors(dto, method)).toEqual([]);
    }
  });
});
