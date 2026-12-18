/** NATS commands for the Platform Admins' designation endpoints (FLOW-ORG-02 A1, A1a, A3, E12). Shared with the API gateway. */
export const DESIGNATION_COMMANDS = {
  propose: 'designation-propose',
  approve: 'designation-approve',
  refuse: 'designation-refuse',
  requestInformation: 'designation-information-request',
  respondToInformationRequest: 'designation-information-response',
  withdraw: 'designation-withdraw',
  resendHandover: 'designation-handover-resend',
  list: 'designation-list',
  read: 'designation-read'
} as const;
