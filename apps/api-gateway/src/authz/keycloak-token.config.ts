import { CommonConstants } from '@credebl/common/common.constant';
import { SecretOrKeyProvider } from 'passport-jwt';
import { UnauthorizedException } from '@nestjs/common';
import { decode } from 'jsonwebtoken';
import { passportJwtSecret } from 'jwks-rsa';

/** The platform realm's issuer, exactly as Keycloak writes it into `iss`. */
export const getKeycloakIssuer = (): string => {
  const domain = process.env.KEYCLOAK_DOMAIN?.trim().replace(/\/+$/, '');
  const realm = process.env.KEYCLOAK_REALM?.trim();
  if (!domain || !realm) {
    throw new Error('KEYCLOAK_DOMAIN and KEYCLOAK_REALM must be set');
  }
  return `${domain}/realms/${realm}`;
};

/** Reads signing keys from the given issuer. Create it once per strategy, so the keys are cached between requests. */
export const createKeycloakKeyProvider = (issuer: string): SecretOrKeyProvider => {
  // No rate limit: it is shared by all callers, so unknown key ids could use it up and hold back valid tokens.
  const keyProvider = passportJwtSecret({
    cache: true,
    rateLimit: false,
    jwksUri: `${issuer}${CommonConstants.URL_KEYCLOAK_JWKS}`
  });

  return (request, token, done): void => {
    const payload = decode(token);
    if (!payload || 'object' !== typeof payload || payload.iss !== issuer) {
      done(new UnauthorizedException());
      return;
    }
    keyProvider(request, token, done);
  };
};
