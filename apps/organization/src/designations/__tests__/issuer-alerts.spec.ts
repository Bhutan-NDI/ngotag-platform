/* eslint-disable camelcase */
import { Logger } from '@nestjs/common';
import { EmailIssuerAlerts } from '../issuer-alerts';

const issuer = {
  designationId: '11111111-1111-4111-8111-111111111111',
  orgId: '22222222-2222-4222-8222-222222222222',
  publishingDid: 'did:ethr:0x1111111111111111111111111111111111111111',
  entityType: 'company',
  credentialTypes: ['FOUNDATIONAL']
};

describe('the alert for a changed issuing identity', () => {
  const emails: Record<string, string> = { proposer: 'p@ndi.bt', approver: 'a@ndi.bt', owner: 'o@agency.bt' };
  const findUsers = jest.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
    [...new Set(where.id.in)].map((id) => ({ email: emails[id] }))
  );
  const emailFrom = jest.fn();
  const prisma = {
    platform_config: { findFirst: emailFrom },
    foundational_designations: {
      findUnique: async (): Promise<object> => ({ createdBy: 'proposer', approvedBy: 'approver' })
    },
    organisation: { findUnique: async (): Promise<object> => ({ name: 'Royal <Registry>' }) },
    user_org_roles: { findMany: async (): Promise<object[]> => [{ userId: 'owner' }] },
    user: { findMany: findUsers }
  };
  const sendEmail = jest.fn().mockResolvedValue(true);
  const alerts = new EmailIssuerAlerts(prisma as never, { sendEmail } as never);

  beforeEach(() => {
    sendEmail.mockClear();
    emailFrom.mockResolvedValue({ emailFrom: 'no-reply@ndi.bt' });
  });

  it('goes to NDI and to the owners, saying what stopped and which DID puts it back', async () => {
    await alerts.issuingIdentityChanged(issuer);

    expect(sendEmail.mock.calls.map(([email]) => email.emailTo)).toEqual(['p@ndi.bt', 'a@ndi.bt', 'o@agency.bt']);
    const [[email]] = sendEmail.mock.calls;
    expect(email.emailText).toContain(
      "Royal <Registry>'s issuing identity has changed since it was designated. New verifications have stopped until this is put back."
    );
    expect(email.emailText).toContain(issuer.publishingDid);
    expect(email.emailHtml).toContain('Royal &lt;Registry&gt;');
  });

  it.each([
    ['throws', (): Promise<boolean> => Promise.reject(new Error('rejected address'))],
    ['is not accepted', (): Promise<boolean> => Promise.resolve(false)]
  ])('still tells everyone else when the first email %s', async (_name, fail) => {
    sendEmail.mockImplementationOnce(fail);
    const errors = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    await alerts.issuingIdentityChanged(issuer);

    expect(sendEmail.mock.calls.map(([email]) => email.emailTo)).toEqual(['p@ndi.bt', 'a@ndi.bt', 'o@agency.bt']);
    expect(errors).toHaveBeenCalledTimes(1);
    errors.mockRestore();
  });

  it('sends nothing when no sender address is configured', async () => {
    emailFrom.mockResolvedValue(null);
    await alerts.issuingIdentityChanged(issuer);
    expect(sendEmail).not.toHaveBeenCalled();
  });
});
