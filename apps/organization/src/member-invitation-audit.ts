import { AuditDetail, AuditEntry } from '@credebl/audit-chain';

export type MemberInvitationAction = 'SENT' | 'ACCEPTED' | 'REJECTED' | 'REVOKED' | 'ACCEPT_FAILED';

/** Organisation member invitations go on the inviting organisation's own audit chain. */
export function memberInvitationAuditEntry(
  action: MemberInvitationAction,
  invitation: { id: string; orgId: string },
  actorId: string,
  detail?: AuditDetail
): AuditEntry {
  return {
    principalType: 'ORGANISATION',
    principalId: invitation.orgId,
    actorType: 'USER',
    actorId,
    action: `ORG_MEMBER_INVITATION_${action}`,
    subjectType: 'org_invitation',
    subjectId: invitation.id,
    detail: detail ?? null
  };
}
