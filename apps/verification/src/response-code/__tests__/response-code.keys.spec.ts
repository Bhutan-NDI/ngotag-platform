import { ProofResponseCodeService, VERIFICATION_KEY_PREFIX } from '../proof-response-code.service';
import { ResponseCodeStatus } from '../response-code.interface';
import { FakeRedis } from './fake-redis';

// In cluster mode only the text inside `{...}` decides a key's slot. Keys written together in one MULTI or Lua script
// must share that tag, or the cluster refuses the command with CROSSSLOT.
describe('response_code key names', () => {
  it('put every key the service writes under the one {rc} hash tag', async () => {
    const redis = new FakeRedis();
    const service = new ProofResponseCodeService();
    (service as unknown as { client: FakeRedis }).client = redis;

    const token = await service.createSession('org-1', 'thread-1', 'https://rp.example.com/return');
    await service.markTerminalByThreadId('thread-1', ResponseCodeStatus.COMPLETED, { state: 'done' } as never);
    const hostedId = await service.createHostedSession(
      {
        orgId: 'org-1',
        threadId: 'thread-1',
        proofRequestURL: 'https://short.example/abc',
        outOfBandId: 'oob-1'
      } as never,
      600,
      'scan-token'
    );
    expect(await service.markHostedScanned('oob-1', 'org-1')).toBe(true);
    await service.countHostedStatusRead(hostedId);

    const keys = [...redis.store.keys()];
    // Session, thread index, hosted session, hosted thread index, OOB index, scan token, scanned flag, rate counter.
    expect(keys).toHaveLength(8);
    expect(VERIFICATION_KEY_PREFIX).toBe('verification:{rc}:');
    for (const key of keys) {
      expect(key.startsWith(VERIFICATION_KEY_PREFIX)).toBe(true);
      expect(key.match(/\{[^}]*\}/)?.[0]).toBe('{rc}');
    }
    expect(keys).toContain(`verification:{rc}:response-code:${token}`);
  });
});
