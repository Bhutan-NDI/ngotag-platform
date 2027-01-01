/**
 * NATS commands for the designation endpoints, shared with the API gateway: the Platform Admins' (FLOW-ORG-02 A1, A1a,
 * A3, E12) and the authority's side.
 */
export const DESIGNATION_COMMANDS = {
  propose: 'designation-propose',
  approve: 'designation-approve',
  refuse: 'designation-refuse',
  requestInformation: 'designation-information-request',
  respondToInformationRequest: 'designation-information-response',
  withdraw: 'designation-withdraw',
  resendHandover: 'designation-handover-resend',
  activate: 'designation-activate',
  list: 'designation-list',
  read: 'designation-read',
  listForOrganisation: 'designation-list-for-organisation',
  readForOrganisation: 'designation-read-for-organisation',
  accept: 'designation-accept',
  decline: 'designation-decline',
  removeNdiAccess: 'designation-ndi-access-remove',
  restoreNdiAccess: 'designation-ndi-access-restore',
  offerDraft: 'designation-proof-request-draft-offer',
  adoptionConsole: 'designation-adoption-console',
  adoptionDraft: 'designation-adoption-draft',
  withdrawAdoption: 'designation-adoption-withdraw'
};
