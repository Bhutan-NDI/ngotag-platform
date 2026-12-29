import { INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { NotificationController } from './notification.controller';
import { NotificationService } from './notification.service';

const OWN_ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const REGISTER = '/notification/register/webhook-endpoint';
const notification = { fcmToken: 'token', messageType: 'default', clientCode: OWN_ORG };

describe('NotificationController access', () => {
  let app: INestApplication;
  let role: string;
  const service = {
    registerOrgWebhookEndpoint: jest.fn(),
    sendNotification: jest.fn()
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [NotificationController],
      providers: [{ provide: NotificationService, useValue: service }]
    })
      .overrideGuard(AuthGuard('jwt'))
      .useValue({
        canActivate: (context) => {
          const req = context.switchToHttp().getRequest();
          if (!req.headers.authorization) {
            throw new UnauthorizedException();
          }
          req.user = { userOrgRoles: [{ orgId: OWN_ORG, orgRole: { name: role } }] };
          return true;
        }
      })
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
  });

  beforeEach(() => {
    role = 'owner';
    delete process.env.NOTIFICATION_SENDER_KEY;
    service.registerOrgWebhookEndpoint.mockReset().mockResolvedValue({ id: 'row' });
    service.sendNotification.mockReset().mockResolvedValue({ internal: 'webhook response' });
  });

  afterAll(async () => {
    delete process.env.NOTIFICATION_SENDER_KEY;
    await app.close();
  });

  const register = (orgId: string, query = ''): request.Test =>
    request(app.getHttpServer())
      .post(`${REGISTER}${query}`)
      .set('Authorization', 'Bearer token')
      .send({ orgId, notificationWebhook: 'https://example.com/hook' });

  const send = (): request.Test => request(app.getHttpServer()).post('/notification').send(notification);

  it('refuses a registration without login', async () => {
    await request(app.getHttpServer())
      .post(REGISTER)
      .send({ orgId: OWN_ORG, notificationWebhook: 'https://example.com/hook' })
      .expect(401);
    expect(service.registerOrgWebhookEndpoint).not.toHaveBeenCalled();
  });

  it.each([
    ['owner', 201],
    ['admin', 201],
    ['issuer', 403],
    ['member', 403]
  ])('answers a registration by the organisation %s with %i', async (orgRole, status) => {
    role = orgRole;
    await register(OWN_ORG).expect(status);
    expect(service.registerOrgWebhookEndpoint).toHaveBeenCalledTimes(201 === status ? 1 : 0);
  });

  it.each(['', `?orgId=${OWN_ORG}`])('refuses a registration for another organisation (query "%s")', async (query) => {
    await register(OTHER_ORG, query).expect(403);
    expect(service.registerOrgWebhookEndpoint).not.toHaveBeenCalled();
  });

  it('accepts a notification without a key when none is configured and does not return the webhook response', async () => {
    const response = await send().expect(201);

    expect(service.sendNotification).toHaveBeenCalledWith(notification);
    expect(response.text).not.toContain('webhook response');
  });

  it('requires the configured key for a notification', async () => {
    process.env.NOTIFICATION_SENDER_KEY = 'expected-key';

    await send().expect(401);
    await send().set('x-notification-key', 'wrong-key').expect(401);
    expect(service.sendNotification).not.toHaveBeenCalled();

    await send().set('x-notification-key', 'expected-key').expect(201);
  });
});
