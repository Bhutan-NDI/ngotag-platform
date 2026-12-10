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
  replaces every link, with or without a scheme (`https://…`, `www.example.bt/a`, `example.bt/a?x=1`, `mailto:…`, an IP address or `localhost` with a path), with `[link removed]` and leaves everything else alone. A value shaped like `host.tld/path` is
  treated as a link even if it is not one (for example a registration number `REG.NO/2024/0012`): the audit record keeps `[link removed]`, and the source row keeps the real value.
- The database refuses UPDATE, DELETE and TRUNCATE on `audit_event` through triggers. They only hold if the role the
  app connects as is not a superuser, owns none of the table, its schema or the database, and is not a member of a
  role that does: separate `NOLOGIN` roles own them, and the app has `SELECT` and `INSERT` on the table. Otherwise it
  can disable the triggers or drop the table. This is a superuser step, not a Prisma migration, and any later
  migration that changes `audit_event` needs it.
- `verifyChain()` catches accidental or careless edits (an edited, removed or relinked row), not a table owner. The
  hash has no key, so an owner who disables the triggers can edit a row and recompute every hash after it, and the
  chain still verifies. Against an owner, and for rows deleted from the end of a chain, only checkpoints anchored
  outside the database help; they are not part of this library yet. Do not describe the store as tamper-proof.
- The chain's lock is held until the caller commits, so call `append()` last in the transaction, with no network
  calls after it. A busy chain, such as the platform admin organisation's, writes one entry at a time.
- The hash format is versioned (`hashVersion`) and pinned by a golden test. Changing it needs a new version, not an edit.

Database tests run against a throwaway PostgreSQL: see the header of `src/__tests__/audit-chain.db.spec.ts`.
