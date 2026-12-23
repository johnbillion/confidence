import {test} from 'node:test';import assert from 'node:assert/strict';
import {startServer,turnEnded,waitForEvent} from './helpers.ts';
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
