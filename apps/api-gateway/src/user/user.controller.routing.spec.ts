/**
 * Which handler answers GET /users/organisation-invitations (Tashi's review of #157).
 *
 * UserController's `GET /users/:email` would answer any one-segment path under /users. The invitee's list was
 * declared in OrganisationInvitationsController, and app.module listed that module before UserModule, but
 * AuthzModule (listed earlier) imports UserModule, so UserModule's routes registered first and `/:email`
 * answered. The list is now declared in UserController above `/:email`, where declaration order holds.
 *
 * The controllers are registered here in the order that broke: UserController first.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AuthGuard } from '@nestjs/passport';
import * as request from 'supertest';
import { CommonService } from '@credebl/common';
import { UserController } from './user.controller';
import { UserService } from './user.service';
import { OrganisationInvitationsController } from '../organisation-invitations/organisation-invitations.controller';
import { OrganisationInvitationsService } from '../organisation-invitations/organisation-invitations.service';
import { OrgRolesGuard } from '../authz/guards/org-roles.guard';
import { UserAccessGuard } from '../authz/guards/user-access-guard';

describe('GET /users/organisation-invitations routing', () => {
  let app: INestApplication;
  const invitations = { listForInvitee: jest.fn().mockResolvedValue([{ id: 'invitation-1' }]) };
  const users = { checkUserExist: jest.fn().mockResolvedValue({ isRegistered: true }) };
  const signedIn = {
    canActivate: (context): boolean => {
      context.switchToHttp().getRequest().user = { id: 'user-1' };
      return true;
    }
  };

  beforeAll(async () => {
    process.env.DESIGNATIONS_ENABLED = 'true';
    const moduleRef = await Test.createTestingModule({
      controllers: [UserController, OrganisationInvitationsController],
      providers: [
        { provide: UserService, useValue: users },
        { provide: CommonService, useValue: {} },
        { provide: OrganisationInvitationsService, useValue: invitations }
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
    delete process.env.DESIGNATIONS_ENABLED;
    await app?.close();
  });

  beforeEach(() => jest.clearAllMocks());

  it('is the invitation list of the signed-in user, not the email check', async () => {
    const response = await request(app.getHttpServer()).get('/users/organisation-invitations').expect(200);

    expect(response.body).toEqual({
      statusCode: 200,
      message: 'Invitations fetched',
      data: [{ id: 'invitation-1' }]
    });
    expect(invitations.listForInvitee).toHaveBeenCalledWith('user-1');
    expect(users.checkUserExist).not.toHaveBeenCalled();
  });

  it('an email address still reaches the email check', async () => {
    await request(app.getHttpServer()).get('/users/someone@ndi.bt').expect(200);

    expect(users.checkUserExist).toHaveBeenCalledWith('someone@ndi.bt');
    expect(invitations.listForInvitee).not.toHaveBeenCalled();
  });
});
