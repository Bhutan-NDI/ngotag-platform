// Mobile-verifier sign-ups get links to their own front end; everyone else goes to the main one.
export function frontEndBaseUrl(platformName?: string): string {
  const isMobileVerifier =
    process.env.MOBILE_VERIFIER_PLATFORM_NAME &&
    process.env.MOBILE_VERIFIER_PLATFORM_NAME.toLowerCase() === platformName?.toLowerCase();
  return isMobileVerifier
    ? process.env.MOBILE_VERIFIER_FRONT_END_URL || process.env.FRONT_END_URL
    : process.env.FRONT_END_URL;
}
