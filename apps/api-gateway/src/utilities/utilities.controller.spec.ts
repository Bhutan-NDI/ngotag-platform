import * as request from 'supertest';

import { ExtractJwt, Strategy } from 'passport-jwt';
import { HttpStatus, INestApplication, Injectable } from '@nestjs/common';
import { PassportModule, PassportStrategy } from '@nestjs/passport';

import { Test } from '@nestjs/testing';
import { UtilitiesController } from './utilities.controller';
import { UtilitiesService } from './utilities.service';
import { sign } from 'jsonwebtoken';

const TEST_KEY = 'utilities-controller-spec';

@Injectable()
class TestJwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor() {
    super({ jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(), secretOrKey: TEST_KEY });
  }

  validate(payload: object): object {
    return payload;
  }
}

describe('UtilitiesController access', () => {
  let app: INestApplication;
  const utilitiesService = { createShorteningUrl: jest.fn(), storeObject: jest.fn() };
  const token = sign({ sub: 'user' }, TEST_KEY);

  const routes = [
    {
      path: '/utilities',
      handler: utilitiesService.createShorteningUrl,
      body: { credentialId: 'c', schemaId: 's', credDefId: 'd', invitationUrl: 'u', attributes: [] },
      expectedArgs: (body: object): unknown[] => [body]
    },
    {
      path: '/utilities/store-object/false',
      handler: utilitiesService.storeObject,
      body: { data: 'value' },
      expectedArgs: (body: object): unknown[] => [false, body]
    }
  ];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [PassportModule],
      controllers: [UtilitiesController],
      providers: [TestJwtStrategy, { provide: UtilitiesService, useValue: utilitiesService }]
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();
  });

  beforeEach(() => {
    jest.resetAllMocks();
  });

  afterAll(async () => {
    await app.close();
  });

  it.each(routes)('POST $path returns 401 without a valid token', async ({ path, handler, body }) => {
    await request(app.getHttpServer()).post(path).send(body).expect(HttpStatus.UNAUTHORIZED);
    await request(app.getHttpServer())
      .post(path)
      .set('Authorization', `Bearer ${sign({ sub: 'user' }, 'another-key')}`)
      .send(body)
      .expect(HttpStatus.UNAUTHORIZED);

    expect(handler).not.toHaveBeenCalled();
  });

  it.each(routes)('POST $path works with a valid token', async ({ path, handler, body, expectedArgs }) => {
    handler.mockResolvedValue('https://example.com/short');

    const response = await request(app.getHttpServer())
      .post(path)
      .set('Authorization', `Bearer ${token}`)
      .send(body)
      .expect(HttpStatus.CREATED);

    expect(response.body.data).toBe('https://example.com/short');
    expect(handler).toHaveBeenCalledWith(...expectedArgs(body));
  });
});
