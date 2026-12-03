/**
 * The providers registered in UserModule for the identity anchor resolve through Nest's container,
 * and with no ANCHOR_KMS_KEY_ID the service starts and fails closed (503), as UserModule relies on.
 * (UserModule itself is not compiled here: it needs NATS, Keycloak and Supabase.)
 */
import { HttpException, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  IDENTITY_ANCHOR_KEY_PROVIDER,
  IdentityAnchorKeyProvider,
  UnconfiguredIdentityAnchorKeyProvider,
  createIdentityAnchorKeyProvider
} from '@credebl/identity-anchor';
import { IdentityAnchorErrorCode, IdentityAnchoringService } from '../identity-anchoring.service';
import { UserRepository } from '../../../repositories/user.repository';

describe('identity anchor wiring', () => {
  it('resolves IdentityAnchoringService and, with no key configured, refuses confirmation as unavailable', async () => {
    const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const userRepository = { findUsersByIdentityAnchors: jest.fn(), setIdentityAnchor: jest.fn() };

    const moduleRef = await Test.createTestingModule({
      providers: [
        { provide: Logger, useValue: logger },
        { provide: UserRepository, useValue: userRepository },
        {
          provide: IDENTITY_ANCHOR_KEY_PROVIDER,
          useFactory: (l: Logger): IdentityAnchorKeyProvider => createIdentityAnchorKeyProvider({}, l),
          inject: [Logger]
        },
        IdentityAnchoringService
      ]
    }).compile();

    expect(moduleRef.get(IDENTITY_ANCHOR_KEY_PROVIDER)).toBeInstanceOf(UnconfiguredIdentityAnchorKeyProvider);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('ANCHOR_KMS_KEY_ID is not set'));

    const error = await moduleRef
      .get(IdentityAnchoringService)
      .anchorVerifiedIdentity('user-1', { cid: '11512345678', name: 'Karma Wangmo' })
      .catch((e) => e);

    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(503);
    expect(((error as HttpException).getResponse() as { code: string }).code).toBe(
      IdentityAnchorErrorCode.KEY_UNAVAILABLE
    );
    expect(userRepository.setIdentityAnchor).not.toHaveBeenCalled();
  });
});
