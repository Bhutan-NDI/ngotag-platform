/**
 * Regression tests for the account-takeover fix in ClientRegistrationService's Keycloak
 * user-lookup callers (createUserByUsername/createUser/resetPasswordOfUser). See the #71 review:
 * these methods used to trust getUserResponse[0].id unconditionally -- combined with the
 * URL-encoding bug in KeycloakUrlService.getUserByUsernameURL (fixed separately), that let an
 * attacker's lookup resolve to an arbitrary existing Keycloak user, whose password the code then
 * reset to an attacker-supplied value. findMatchingKeycloakUser now requires the returned record's
 * own username to actually equal the one that was looked up before any password is reset or any
 * keycloakUserId is handed back -- these tests model a lookup response where index 0 is NOT the
 * intended user, which the pre-fix code would have silently acted on.
 *
 * Constructed directly (not via Nest's TestingModule/DI container): ClientRegistrationService's
 * real dependency chain pulls in CommonService, which pulls in @sendgrid/mail and initializes a
 * real SendGrid client at import time -- unrelated to what's under test here, and unnecessary
 * since both of this service's real dependencies (CommonService, KeycloakUrlService) are trivial
 * to fake directly.
 */
import { BadRequestException, NotFoundException } from '@nestjs/common';
import axios from 'axios';
import { createServer } from 'http';
import { AddressInfo } from 'net';
import { ClientRegistrationService } from './client-registration.service';

const REALM = 'test-realm';
const TOKEN = 'test-token';

function makeService(getUserResponse: unknown): {
  service: ClientRegistrationService;
  commonService: { httpGet: jest.Mock; httpPost: jest.Mock; httpPut: jest.Mock };
  keycloakUrlService: { createUserURL: jest.Mock; getUserByUsernameURL: jest.Mock; ResetPasswordURL: jest.Mock };
} {
  const commonService = {
    httpGet: jest.fn(async () => getUserResponse),
    httpPost: jest.fn(async () => ({})),
    httpPut: jest.fn(async () => ({}))
  };
  const keycloakUrlService = {
    createUserURL: jest.fn(async () => 'https://keycloak.example.com/create'),
    getUserByUsernameURL: jest.fn(
      async (realm: string, username: string) =>
        `https://keycloak.example.com/users?username=${username}&realm=${realm}`
    ),
    ResetPasswordURL: jest.fn(async (realm: string, userid: string) => `https://keycloak.example.com/${userid}/reset`)
  };
  const service = new ClientRegistrationService(commonService as never, keycloakUrlService as never);
  return { service, commonService, keycloakUrlService };
}

