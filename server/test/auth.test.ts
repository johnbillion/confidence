import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { userInfo } from 'node:os';
import { authenticate, FakeTailscale } from '../src/auth/tailscale.ts';
import { Client } from '../src/client.ts';
import { OWNER, PHONE_ID, PHONE_IP, startServer } from './helpers.ts';

function req(headers: Record<string, string>, remote = '127.0.0.1'): IncomingMessage {
  return { headers, socket: { remoteAddress: remote } } as unknown as IncomingMessage;
}

const tailscale = new FakeTailscale(OWNER);
tailscale.addDevice(PHONE_IP, OWNER, PHONE_ID, 'phone');
tailscale.addDevice('100.64.0.9', 'other@example.com', 'nOther');
const deps = { tailscale, localToken: 'local-secret', agentTokens: new Map([['agent-secret', 's-1']]) };

test('a device of the same Tailscale user is let in', async () => {
  const caller = await authenticate(req({ 'tailscale-user-login': OWNER, 'x-forwarded-for': PHONE_IP }), deps);
  assert.deepEqual(caller, { kind: 'device', deviceId: PHONE_ID, deviceName: 'phone', login: OWNER });
});

test('a device of another Tailscale user is refused', async () => {
  await assert.rejects(authenticate(req({ 'tailscale-user-login': 'other@example.com', 'x-forwarded-for': '100.64.0.9' }), deps), /another Tailscale user/);
});

test('headers that do not match whois are refused', async () => {
  await assert.rejects(authenticate(req({ 'tailscale-user-login': OWNER, 'x-forwarded-for': '100.64.0.9' }), deps), /does not match/);
});

test('an unknown address is refused', async () => {
  await assert.rejects(authenticate(req({ 'tailscale-user-login': OWNER, 'x-forwarded-for': '100.64.0.77' }), deps), /Unknown Tailscale device/);
});

test('missing identity headers are refused', async () => {
  await assert.rejects(authenticate(req({}), deps), /Missing Tailscale identity/);
});

test('connections not from localhost are refused', async () => {
  await assert.rejects(authenticate(req({ 'tailscale-user-login': OWNER, 'x-forwarded-for': PHONE_IP }, '100.64.0.2'), deps), /tailscale serve/);
});

test('local and agent tokens identify the CLI and agent sessions', async () => {
  assert.deepEqual(await authenticate(req({ authorization: 'Bearer local-secret' }), deps), { kind: 'local' });
  assert.deepEqual(await authenticate(req({ authorization: 'Bearer agent-secret' }), deps), { kind: 'agent', sessionId: 's-1' });
  await assert.rejects(authenticate(req({ authorization: 'Bearer wrong' }), deps), /Unknown token/);
});

test('the WebSocket server checks every connection', async () => {
  const server = await startServer();
  try {
    const phone = await server.device();
    assert.equal(phone.welcome.deviceId, PHONE_ID);
    assert.equal(phone.welcome.user, OWNER);
    assert.equal(phone.welcome.sshUser, userInfo().username);
    await assert.rejects(Client.connect(server.url, { 'tailscale-user-login': 'someone-else@example.com', 'x-forwarded-for': '100.64.0.9' }), /403/);
    await assert.rejects(Client.connect(server.url, {}), /401/);
  } finally {
    await server.close();
  }
});
