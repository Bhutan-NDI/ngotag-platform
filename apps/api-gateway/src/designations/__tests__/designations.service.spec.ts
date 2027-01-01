import { DESIGNATION_COMMANDS as CMD } from 'apps/organization/src/designations/designations.commands';
import { DesignationsService } from '../designations.service';
import { ProposeDesignationDto } from '../dtos/designation.dto';

describe('DesignationsService (gateway)', () => {
  it('forwards a Kind E proposal with the official named, and nothing it was not given', async () => {
    const sendNatsMessage = jest.fn().mockResolvedValue({ id: 'dsg-1' });
    const proxy = {};
    const service = new DesignationsService(proxy as never, { sendNatsMessage } as never);
    const proposal = {
      orgId: '6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b',
      officialEmail: 'registrar@moice.gov.bt',
      officialName: 'Karma Wangmo',
      legalBasis: 'Companies Act of Bhutan 2016, section 4',
      scope: [{ entityType: 'PRIVATE_LIMITED_COMPANY', credentialType: 'CompanyRegistration' }],
      createdBy: 'someone-else'
    } as ProposeDesignationDto;

    await service.propose('user-1', proposal);

    expect(sendNatsMessage).toHaveBeenCalledWith(proxy, CMD.propose, {
      userId: 'user-1',
      proposal: {
        orgId: proposal.orgId,
        officialEmail: 'registrar@moice.gov.bt',
        officialName: 'Karma Wangmo',
        legalBasis: proposal.legalBasis,
        scope: proposal.scope
      }
    });
  });

  it('forwards an activation with who asks and which designation', async () => {
    const sendNatsMessage = jest.fn().mockResolvedValue({ outcome: 'RETRY' });
    const proxy = {};
    const service = new DesignationsService(proxy as never, { sendNatsMessage } as never);

    await service.activate('user-1', 'dsg-1');

    expect(sendNatsMessage).toHaveBeenCalledWith(proxy, CMD.activate, { userId: 'user-1', designationId: 'dsg-1' });
  });

  it.each(['removeNdiAccess', 'restoreNdiAccess'] as const)(
    '%s forwards who asks, and for which organisation',
    async (act) => {
      const sendNatsMessage = jest.fn().mockResolvedValue({ id: 'dsg-1' });
      const proxy = {};
      const service = new DesignationsService(proxy as never, { sendNatsMessage } as never);

      await service[act]('user-1', 'org-1', 'dsg-1');

      expect(sendNatsMessage).toHaveBeenCalledWith(proxy, CMD[act], {
        userId: 'user-1',
        orgId: 'org-1',
        designationId: 'dsg-1'
      });
    }
  );

  it('asks for the console and a draft of the organisation in the path', async () => {
    const sendNatsMessage = jest.fn().mockResolvedValue({});
    const proxy = {};
    const service = new DesignationsService(proxy as never, { sendNatsMessage } as never);

    await service.adoptionConsole('org-1');
    await service.adoptionDraft('org-1', 'PARTNERSHIP');

    expect(sendNatsMessage.mock.calls).toEqual([
      [proxy, CMD.adoptionConsole, { orgId: 'org-1' }],
      [proxy, CMD.adoptionDraft, { orgId: 'org-1', entityType: 'PARTNERSHIP' }]
    ]);
  });

  it('forwards a withdrawal with who asks, and for which organisation and entity type', async () => {
    const sendNatsMessage = jest.fn().mockResolvedValue({ version: 1 });
    const proxy = {};
    const service = new DesignationsService(proxy as never, { sendNatsMessage } as never);

    await service.withdrawAdoption('user-1', 'org-1', 'PARTNERSHIP', { prepareNextVersion: true });

    expect(sendNatsMessage).toHaveBeenCalledWith(proxy, CMD.withdrawAdoption, {
      userId: 'user-1',
      orgId: 'org-1',
      entityType: 'PARTNERSHIP',
      prepareNextVersion: true
    });
  });
});