describe('ClientRegistrationService — Keycloak lookup response is not trusted at index 0 blindly', () => {
  describe('createUserByUsername', () => {
    // Sane default so tests unrelated to the placeholder-email logic don't need to set this
    // themselves. Tests that care about a specific value (or its absence) still manage it directly.
    let oldEmailDomain: string | undefined;
    beforeEach(() => {
      oldEmailDomain = process.env.CLOUD_WALLET_EMAIL_DOMAIN;
      process.env.CLOUD_WALLET_EMAIL_DOMAIN = 'example.com';
    });
    afterEach(() => {
      process.env.CLOUD_WALLET_EMAIL_DOMAIN = oldEmailDomain;
    });

    it('resets the password of the user whose own username matches, not whichever record came back first', async () => {
      // Models the exploit scenario directly: the lookup response's first entry is an unrelated
      // account. Pre-fix, getUserResponse[0].id would have been used for both the password reset
      // and the returned keycloakUserId -- silently acting on "someone-else" instead of "alice".
      const { service, keycloakUrlService } = makeService([
        { id: 'victim-id', username: 'someone-else' },
        { id: 'correct-id', username: 'alice' }
      ]);

      const result = await service.createUserByUsername(
        { username: 'alice', password: 'attacker-chosen-password' } as never,
        REALM,
        TOKEN
      );

      expect(result.keycloakUserId).toBe('correct-id');
      expect(keycloakUrlService.ResetPasswordURL).toHaveBeenCalledWith(REALM, 'correct-id');
      expect(keycloakUrlService.ResetPasswordURL).not.toHaveBeenCalledWith(REALM, 'victim-id');
    });

    it('throws instead of silently resetting an unrelated account when no returned user matches', async () => {
      const { service, keycloakUrlService } = makeService([{ id: 'unrelated-id', username: 'someone-else' }]);

      await expect(
        service.createUserByUsername({ username: 'alice', password: 'x' } as never, REALM, TOKEN)
      ).rejects.toThrow(NotFoundException);
      expect(keycloakUrlService.ResetPasswordURL).not.toHaveBeenCalled();
    });

    it('sets emailVerified: true and a per-user placeholder email, not one shared literal', async () => {
      const oldEmail = process.env.CLOUD_WALLET_EMAIL_DOMAIN;
      process.env.CLOUD_WALLET_EMAIL_DOMAIN = 'example.com';
      try {
        const { service, commonService } = makeService([{ id: 'correct-id', username: 'alice' }]);

        await service.createUserByUsername({ username: 'alice', password: 'x' } as never, REALM, TOKEN);

        const payload = commonService.httpPost.mock.calls[0][1] as Record<string, unknown>;
        expect(payload.emailVerified).toBe(true);
        expect(payload.email).toBe('alice@example.com');
      } finally {
        process.env.CLOUD_WALLET_EMAIL_DOMAIN = oldEmail;
      }
    });

    it('lowercases the placeholder email, matching the read-side checkUserExist lookup', async () => {
      const oldEmail = process.env.CLOUD_WALLET_EMAIL_DOMAIN;
      process.env.CLOUD_WALLET_EMAIL_DOMAIN = 'example.com';
      try {
        const { service, commonService } = makeService([{ id: 'correct-id', username: 'AliceHolder' }]);

        const result = await service.createUserByUsername(
          { username: 'AliceHolder', password: 'x' } as never,
          REALM,
          TOKEN
        );

        const payload = commonService.httpPost.mock.calls[0][1] as Record<string, unknown>;
        expect(payload.email).toBe('aliceholder@example.com');
        expect(result.email).toBe('aliceholder@example.com');
      } finally {
        process.env.CLOUD_WALLET_EMAIL_DOMAIN = oldEmail;
      }
    });

    it('fails fast instead of building "<username>@undefined" when CLOUD_WALLET_EMAIL_DOMAIN is unset', async () => {
      const oldEmail = process.env.CLOUD_WALLET_EMAIL_DOMAIN;
      delete process.env.CLOUD_WALLET_EMAIL_DOMAIN;
      try {
        const { service, commonService } = makeService([{ id: 'correct-id', username: 'alice' }]);

        await expect(
          service.createUserByUsername({ username: 'alice', password: 'x' } as never, REALM, TOKEN)
        ).rejects.toThrow('CLOUD_WALLET_EMAIL_DOMAIN is not configured');
        expect(commonService.httpPost).not.toHaveBeenCalled();
      } finally {
        process.env.CLOUD_WALLET_EMAIL_DOMAIN = oldEmail;
      }
    });

    it('returns the same email it set on the Keycloak user, for callers to persist locally', async () => {
      const oldEmail = process.env.CLOUD_WALLET_EMAIL_DOMAIN;
      process.env.CLOUD_WALLET_EMAIL_DOMAIN = 'example.com';
      try {
        const { service } = makeService([{ id: 'correct-id', username: 'alice' }]);

        const result = await service.createUserByUsername({ username: 'alice', password: 'x' } as never, REALM, TOKEN);

        expect(result.email).toBe('alice@example.com');
      } finally {
        process.env.CLOUD_WALLET_EMAIL_DOMAIN = oldEmail;
      }
    });

    it('rejects a username unsafe as an email local-part instead of building a malformed placeholder', async () => {
      const { service, commonService } = makeService([{ id: 'correct-id', username: 'al ice@x' }]);

      await expect(
        service.createUserByUsername({ username: 'al ice@x', password: 'x' } as never, REALM, TOKEN)
      ).rejects.toThrow(BadRequestException);
      expect(commonService.httpPost).not.toHaveBeenCalled();
    });

    // AddUserDetailsUsernameBasedDto (the only DTO that reaches this method in production) has no
    // email field, so this branch isn't reachable today -- kept for whenever a real caller does.
    it('uses the caller-supplied email over the placeholder when one is given', async () => {
      const { service, commonService } = makeService([{ id: 'correct-id', username: 'alice' }]);

      await service.createUserByUsername(
        { username: 'alice', password: 'x', email: 'real@example.com' } as never,
        REALM,
        TOKEN
      );

      const payload = commonService.httpPost.mock.calls[0][1] as Record<string, unknown>;
      expect(payload.email).toBe('real@example.com');
    });
  });

  describe('createUser', () => {
    it('resets the password of the user whose own username matches, not whichever record came back first', async () => {
      const { service, keycloakUrlService } = makeService([
        { id: 'victim-id', username: 'someone-else@example.com' },
        { id: 'correct-id', username: 'alice@example.com' }
      ]);

      const result = await service.createUser(
        { email: 'alice@example.com', password: 'attacker-chosen-password' } as never,
        REALM,
        TOKEN
      );

      expect(result.keycloakUserId).toBe('correct-id');
      expect(keycloakUrlService.ResetPasswordURL).toHaveBeenCalledWith(REALM, 'correct-id');
    });

    it('throws instead of silently resetting an unrelated account when no returned user matches', async () => {
      const { service } = makeService([{ id: 'unrelated-id', username: 'someone-else@example.com' }]);

      await expect(
        service.createUser({ email: 'alice@example.com', password: 'x' } as never, REALM, TOKEN)
      ).rejects.toThrow(NotFoundException);
    });

    it("matches a mixed-case email against Keycloak's own lowercased username -- #73 review: signup used to 404 here, after the Keycloak account already existed", async () => {
      // Keycloak lowercases usernames on create (KeycloakModelUtils.toLowerCaseSafe), but the
      // request body's raw email/username is passed through unchanged -- an exact `===` match
      // against a mixed-case expectedUsername never matched the lowercased record, so this threw
      // invalidKeycloakId for every mixed-case signup, after the Keycloak user had already been
      // created and before its password was ever set.
      const { service, keycloakUrlService } = makeService([{ id: 'correct-id', username: 'alice@example.com' }]);

      const result = await service.createUser(
        { email: 'Alice@Example.com', password: 'attacker-chosen-password' } as never,
        REALM,
        TOKEN
      );

      expect(result.keycloakUserId).toBe('correct-id');
      expect(keycloakUrlService.ResetPasswordURL).toHaveBeenCalledWith(REALM, 'correct-id');
    });
  });

  describe('resetPasswordOfUser', () => {
    it('resets the password of the user whose own username matches, not whichever record came back first', async () => {
      const { service, keycloakUrlService } = makeService([
        { id: 'victim-id', username: 'someone-else@example.com' },
        { id: 'correct-id', username: 'alice@example.com' }
      ]);

      await service.resetPasswordOfUser(
        { email: 'alice@example.com', password: 'new-password' } as never,
        REALM,
        TOKEN
      );

      expect(keycloakUrlService.ResetPasswordURL).toHaveBeenCalledWith(REALM, 'correct-id');
      expect(keycloakUrlService.ResetPasswordURL).not.toHaveBeenCalledWith(REALM, 'victim-id');
    });

    it('throws instead of silently resetting an unrelated account when no returned user matches', async () => {
      const { service } = makeService([{ id: 'unrelated-id', username: 'someone-else@example.com' }]);

      await expect(
        service.resetPasswordOfUser({ email: 'alice@example.com', password: 'x' } as never, REALM, TOKEN)
      ).rejects.toThrow(NotFoundException);
    });
  });
});

