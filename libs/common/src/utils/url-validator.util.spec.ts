import { AddressInfo, createServer } from 'net';
import axios from 'axios';
import { publicAddressLookup, webhookRequestOptions } from './url-validator.util';

describe('webhook connections', () => {
  const originalMode = process.env.PLATFORM_PROFILE_MODE;

  beforeEach(() => {
    process.env.PLATFORM_PROFILE_MODE = 'PROD';
  });

  afterAll(() => {
    process.env.PLATFORM_PROFILE_MODE = originalMode;
  });

  it('refuses a private address when connecting, before anything reaches the host', async () => {
    let connections = 0;
    const server = createServer((socket) => {
      connections++;
      socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const { port } = server.address() as AddressInfo;

    await expect(axios.post(`https://localhost:${port}/`, {}, webhookRequestOptions())).rejects.toThrow(
      'private address'
    );
    expect(connections).toBe(0);
    await new Promise((resolve) => server.close(resolve));
  });

  it.each([true, false])('passes a public address on (all: %p)', async (all) => {
    const result = await new Promise((resolve, reject) => {
      publicAddressLookup('8.8.8.8', { all }, (error, address) => (error ? reject(error) : resolve(address)));
    });
    expect(result).toEqual(all ? [{ address: '8.8.8.8', family: 4 }] : '8.8.8.8');
  });
});
