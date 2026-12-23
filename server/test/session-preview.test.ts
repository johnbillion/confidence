import {test} from 'node:test';import assert from 'node:assert/strict';
import {script,startServer,turnEnded,waitForEvent,waitUntil} from './helpers.ts';

test('a session waiting on a question carries it, however it was asked', async () => {
  const s = await startServer();
  const c = await s.device();
  const waiting = async (id: string, steps: unknown[]) => {
    await c.run('sessions.create', { sessionId: id, prompt: script(steps) });
    await waitUntil(() => s.app.store.getSession(id)?.status === 'waiting');
    return question(id);
  };
  const question = async (id: string) => (await c.run('sessions.get', { sessionId: id })).session.question;
  try {
    assert.equal(await waiting('tool', [{ question: 'How wide should it be?', choices: ['1600 px'] }]), 'How wide should it be?');
    assert.equal(await waiting('text', [{ text: 'The build is ready.\n\nShall I **deploy** it?' }]), 'Shall I deploy it?');
    assert.equal(await waiting('permission', [{ text: 'Shall I go on?' }, { approval: 'rm -rf build' }]), undefined);

    await c.run('sessions.send', { sessionId: 'text', messageId: 'm-yes', text: script([{ text: 'Deploy now, or later?' }]) });
    await waitUntil(() => s.app.store.getSession('text')?.status === 'waiting');
    assert.equal(await question('text'), 'Deploy now, or later?');
    await c.run('sessions.send', { sessionId: 'text', messageId: 'm-now', text: 'now' });
    await waitUntil(() => s.app.store.getSession('text')?.status === 'idle');
    assert.equal(await question('text'), undefined);
  } finally {
    await s.close();
  }
});

test('session previews preserve the prompt and summarise bounded tool activity without exposing output',async()=>{
 const s=await startServer();const c=await s.device();try{
  await c.run('sessions.create',{sessionId:'preview',prompt:'Build a health endpoint'});await waitForEvent(s.app,'preview',turnEnded);
  s.app.store.updateSession('preview',{status:'running'});
  s.app.runtime.emit('preview',{type:'toolCall',itemId:'t',name:'Bash',title:'npm test'});
  s.app.runtime.emit('preview',{type:'textDelta',itemId:'a',delta:'reasoning-like noisy stream'});
  let session=(await c.run('sessions.get',{sessionId:'preview'})).session;
  assert.equal(session.lastPrompt,'Build a health endpoint');assert.equal(session.activity,'Running tests');
  s.app.store.updateSession('preview',{status:'waiting'});session=(await c.run('sessions.get',{sessionId:'preview'})).session;assert.equal(session.activity,'Waiting for your answer');
  s.app.store.updateSession('preview',{status:'settled'});session=(await c.run('sessions.get',{sessionId:'preview'})).session;assert.equal(session.activity,'Settled');
 }finally{await s.close();}
});