describe('ClientRegistrationService — the handover’s Keycloak calls pass their timeout on', () => {
  const URL = 'https://keycloak.example.com/role-mappings/clients/idp-1';
  const build = (): {
    service: ClientRegistrationService;
    commonService: { httpGet: jest.Mock; httpDelete: jest.Mock };
  } => {
    const commonService = { httpGet: jest.fn(async () => [{ id: 'r1', name: 'owner' }]), httpDelete: jest.fn() };
    const keycloakUrlService = { GetClientUserRoleURL: jest.fn(async () => URL) };
    return {
      service: new ClientRegistrationService(commonService as never, keycloakUrlService as never),
      commonService
    };
  };

  it('getUserClientRoles sends the timeout with the request, and none when not given', async () => {
    const { service, commonService } = build();

    await expect(service.getUserClientRoles('idp-1', TOKEN, 'kc-1', 5_000)).resolves.toEqual([
      { id: 'r1', name: 'owner' }
    ]);
    await service.getUserClientRoles('idp-1', TOKEN, 'kc-1');

    expect(commonService.httpGet.mock.calls[0][1]).toMatchObject({ timeout: 5_000 });
    expect(commonService.httpGet.mock.calls[1][1]).not.toHaveProperty('timeout');
  });

  it('removeUserClientRoles sends the roles and the timeout, and nothing for no roles', async () => {
    const { service, commonService } = build();

    await service.removeUserClientRoles('idp-1', TOKEN, 'kc-1', [{ id: 'r2', name: 'admin' }], 5_000);
    await service.removeUserClientRoles('idp-1', TOKEN, 'kc-1', [], 5_000);

    expect(commonService.httpDelete).toHaveBeenCalledTimes(1);
    expect(commonService.httpDelete.mock.calls[0]).toEqual([
      URL,
      expect.objectContaining({ data: [{ id: 'r2', name: 'admin' }], timeout: 5_000 })
    ]);
  });
});

