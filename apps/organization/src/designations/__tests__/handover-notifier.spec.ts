import { Logger } from '@nestjs/common';
import { EmailDto } from '@credebl/common/dtos/email.dto';
import { EmailHandoverNotifier } from '../handover-notifier';
import {
  Designation,
  DesignationHolderType,
  DesignationKind,
  DesignationStatus,
  DesignationWithdrawReason
} from '../designations.types';

const PROPOSER = 'proposer-id';
const APPROVER = 'approver-id';
const OFFICIAL = 'official-id';
const ORG = 'org-id';

const designation = (extra: Partial<Designation> = {}): Designation =>
  ({
    id: 'designation-id',
    kind: DesignationKind.EXISTING_ORGANISATION,
    status: DesignationStatus.WITHDRAWN,
    holderType: DesignationHolderType.ORGANISATION,
    orgId: ORG,
    legalBasis: 'Act',
    createdBy: PROPOSER,
    approvedBy: null,
    officialEmail: 'official@agency.bt',
    reason: null,
    withdrawnBy: null,
    withdrawReason: null,
    scope: [],
    ...extra
  }) as Designation;

describe('EmailHandoverNotifier: E12 and E14 (UX-EW-02 §3.5)', () => {
  let sent: EmailDto[];
  let sendEmail: jest.Mock;
  let emailFrom: string | null;
  let names: Map<string, { firstName: string | null; lastName: string | null; identityAnchor: unknown }>;
  let emails: Map<string, string | null>;
  let notifier: EmailHandoverNotifier;

  beforeEach(() => {
    sent = [];
    emailFrom = 'noreply@ndi.bt';
    names = new Map([
      [APPROVER, { firstName: 'Pema', lastName: 'Choden', identityAnchor: null }],
      [OFFICIAL, { firstName: 'Ignored', lastName: null, identityAnchor: { verifiedName: 'Karma Wangmo' } }]
    ]);
    emails = new Map([
      [PROPOSER, 'dorji@ndi.bt'],
      [APPROVER, 'pema@ndi.bt']
    ]);
    sendEmail = jest.fn(async (email: EmailDto) => {
      sent.push(email);
      return true;
    });
    const prisma = {
      // eslint-disable-next-line camelcase
      platform_config: { findFirst: jest.fn(async () => (emailFrom ? { emailFrom } : null)) },
      organisation: { findUnique: jest.fn(async () => ({ name: 'Royal Registry' })) },
      user: {
        findUnique: jest.fn(async ({ where, select }: { where: { id: string }; select: Record<string, unknown> }) =>
          select.email ? { email: emails.get(where.id) ?? null } : (names.get(where.id) ?? null)
        ),
        findMany: jest.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
          where.id.in.map((id) => ({ email: emails.get(id) ?? null }))
        )
      }
    };
    notifier = new EmailHandoverNotifier(prisma as never, { sendEmail } as never, new Logger('test'));
  });

  describe('E12: the second Platform Admin refuses', () => {
    const refused = (reason = 'No legal basis for marriages'): Designation =>
      designation({ withdrawnBy: APPROVER, withdrawReason: DesignationWithdrawReason.REFUSED, reason });

    it('tells the proposer who refused and why, in the reason’s own words', async () => {
      expect(await notifier.refused(refused())).toBe(true);

      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        emailFrom: 'noreply@ndi.bt',
        emailTo: 'dorji@ndi.bt',
        emailSubject: 'Your proposal for Royal Registry was declined'
      });
      expect(sent[0].emailText.split('\n\n')[0]).toBe('Pema Choden declined this: No legal basis for marriages.');
      expect(sent[0].emailText).toContain('nothing reached Royal Registry');
    });

    it('keeps a reason that already ends a sentence, and escapes it in the HTML', async () => {
      await notifier.refused(refused('Scope <too> wide?'));
      expect(sent[0].emailText).toContain('declined this: Scope <too> wide?\n');
      expect(sent[0].emailHtml).toContain('declined this: Scope &lt;too&gt; wide?</p>');
    });

    it('sends nothing, and says so, without a sender address, a proposer’s email or a reason', async () => {
      emails.set(PROPOSER, null);
      expect(await notifier.refused(refused())).toBe(false);
      emails.set(PROPOSER, 'dorji@ndi.bt');
      emailFrom = null;
      expect(await notifier.refused(refused())).toBe(false);
      expect(await notifier.refused(designation({ withdrawnBy: APPROVER }))).toBe(false);
      expect(sendEmail).not.toHaveBeenCalled();
    });

    it('reports a failed send instead of throwing', async () => {
      sendEmail.mockRejectedValueOnce(new Error('smtp down'));
      expect(await notifier.refused(refused())).toBe(false);
    });
  });

  describe('E14: the official declines ownership', () => {
    const declined = (): Designation =>
      designation({
        approvedBy: APPROVER,
        withdrawnBy: OFFICIAL,
        withdrawReason: DesignationWithdrawReason.HANDOVER_DECLINED
      });

    it('tells the proposer and the approver, naming the official, without the official’s email', async () => {
      expect(await notifier.handoverDeclined(declined(), OFFICIAL)).toBe(true);

      expect(sent.map((email) => email.emailTo).sort()).toEqual(['dorji@ndi.bt', 'pema@ndi.bt']);
      for (const email of sent) {
        expect(email.emailSubject).toBe('Karma Wangmo declined to take ownership of Royal Registry');
        expect(email.emailText.split('\n\n')[0]).toBe('Karma Wangmo declined to take ownership of Royal Registry.');
        expect(`${email.emailText}${email.emailHtml}`).not.toContain('official@agency.bt');
      }
    });

    it('calls them the official when their name is unknown', async () => {
      names.delete(OFFICIAL);
      await notifier.handoverDeclined(declined(), OFFICIAL);
      expect(sent[0].emailSubject).toBe('The official declined to take ownership of Royal Registry');
    });

    it('reports a send that failed for either administrator, and one with nobody to send to', async () => {
      sendEmail.mockResolvedValueOnce(false);
      expect(await notifier.handoverDeclined(declined(), OFFICIAL)).toBe(false);
      emails.clear();
      expect(await notifier.handoverDeclined(declined(), OFFICIAL)).toBe(false);
    });
  });
});
