/** NATS commands for Kind O and Kind A invitations (FLOW-ONB-02 §7.2). Shared with the API gateway. */
export const ORGANISATION_INVITATION_COMMANDS = {
  create: 'organisation-invitation-create',
  approve: 'organisation-invitation-approve',
  reject: 'organisation-invitation-reject',
  requestInformation: 'organisation-invitation-information-request',
  respondToInformationRequest: 'organisation-invitation-information-response',
  listForInvitee: 'organisation-invitation-list-for-invitee',
  readForInvitee: 'organisation-invitation-read-for-invitee',
  respond: 'organisation-invitation-respond',
  listForPlatform: 'organisation-invitation-list-for-platform',
  rootStatus: 'organisation-invitation-root-status',
  resend: 'organisation-invitation-resend',
  revoke: 'organisation-invitation-revoke'
} as const;