describe('ClientRegistrationService — P8 reads who holds each client role', () => {
  const ROLE_URL = 'https://keycloak.example.com/clients/idp-1/roles';
  const users = (from: number, count: number): { id: string }[] =>
    Array.from({ length: count }, (_, i) => ({ id: `kc-${from + i}` }));
  const build = (
    pages: unknown[]
  ): { service: ClientRegistrationService; httpGet: jest.Mock; GetClientRoleURL: jest.Mock } => {
    const httpGet = jest.fn();
    pages.forEach((page) => httpGet.mockResolvedValueOnce(page));
    const GetClientRoleURL = jest.fn(async (_realm: string, idpId: string, role = '') =>
      role ? `${ROLE_URL}/${role}` : ROLE_URL
    );
    return {
      service: new ClientRegistrationService({ httpGet } as never, { GetClientRoleURL } as never),
      httpGet,
      GetClientRoleURL
    };
  };

  it('getClientRoleUsers reads page after page until a short one, with the timeout', async () => {
    const { service, httpGet } = build([users(0, 100), users(100, 100), users(200, 3)]);

    const found = await service.getClientRoleUsers('idp-1', TOKEN, 'admin', 5_000);

    expect(found).toHaveLength(203);
    expect(httpGet.mock.calls.map(([url]) => url)).toEqual([
      `${ROLE_URL}/admin/users?first=0&max=100&briefRepresentation=true`,
      `${ROLE_URL}/admin/users?first=100&max=100&briefRepresentation=true`,
      `${ROLE_URL}/admin/users?first=200&max=100&briefRepresentation=true`
    ]);
    expect(httpGet.mock.calls.every(([, config]) => 5_000 === config.timeout)).toBe(true);
  });

  it('getClientRoleUsers encodes the role name, and answers a role nobody holds with none', async () => {
    const { service, GetClientRoleURL } = build([[]]);

    await expect(service.getClientRoleUsers('idp-1', TOKEN, 'Ecosystem Lead')).resolves.toEqual([]);
    expect(GetClientRoleURL.mock.calls[0][2]).toBe('Ecosystem%20Lead');
  });

  it('getClientRoleUsers refuses a role held by more than 10,000 users rather than answer with part of them', async () => {
    const { service, httpGet } = build([]);
    httpGet.mockImplementation(async (url: string) => users(Number(/first=(\d+)/.exec(url)?.[1]), 100));

    await expect(service.getClientRoleUsers('idp-1', TOKEN, 'admin')).rejects.toThrow(/More than 10000 users/);
    expect(httpGet).toHaveBeenCalledTimes(100);
  });

  it('getClientRoleUsers lets a failed call through', async () => {
    const { service, httpGet } = build([]);
    httpGet.mockRejectedValue(new Error('Request failed with status code 404'));

    await expect(service.getClientRoleUsers('idp-1', TOKEN, 'ghost')).rejects.toThrow(/404/);
  });

  it('getClientRoleUsers refuses a page that is not a list rather than read it as nobody', async () => {
    const maintenance = '<html><body>Down for maintenance</body></html>';
    const first = build([maintenance]);
    const later = build([users(0, 100), { error: 'unknown' }]);

    await expect(first.service.getClientRoleUsers('idp-1', TOKEN, 'admin')).rejects.toThrow(
      /did not answer with a list/
    );
    await expect(later.service.getClientRoleUsers('idp-1', TOKEN, 'admin')).rejects.toThrow(
      /did not answer with a list/
    );
  });

  it('getManagementToken sends the timeout with the token request, and none when not given', async () => {
    // Keycloak's own field name.
    const httpPost: jest.Mock = jest.fn(async () => ({ ['access_token']: 'management-token' }));
    const service = new ClientRegistrationService(
      { httpPost, decryptPassword: jest.fn(async (value: string) => `plain-${value}`) } as never,
      { GetSATURL: jest.fn(async () => 'https://keycloak.example.com/token') } as never
    );

    await expect(service.getManagementToken('id', 'secret', 5_000)).resolves.toBe('management-token');
    await service.getManagementToken('id', 'secret');

    expect(httpPost.mock.calls[0][2]).toMatchObject({ timeout: 5_000 });
    expect(httpPost.mock.calls[1][2]).not.toHaveProperty('timeout');
  });

  it('getAllClientRoles sends the timeout when given, and none when not', async () => {
    const { service, httpGet } = build([[{ id: 'r1', name: 'owner' }], []]);

    await service.getAllClientRoles('idp-1', TOKEN, 5_000);
    await service.getAllClientRoles('idp-1', TOKEN);

    expect(httpGet.mock.calls[0]).toEqual([ROLE_URL, expect.objectContaining({ timeout: 5_000 })]);
    expect(httpGet.mock.calls[1][1]).not.toHaveProperty('timeout');
  });
});

describe('ClientRegistrationService — deleteClient', () => {
  it('succeeds once the client is deleted, although a real HTTP response cannot be turned into JSON', async () => {
    const server = createServer((_request, response) => response.writeHead(204).end());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/clients/idp-1`;
    const service = new ClientRegistrationService(
      { httpDelete: (target: string, config: object) => axios.delete(target, config) } as never,
      { GetClientIdpURL: async () => url } as never
    );

    try {
      const response = await service.deleteClient('idp-1', TOKEN);
      expect(response.status).toBe(204);
      expect(() => JSON.stringify(response)).toThrow(/circular/);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
