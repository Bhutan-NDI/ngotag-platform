import { INestApplication } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { NATSClient } from '@credebl/common/NATSClient';
import { CommonService } from '@credebl/common';
import * as request from 'supertest';
import { DesignationsEnabledGuard } from '../../authz/guards/designations-enabled.guard';
import { OrgRolesGuard } from '../../authz/guards/org-roles.guard';
import { UserAccessGuard } from '../../authz/guards/user-access-guard';
import { OrganisationInvitationsController } from '../../organisation-invitations/organisation-invitations.controller';
import { OrganisationInvitationsService } from '../../organisation-invitations/organisation-invitations.service';
import { IdentityConfirmationController } from '../../user/identity-confirmation.controller';
import { UserController } from '../../user/user.controller';
import { UserService } from '../../user/user.service';
import { AdoptionsController } from '../adoptions.controller';
import { DesignationsController, PlatformDesignationsController } from '../designations.controller';
import { DesignationsService } from '../designations.service';

const ORG_ID = '7f1c2a1e-0000-4000-8000-000000000001';

const guardsOf = (target: unknown): unknown[] => Reflect.getMetadata(GUARDS_METADATA, target as object) ?? [];

describe('DESIGNATIONS_ENABLED', () => {
  let app: INestApplication;
  const services = {
    designations: { listForPlatform: jest.fn(), list: jest.fn(), adoptionConsole: jest.fn(), adoptionDraft: jest.fn() },
    invitations: { listForInvitee: jest.fn(), rootStatus: jest.fn() },
    users: { getProfile: jest.fn().mockResolvedValue({ id: 'user-1', isIdentityConfirmed: false }) },
    nats: { sendNatsMessage: jest.fn() }
  };
  const signedIn = {
    canActivate: (context): boolean => {
      context.switchToHttp().getRequest().user = { id: 'user-1' };
      return true;
    }
  };
  const routes = [
    '/platform/designations',
    `/orgs/${ORG_ID}/designations`,
    `/orgs/${ORG_ID}/foundational/console`,
    `/orgs/${ORG_ID}/foundational/drafts/PARTNERSHIP`,
    '/platform/organisation-invitations/root-status',
    '/users/organisation-invitations',
    '/users/identity-confirmation/status'
  ];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [
        UserController,
        PlatformDesignationsController,
        DesignationsController,
        AdoptionsController,
        OrganisationInvitationsController,
        IdentityConfirmationController
      ],
      providers: [
        { provide: UserService, useValue: services.users },
        { provide: CommonService, useValue: {} },
        { provide: DesignationsService, useValue: services.designations },
        { provide: OrganisationInvitationsService, useValue: services.invitations },
        { provide: NATSClient, useValue: services.nats },
        { provide: 'NATS_CLIENT', useValue: {} }
      ]
    })
      .overrideGuard(AuthGuard('jwt'))
      .useValue(signedIn)
      .overrideGuard(OrgRolesGuard)
      .useValue(signedIn)
      .overrideGuard(UserAccessGuard)
      .useValue(signedIn)
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  afterEach(() => {
    delete process.env.DESIGNATIONS_ENABLED;
    jest.clearAllMocks();
  });

  it.each([
    PlatformDesignationsController,
    DesignationsController,
    AdoptionsController,
    OrganisationInvitationsController,
    IdentityConfirmationController
  ])('%p is switched off as a whole, before anyone is authenticated', (controller) => {
    expect(guardsOf(controller)[0]).toBe(DesignationsEnabledGuard);
  });

  it.each([undefined, 'false', ''])('answers 404 and calls no service when it is %p', async (value) => {
    if (value !== undefined) {
      process.env.DESIGNATIONS_ENABLED = value;
    }

    for (const route of routes) {
      await request(app.getHttpServer()).get(route).expect(404);
    }
    const called = [services.designations, services.invitations, services.nats].flatMap((service) =>
      Object.values(service).filter((method) => method.mock.calls.length)
    );
    expect(called).toEqual([]);
  });

  it('answers every route when it is true', async () => {
    process.env.DESIGNATIONS_ENABLED = 'true';

    for (const route of routes) {
      await request(app.getHttpServer()).get(route).expect(200);
    }
  });

  it('leaves isIdentityConfirmed out of the profile while off, so Studio offers no confirmation', async () => {
    const off = await request(app.getHttpServer()).get('/users/profile').expect(200);
    process.env.DESIGNATIONS_ENABLED = 'true';
    const on = await request(app.getHttpServer()).get('/users/profile').expect(200);

    expect(off.body.data).toEqual({ id: 'user-1' });
    expect(on.body.data).toEqual({ id: 'user-1', isIdentityConfirmed: false });
  });
});
