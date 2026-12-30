import * as dotenv from 'dotenv';

import { ExtractJwt, Strategy } from 'passport-jwt';
import { BadRequestException, Injectable, Logger, UnauthorizedException } from '@nestjs/common';

import { PassportStrategy } from '@nestjs/passport';
import { createKeycloakKeyProvider, getKeycloakIssuer } from './keycloak-token.config';
dotenv.config();
const logger = new Logger();

@Injectable()
export class MobileJwtStrategy extends PassportStrategy(Strategy, 'mobile-jwt') {
  private readonly logger = new Logger();

  constructor() {
    const issuer = getKeycloakIssuer();

    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      secretOrKeyProvider: createKeycloakKeyProvider(issuer),
      issuer,
      algorithms: ['RS256']
    });
  }

  validate(payload: any) {
    if ('adeyaClient' !== payload.azp) {
      throw new UnauthorizedException(
        'Authorization header contains an invalid token'
      );
    } else {
      return payload;
    }
    
  }
}
