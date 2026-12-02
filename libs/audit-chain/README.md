# audit-chain

Add-only, hash-chained audit store (`audit_event`). One chain per principal (an organisation or a user), with dual
attribution: the principal whose history it is, and the actor.

```ts
import { append, verifyChain } from '@credebl/audit-chain';

await prisma.$transaction(async (tx) => {
  await changeSomething(tx);
  await append(tx, {
    principalType: 'ORGANISATION',
    principalId: adminOrgId,
    actorType: 'USER',
    actorId: userId,
    action: 'ORGANISATION_INVITATION_SENT',
    subjectType: 'organisation_invitation',
    subjectId: invitationId,
    detail: { kind: 'ORGANISATION' }
  });
});

await verifyChain(prisma, 'ORGANISATION', adminOrgId); // { ok: true, rows, headHash } or { ok: false, seq, reason }
```

- `append()` takes the **transaction client**, so the record and the change are saved together or not at all. It
  refuses the root client. It takes a per-chain advisory lock for the length of the transaction, which is safe behind
  PgBouncer; use the default Read Committed isolation.
- `detail` is for identifiers and short facts only: JSON values, safe integers, 8 KB at most. Keys named like a token,
  password, secret, link, url, cid or anchor, and values that look like a link, are refused. It is a guard, not a
  guarantee: never pass those values in. Text that people write (a reason, a question) can contain a link, which
  `append()` refuses and so rolls the whole transaction back: pass `detail` through `redactLinks()` first, which
  replaces every link with `[link removed]` and leaves everything else alone.
- The database refuses UPDATE, DELETE and TRUNCATE on `audit_event`. A table owner can still disable the triggers,
  which `verifyChain()` detects (edited, removed or relinked rows), except for rows deleted from the end of a chain:
  that needs checkpoints anchored outside the database, which are not part of this library yet.
- The hash format is versioned (`hashVersion`) and pinned by a golden test. Changing it needs a new version, not an edit.

Database tests run against a throwaway PostgreSQL: see the header of `src/__tests__/audit-chain.db.spec.ts`.
