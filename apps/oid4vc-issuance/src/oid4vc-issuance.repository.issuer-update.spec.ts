import { Oid4vcIssuanceRepository } from './oid4vc-issuance.repository';

function build(): { repo: Oid4vcIssuanceRepository; tx: Record<string, Record<string, jest.Mock>> } {
  const tx = {
    // eslint-disable-next-line camelcase -- Prisma model name
    oidc_issuer: {
      findFirst: jest.fn().mockResolvedValue({ id: 'issuer-a' }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      count: jest.fn().mockResolvedValue(1),
      update: jest.fn().mockResolvedValue({ id: 'issuer-a' })
    }
  };
  const repo = Object.assign(Object.create(Oid4vcIssuanceRepository.prototype), {
    prisma: { $transaction: jest.fn((fn: (t: typeof tx) => unknown) => fn(tx)) },
    logger: { error: jest.fn() }
  }) as Oid4vcIssuanceRepository;
  return { repo, tx };
}

const base = { issuerId: 'issuer-a', display: [], accessTokenSignerKeyType: undefined, orgId: 'org-a' };

describe('Oid4vcIssuanceRepository.updateOidcIssuerDetails', () => {
  it('scopes every query to the caller organisation when making an issuer primary', async () => {
    const { repo, tx } = build();
    await repo.updateOidcIssuerDetails('user-1', { ...base, isPrimary: true } as never);
    expect(tx.oidc_issuer.findFirst.mock.calls[0][0].where).toEqual({
      id: 'issuer-a',
      orgAgent: { orgId: 'org-a' }
    });
    expect(tx.oidc_issuer.updateMany.mock.calls[0][0].where).toEqual({
      orgAgent: { orgId: 'org-a' },
      isPrimary: true
    });
  });

  it('counts only the caller organisation issuers when unsetting primary', async () => {
    const { repo, tx } = build();
    await repo.updateOidcIssuerDetails('user-1', { ...base, isPrimary: false } as never);
    expect(tx.oidc_issuer.count.mock.calls[0][0].where).toMatchObject({ orgAgent: { orgId: 'org-a' } });
    expect(tx.oidc_issuer.updateMany).not.toHaveBeenCalled();
  });

  it('leaves the primary flag alone when isPrimary is not sent', async () => {
    const { repo, tx } = build();
    tx.oidc_issuer.count.mockResolvedValue(0);
    await expect(repo.updateOidcIssuerDetails('user-1', { ...base } as never)).resolves.toEqual({ id: 'issuer-a' });
    expect(tx.oidc_issuer.updateMany).not.toHaveBeenCalled();
    expect(tx.oidc_issuer.count).not.toHaveBeenCalled();
  });
});
