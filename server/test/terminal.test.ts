import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Client } from '../src/client.ts';
import type { ServerMessage } from '../src/generated/protocol.ts';
import { newId } from '../src/util.ts';
import { startServer, turnEnded, waitForEvent, waitUntil, type TestServer } from './helpers.ts';

let server: TestServer;
before(async () => {
  server = await startServer();
});
after(() => server.close());

const output = (c: Client, terminalId: string) =>
  c.messages
    .filter((m): m is Extract<ServerMessage, { type: 'terminalOutput' }> => m.type === 'terminalOutput' && m.terminalId === terminalId)
    .map((m) => m.data)
    .join('');

test('the shell keeps running across disconnects and scrollback is replayed', async () => {
  const phone = await server.device();
  const sessionId = newId('s-');
  await phone.run('sessions.create', { sessionId, prompt: 'hi' });
  await waitForEvent(server.app, sessionId, turnEnded);
  const { terminal } = await phone.run('terminal.open', { sessionId, cols: 100, rows: 30 });
  phone.send({ type: 'terminalAttach', terminalId: terminal.terminalId, afterOffset: 0 });
  phone.send({ type: 'terminalInput', terminalId: terminal.terminalId, data: 'export MARK=one; echo first-$MARK\r' });
  await waitUntil(() => output(phone, terminal.terminalId).includes('first-one'));
  phone.close();

  // While nobody is connected the shell carries on.
  server.app.terminals.input(terminal.terminalId, 'echo second-$MARK\r');
  await new Promise((r) => setTimeout(r, 300));

  const again = await server.device();
  again.send({ type: 'terminalAttach', terminalId: terminal.terminalId, afterOffset: 0 });
  await waitUntil(() => output(again, terminal.terminalId).includes('second-one'));
  assert.ok(output(again, terminal.terminalId).includes('first-one'), 'earlier output is replayed');
  again.close();
});
