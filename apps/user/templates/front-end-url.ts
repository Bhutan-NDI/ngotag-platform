export function isMobileVerifier(platformName?: string): boolean {
  const mobileVerifierName = process.env.MOBILE_VERIFIER_PLATFORM_NAME;
  return Boolean(mobileVerifierName) && mobileVerifierName.toLowerCase() === platformName?.toLowerCase();
}

// Mobile-verifier sign-ups get links to their own front end; everyone else goes to the main one.
export function frontEndBaseUrl(platformName?: string): string {
  return isMobileVerifier(platformName)
    ? process.env.MOBILE_VERIFIER_FRONT_END_URL || process.env.FRONT_END_URL
    : process.env.FRONT_END_URL;
}
