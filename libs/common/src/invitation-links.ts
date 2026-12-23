/**
 * The invitee's address for an invitation link, so Studio can fill it in at sign-in. It goes after the `#`: browsers keep
 * the fragment to themselves, so the address never reaches a server, an access log or another site's Referer header.
 */
export const inviteeEmailFragment = (email: string): string => `#email=${encodeURIComponent(email.trim())}`;
