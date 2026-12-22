/** NATS commands for the authority's side of a designation, shared with the API gateway. */
export const DESIGNATION_COMMANDS = {
  listForOrganisation: 'designation-list-for-organisation',
  readForOrganisation: 'designation-read-for-organisation',
  accept: 'designation-accept',
  decline: 'designation-decline'
} as const;
