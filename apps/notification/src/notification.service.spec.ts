import { createServer, Server } from 'http';
import { AddressInfo } from 'net';
import { NotificationService } from './notification.service';

describe('NotificationService webhook address', () => {
  const originalMode = process.env.PLATFORM_PROFILE_MODE;
  const repository = { storeOrgWebhookEndpoint: jest.fn(), getOrgWebhookEndpoint: jest.fn() };
  const service = new NotificationService(repository as never, {} as never);
  const payload = { clientCode: 'org-id', fcmToken: 'token', messageType: 'default' };
  const requests: { url: string; body: string }[] = [];
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        requests.push({ url: req.url, body });
        if ('/redirect' === req.url) {
          res.writeHead(307, { location: `${baseUrl}/ok` }).end();
        } else {
          res.writeHead('/ok' === req.url ? 200 : 500).end('internal content');
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    requests.length = 0;
    // DEV skips the address check, which lets these tests use a local server
    process.env.PLATFORM_PROFILE_MODE = 'DEV';
    repository.storeOrgWebhookEndpoint.mockReset().mockResolvedValue({ id: 'row' });
  });

  afterAll(async () => {
    process.env.PLATFORM_PROFILE_MODE = originalMode;
    await new Promise((resolve) => server.close(resolve));
  });

  const send = async (notificationWebhook: string): Promise<{ result?: object; error?: string }> => {
    repository.getOrgWebhookEndpoint.mockResolvedValue({ notificationWebhook });
    try {
      return { result: await service.sendNotification(payload) };
    } catch (error) {
      return { error: JSON.stringify(error.getError()) };
    }
  };

  it('delivers to the webhook without returning its response', async () => {
    expect(await send(`${baseUrl}/ok`)).toEqual({ result: { delivered: true } });
    expect(requests).toEqual([{ url: '/ok', body: JSON.stringify({ fcmToken: 'token', messageType: 'default' }) }]);
  });

  it('reports a failing webhook without its content', async () => {
    const { error } = await send(`${baseUrl}/fail`);

    expect(error).toContain('could not be delivered');
    expect(error).not.toContain('internal content');
  });

  it('does not follow a redirect', async () => {
    expect((await send(`${baseUrl}/redirect`)).error).toContain('could not be delivered');
    expect(requests.map(({ url }) => url)).toEqual(['/redirect']);
  });

  it.each(['', null])('treats the empty webhook %p as not registered', async (webhook) => {
    expect((await send(webhook)).error).toContain('Notification record not found');
  });

  it.each([
    'http://example.com/hook',
    'https://127.0.0.1/hook',
    'https://localhost/hook',
    'https://169.254.169.254/latest',
    'https://10.0.0.5/hook',
    'https://[::ffff:127.0.0.1]/hook',
    'https://2130706433/hook'
  ])('neither stores nor calls %s', async (url) => {
    process.env.PLATFORM_PROFILE_MODE = 'PROD';

    await expect(service.registerOrgWebhookEndpoint({ orgId: 'org-id', notificationWebhook: url })).rejects.toThrow();
    expect(repository.storeOrgWebhookEndpoint).not.toHaveBeenCalled();
    expect((await send(url)).error).toContain('could not be delivered');
  });

  it('stores a public address', async () => {
    process.env.PLATFORM_PROFILE_MODE = 'PROD';
    await service.registerOrgWebhookEndpoint({ orgId: 'org-id', notificationWebhook: 'https://8.8.8.8/hook' });
    expect(repository.storeOrgWebhookEndpoint).toHaveBeenCalledTimes(1);
  });
});
