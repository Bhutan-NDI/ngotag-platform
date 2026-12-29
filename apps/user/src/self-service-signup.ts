export const SELF_SERVICE_SIGNUP_ENV = 'SELF_SERVICE_SIGNUP_ENABLED';

// No default, so every deployment has to choose; production runs with it off until public sign-up opens.
export function isSelfServiceSignupEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[SELF_SERVICE_SIGNUP_ENV]?.trim().toLowerCase();
  if ('true' === value) {
    return true;
  }
  if ('false' === value) {
    return false;
  }
  throw new Error(`${SELF_SERVICE_SIGNUP_ENV} must be set to true or false`);
}
