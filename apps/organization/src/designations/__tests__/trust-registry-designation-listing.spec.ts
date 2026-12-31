import { ActivationObservation } from '../activation-checks';
import { DesignationsService } from '../designations.service';
import { TrustRegistryDesignationListing } from '../trust-registry-designation-listing';
import { EndOutcome, ListOutcome, TrustRegistrySync } from '../trust-registry-sync';

const ID = '00000000-0000-0000-0000-0000000000d1';
const BY = '00000000-0000-0000-0000-0000000000b1';
const OBSERVATION: ActivationObservation = {
  orgId: '00000000-0000-0000-0000-0000000000a1',
  organisationName: '  Royal Registry ',
  publishingDid: 'did:ethr:0xabc123',
  didMethod: 'ethr',
  ledgerId: '00000000-0000-0000-0000-0000000000e1'
};

describe('TrustRegistryDesignationListing — FLOW-ORG-02 step 4a and E20 over the sync component', () => {
  let sync: { list: jest.Mock; release: jest.Mock };
  let listing: TrustRegistryDesignationListing;

  const listed = (outcome: ListOutcome): void => {
    sync.list.mockResolvedValue(outcome);
  };
  const released = (outcome: EndOutcome): void => {
    sync.release.mockResolvedValue(outcome);
  };

  beforeEach(() => {
    sync = { list: jest.fn(), release: jest.fn() };
    const designations = {
      get: jest.fn().mockResolvedValue({
        scope: [
          { entityType: 'PRIVATE_LIMITED_COMPANY', credentialType: 'CompanyRegistration' },
          { entityType: 'PUBLIC_LIMITED_COMPANY', credentialType: 'CompanyRegistration' },
          { entityType: 'PUBLIC_LIMITED_COMPANY', credentialType: 'TaxRegistration' }
        ]
      })
    };
    listing = new TrustRegistryDesignationListing(
      sync as unknown as TrustRegistrySync,
      designations as unknown as DesignationsService
    );
  });

  describe('list', () => {
    it('lists for the claim of the designation the organisation name, the DID, and each credential type once (AC-24)', async () => {
      listed({ outcome: 'CONFIRMED', listingId: 'l1', entryId: 42 });

      expect(await listing.list(ID, OBSERVATION, BY)).toEqual({ result: 'CONFIRMED', entryId: 42 });

      expect(sync.list).toHaveBeenCalledWith(
        { kind: 'DESIGNATION', id: ID },
        {
          orgId: OBSERVATION.orgId,
          orgName: 'Royal Registry',
          publishingDid: 'did:ethr:0xabc123',
          credentialTypes: ['CompanyRegistration', 'TaxRegistration']
        },
        BY
      );
    });

    it.each([
      ['DID_OF_ANOTHER_ORGANISATION', 'E18'],
      ['REFUSED', 'E19'],
      ['NOT_TRUSTED', 'E21']
    ] as const)('maps a refusal for %s to %s', async (cause, code) => {
      listed({ outcome: 'REFUSED', cause, reason: 'refused' });

      expect(await listing.list(ID, OBSERVATION, BY)).toEqual({ result: 'REFUSED', code, reason: 'refused' });
    });

    it('retries an unreachable registry (E17)', async () => {
      listed({ outcome: 'RETRY', reason: 'organization answered 503' });

      expect(await listing.list(ID, OBSERVATION, BY)).toEqual({ result: 'RETRY', reason: 'organization answered 503' });
    });

    it('retries while an earlier ending on the DID is being retried (E17), and refuses while it is held (E19)', async () => {
      listed({ outcome: 'ENDING_OUTSTANDING', held: false, reason: 'still being ended' });
      expect(await listing.list(ID, OBSERVATION, BY)).toEqual({ result: 'RETRY', reason: 'still being ended' });

      listed({ outcome: 'ENDING_OUTSTANDING', held: true, reason: 'held' });
      expect(await listing.list(ID, OBSERVATION, BY)).toEqual({ result: 'REFUSED', code: 'E19', reason: 'held' });
    });

    it('does not answer CONFIRMED without an entry id to record on the designation', async () => {
      listed({ outcome: 'CONFIRMED', listingId: 'l1', entryId: null });

      expect(await listing.list(ID, OBSERVATION, BY)).toMatchObject({ result: 'RETRY' });
    });

    it('lists nothing for an organisation with no name', async () => {
      await expect(listing.list(ID, { ...OBSERVATION, organisationName: ' ' }, BY)).rejects.toThrow(RangeError);

      expect(sync.list).not.toHaveBeenCalled();
    });
  });

  describe('undo (E20)', () => {
    it.each([[{ outcome: 'ENDED' }], [{ outcome: 'KEPT' }], [{ outcome: 'NOTHING_TO_END' }]] as [EndOutcome][])(
      'answers UNDONE when the release comes to %o',
      async (outcome) => {
        released(outcome);

        expect(await listing.undo(ID, BY)).toEqual({ result: 'UNDONE' });

        expect(sync.release).toHaveBeenCalledWith({ kind: 'DESIGNATION', id: ID }, BY);
      }
    );

    it.each([
      [{ outcome: 'RETRY', reason: 'organization answered 503' }],
      [{ outcome: 'HELD', reason: 'held for an NDI Platform Admin' }]
    ] as [EndOutcome][])('answers not yet undone when the release comes to %o', async (outcome) => {
      released(outcome);

      expect(await listing.undo(ID, BY)).toEqual({ result: 'RETRY', reason: (outcome as { reason: string }).reason });
    });
  });
});
