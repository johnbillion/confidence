import './dom.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { interactionOrder } from '../src/app/ui/home.tsx';
import type { Session } from '../src/core/protocol.ts';
const session=(id:string,createdAt:number,lastActivityAt:number,lastInteractedAt?:number):Session=>({id,title:id,status:'running',config:{agent:'fake'},createdAt,lastActivityAt,lastSequence:0,...(lastInteractedAt===undefined?{}:{lastInteractedAt})});
test('agent activity never reorders sessions; user interaction does, with stable legacy fallbacks',()=>{
 const old=session('old',1,999,10);const recent=session('recent',2,20,20);
 assert.deepEqual([old,recent].sort(interactionOrder).map(s=>s.id),['recent','old']);
 old.lastActivityAt=9999;assert.deepEqual([old,recent].sort(interactionOrder).map(s=>s.id),['recent','old']);
 old.lastInteractedAt=30;assert.deepEqual([old,recent].sort(interactionOrder).map(s=>s.id),['old','recent']);
 assert.deepEqual([session('a',1,999),session('b',2,3)].sort(interactionOrder).map(s=>s.id),['b','a']);
});
test('pins sort before recent unpinned sessions without changing interaction order within groups',()=>{
 const a={...session('a',1,999,1),pinned:true};const b=session('b',2,9999,9999);const c={...session('c',3,5,5),pinned:true};
 assert.deepEqual([b,a,c].sort(interactionOrder).map(s=>s.id),['c','a','b']);
});
