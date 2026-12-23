import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeClock, script, startServer, turnEnded, waitForEvent } from './helpers.ts';

test('only user actions reorder sessions, including answers and excluding automatic schedules', async()=>{
 const clock=new FakeClock();const server=await startServer({clock});const phone=await server.device();
 try {
  const first=clock.now();
  await phone.run('sessions.create',{sessionId:'scheduled',prompt:'report',schedule:{runAt:first+100}});
  clock.advance(10);
  await phone.run('sessions.create',{sessionId:'recent',prompt:'hello'});
  await waitForEvent(server.app,'recent',turnEnded);
  clock.advance(100);await waitForEvent(server.app,'scheduled',turnEnded);
  assert.equal(server.app.store.getSession('scheduled')!.lastInteractedAt,first);
  assert.deepEqual((await phone.run('sessions.list',{view:'all'})).sessions.map(s=>s.id),['recent','scheduled']);
  clock.advance(10);await phone.run('sessions.send',{sessionId:'scheduled',messageId:'manual',text:'another report'});
  assert.deepEqual((await phone.run('sessions.list',{view:'all'})).sessions.map(s=>s.id),['scheduled','recent']);
  await waitForEvent(server.app,'scheduled',b=>b.type==='message'&&b.text.includes('another report'));
  clock.advance(10);await phone.run('sessions.send',{sessionId:'recent',messageId:'question',text:script([{question:'Which?',choices:['One','Two']}])});
  const request=await waitForEvent(server.app,'recent',b=>b.type==='approvalRequested');
  assert.ok(request.body.type==='approvalRequested');clock.advance(10);
  await phone.run('approvals.answer',{sessionId:'recent',requestId:request.body.requestId,optionId:'answer',answers:{q1:'One'}});
  assert.equal(server.app.store.getSession('recent')!.lastInteractedAt,clock.now());
 } finally{await server.close();}
});
