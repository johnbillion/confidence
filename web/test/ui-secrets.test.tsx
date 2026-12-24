// The card that asks for a secret. What is typed into it must never be stored on the device.
import { fireEvent, screen } from './ui.tsx';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Network } from '../src/core/platform.ts';
import { FakeClock } from '../src/core/fake-clock.ts';
import { FakeServer } from '../src/core/fake-server.ts';
import { InMemoryCache, InMemoryOutbox } from '../src/core/stores.ts';
import { SyncEngine } from '../src/core/sync-engine.ts';
import { byTestId, eventually, gone, run, settle, type, type Launched } from './ui.tsx';

const VALUE = '  correct horse ';
const COMMAND = 'svn commit --password-from-stdin .';
const button = (id: string) => byTestId(id) as HTMLButtonElement;

async function askForSecret() {
  await eventually(() => byTestId('new-session'));
  fireEvent.click(byTestId('new-session'));
  await eventually(() => byTestId('message-input'));
  type('message-input', `secret: ${COMMAND}`);
  fireEvent.click(byTestId('send'));
  await eventually(() => byTestId('secret-password'));
}

const stored = (t: Launched) => JSON.stringify([...t.persistence.data.values()].map((s) => [...s.entries()]));
const answers = (t: Launched) => t.server.ran.filter((c) => c.op === 'secrets.answer');

await run('a secret is sent as typed, once, and never stored on the device', async (t) => {
  await askForSecret();
  assert.equal(byTestId('secret-command').textContent, COMMAND);
  screen.getByText('Commit the change to svn');
  screen.getByText('In /home/me/code/plugin');
  assert.equal(button('secret-run').disabled, true);
  assert.equal(byTestId('secret-password').getAttribute('type'), 'password');
  fireEvent.click(screen.getByRole('button', { name: 'Show Password' }));
  assert.equal(byTestId('secret-password').getAttribute('type'), 'text');

  type('secret-password', VALUE);
  assert.equal(button('secret-run').disabled, false);
  assert.ok(!stored(t).includes('correct horse'), 'stored while typing');
  fireEvent.click(byTestId('secret-run'));
  await eventually(() => assert.equal(byTestId('answered').textContent, 'The command is running'));
  await settle();
  gone('secret-password');
  gone('secret-stop');
  assert.deepEqual(answers(t).map((c) => (c.input as { values: unknown }).values), [{ password: VALUE }]);
  assert.ok(stored(t).includes(COMMAND), 'the session is stored');
  assert.ok(!stored(t).includes('correct horse'), 'stored after sending');
});

await run('a command that outlives its turn can be stopped from the card', async (t) => {
  await askForSecret();
  screen.getByText(/sent to standard input/);
  type('secret-password', VALUE);
  fireEvent.click(byTestId('secret-run'));
  await eventually(() => assert.equal(byTestId('answered').textContent, 'The command is running'));
  const [sessionId, session] = [...t.server.sessions].find(([, s]) => s.runningSecrets)!;
  t.server.emit(sessionId, { type: 'turnEnded', turnId: 'turn-1', outcome: 'completed' });
  t.server.sessions.set(sessionId, { ...session, status: 'background' });
  t.server.announceChanged('sessions');
  await eventually(() => byTestId('secret-stop'));
  fireEvent.click(byTestId('secret-stop'));
  await eventually(() => assert.equal(byTestId('answered').textContent, 'Sent to the command'));
  gone('secret-stop');
});

await run('a secret can be declined', async (t) => {
  await askForSecret();
  type('secret-password', VALUE);
  fireEvent.click(byTestId('secret-decline'));
  await eventually(() => assert.equal(byTestId('answered').textContent, 'Declined'));
  assert.ok(!stored(t).includes('correct horse'));
  assert.equal(answers(t).length, 0);
});

await run('offline, a secret waits in the card and is not queued', async (t) => {
  await askForSecret();
  type('secret-password', VALUE);
  t.network.set(Network.offline);
  await eventually(() => assert.equal(button('secret-run').disabled, true));
  screen.getByText(/You need a connection/);
  t.network.set(Network.online);
  await eventually(() => assert.equal(button('secret-run').disabled, false));
  await settle();
  assert.equal(answers(t).length, 0, 'reconnecting sends nothing');
  fireEvent.click(byTestId('secret-run'));
  await eventually(() => assert.equal(answers(t).length, 1));
});

await run('a request that ended without an answer says so', async (t) => {
  await askForSecret();
  const [sessionId] = [...t.server.sessions.keys()].filter((id) => t.server.sessions.get(id)?.status === 'waiting');
  const requestId = `a-${(t.server.ran.find((c) => c.op === 'sessions.create')!.input as { messageId: string }).messageId}`;
  t.server.emit(sessionId!, { type: 'approvalResolved', requestId, optionId: 'decline', by: 'system' });
  await eventually(() => assert.equal(byTestId('answered').textContent, 'Closed without an answer'));
});

test('the outbox refuses a secret', () => {
  const clock = new FakeClock();
  const outbox = new InMemoryOutbox();
  const e = new SyncEngine({ serverKey: 's', url: 'wss://fake', transport: new FakeServer(clock), clock, outbox, cache: new InMemoryCache() });
  assert.throws(() => e.perform('secrets.answer', { sessionId: 's', requestId: 'r', values: { password: VALUE } }), /can't be stored/);
  assert.equal(outbox.all('s').length, 0);
});
