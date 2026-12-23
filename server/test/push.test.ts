import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FcmSender, InvalidTokenError } from '../src/push.ts';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

function keyFile(): string {
  const file = join(mkdtempSync(join(tmpdir(), 'fcm-')), 'key.json');
  writeFileSync(file, JSON.stringify({ project_id: 'my-project', client_email: 'push@my-project.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }), token_uri: 'https://oauth2.example/token' }));
  return file;
}

interface Call { url: string; init: RequestInit }

function fakeFetch(sendResponse: () => Response) {
  const calls: Call[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (url === 'https://oauth2.example/token') return Response.json({ access_token: `access-${calls.length}`, expires_in: 3600 });
    return sendResponse();
  }) as typeof fetch;
  return { fn, calls };
}

const notification = { title: 'Fix the bug', body: 'Finished', sessionId: 's-1', serverId: 'srv-1', kind: 'turnEnded' as const };

test('with no key file, sending does nothing', async () => {
  const { fn, calls } = fakeFetch(() => Response.json({}));
  const sender = new FcmSender('/nonexistent/key.json', fn);
  assert.equal(sender.configured(), false);
  await sender.send('tok', notification);
  assert.equal(calls.length, 0);
});

test('signs in with a signed JWT, then sends a high priority data message', async () => {
  const { fn, calls } = fakeFetch(() => Response.json({ name: 'projects/my-project/messages/1' }));
  const sender = new FcmSender(keyFile(), fn, () => 1_000_000);
  await sender.send('tok', notification);

  const assertion = new URLSearchParams(calls[0].init.body as string).get('assertion')!;
  const [header, payload, signature] = assertion.split('.');
  assert.ok(createVerify('RSA-SHA256').update(`${header}.${payload}`).verify(publicKey, Buffer.from(signature, 'base64url')));
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
  assert.equal(claims.iss, 'push@my-project.iam.gserviceaccount.com');
  assert.equal(claims.scope, 'https://www.googleapis.com/auth/firebase.messaging');
  assert.equal(claims.aud, 'https://oauth2.example/token');
  assert.equal(claims.exp - claims.iat, 3600);

  assert.equal(calls[1].url, 'https://fcm.googleapis.com/v1/projects/my-project/messages:send');
  assert.equal((calls[1].init.headers as Record<string, string>).authorization, 'Bearer access-1');
  assert.deepEqual(JSON.parse(calls[1].init.body as string), {
    message: { fid: 'tok', data: { kind: 'turnEnded', title: 'Fix the bug', body: 'Finished', sessionId: 's-1', serverId: 'srv-1' }, android: { priority: 'high', ttl: '3600s' } },
  });

  await sender.send('tok', notification);
  assert.equal(calls.length, 3, 'the access token is reused until it nearly expires');
});

test("a question's choices go in the data message as strings", async () => {
  const { fn, calls } = fakeFetch(() => Response.json({}));
  const reply = { requestId: 'a-1', optionId: 'answer', questionId: 'q1', choices: ['SQLite', 'Postgres'] };
  await new FcmSender(keyFile(), fn).send('tok', { ...notification, kind: 'approval', body: 'Which database?', reply });
  assert.deepEqual(JSON.parse(calls[1]!.init.body as string).message.data, {
    kind: 'approval', title: 'Fix the bug', body: 'Which database?', sessionId: 's-1', serverId: 'srv-1',
    requestId: 'a-1', optionId: 'answer', questionId: 'q1', choices: '["SQLite","Postgres"]',
  });
});

test('an unregistered token is reported as invalid; other failures are errors', async () => {
  const unregistered = fakeFetch(() => Response.json({ error: { code: 404, message: 'Requested entity was not found.', details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED' }] } }, { status: 404 }));
  await assert.rejects(new FcmSender(keyFile(), unregistered.fn).send('tok', notification), InvalidTokenError);

  const quota = fakeFetch(() => Response.json({ error: { code: 429, message: 'Quota exceeded', details: [{ errorCode: 'QUOTA_EXCEEDED' }] } }, { status: 429 }));
  await assert.rejects(new FcmSender(keyFile(), quota.fn).send('tok', notification), (e: Error) => !(e instanceof InvalidTokenError) && /429 QUOTA_EXCEEDED/.test(e.message));
});
