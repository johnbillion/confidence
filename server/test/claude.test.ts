// The Claude adapter's mapping of SDK messages to turns, fed directly without a Claude process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ClaudeAgent, describeWait } from '../src/agents/claude.ts';
import { readableMcpName, type AgentHost } from '../src/agents/types.ts';
import type { EventBody, Subagent, TurnOutcome, UsageLimitHit } from '../src/generated/protocol.ts';

function fakeHost() {
  const events: EventBody[] = [];
  const ended: { outcome: TurnOutcome; error?: string; usageLimit?: UsageLimitHit }[] = [];
  const background: boolean[] = [];
  const titles: string[] = [];
  const subagents: Subagent[] = [];
  const subagentEvents: [string, EventBody][] = [];
  const host: AgentHost = {
    emit: (body) => void events.push(body),
    requestApproval: () => Promise.reject(new Error('not used')),
    turnEnded: (outcome, error, usageLimit) => void ended.push({ outcome, ...(error ? { error } : {}), ...(usageLimit ? { usageLimit } : {}) }),
    backgroundWork: (active) => void background.push(active),
    titled: (title) => void titles.push(title),
    subagent: (s) => void subagents.push(s),
    subagentEvent: (id, body) => void subagentEvents.push([id, body]),
    exited: () => {},
    log: () => {},
  };
  return { host, events, ended, background, titles, subagents, subagentEvents };
}

const feed = (agent: ClaudeAgent, m: unknown) => (agent as unknown as { handle(m: unknown): void }).handle(m);

const assistant = (id: string, text: string) => ({
  type: 'assistant',
  message: { id, content: [{ type: 'text', text }] },
  parent_tool_use_id: null,
  uuid: `u-${id}`,
  session_id: 'native-1',
});

const result = (subtype = 'success') => ({ type: 'result', subtype, parent_tool_use_id: null, uuid: 'u-result', session_id: 'native-1' });

// Claude can start a turn without a prompt from Confidence, for example when a background task
// it started finishes. The turn must still end, or the session stays running and every later
// message is steered into a turn that never finishes.
test('a turn Claude starts by itself ends on its result', () => {
  const { host, events, ended } = fakeHost();
  const agent = new ClaudeAgent(host);
  feed(agent, assistant('msg_1', 'The background task finished.'));
  feed(agent, result());
  assert.deepEqual(events.map((e) => e.type), ['message']);
  assert.deepEqual(ended, [{ outcome: 'completed' }]);
});

test('every self-started turn ends, and an earlier interrupt does not leak into the next one', async () => {
  const { host, ended } = fakeHost();
  const agent = new ClaudeAgent(host);
  await agent.interrupt();
  feed(agent, result('error_during_execution'));
  feed(agent, assistant('msg_2', 'Woke up again.'));
  feed(agent, result());
  feed(agent, assistant('msg_3', 'And once more.'));
  feed(agent, result('error_max_turns'));
  assert.deepEqual(ended, [{ outcome: 'interrupted' }, { outcome: 'completed' }, { outcome: 'failed', error: 'error_max_turns' }]);
});

const system = (subtype: string, fields: object) => ({ type: 'system', subtype, uuid: 'u-sys', session_id: 'native-1', ...fields });
const inside = (type: 'assistant' | 'user', message: object, agentId = 'sub1') => ({ type, message, parent_tool_use_id: 'call1', agent_id: agentId, uuid: 'u-in', session_id: 'native-1' });

test('how an awaited task ended stays in the chat once, whichever message comes first', () => {
  const { host, events } = fakeHost();
  const agent = new ClaudeAgent(host);
  feed(agent, tasksChanged([{ task_id: 'checks' }, { task_id: 'tests' }, { task_id: 'build' }, { task_id: 'emulator' }, { task_id: 'sub1', task_type: 'local_agent' }]));
  agent.waitFor(['checks', 'tests', 'build', 'sub1']);
  feed(agent, tasksChanged([]));
  feed(agent, system('task_notification', { task_id: 'checks', status: 'completed', summary: '' }));
  feed(agent, system('task_updated', { task_id: 'tests', patch: { status: 'failed' } }));
  feed(agent, system('task_notification', { task_id: 'tests', status: 'failed', summary: '' }));
  feed(agent, system('task_updated', { task_id: 'build', patch: { status: 'killed' } }));
  feed(agent, system('task_notification', { task_id: 'emulator', status: 'completed', summary: '' }));
  feed(agent, system('task_notification', { task_id: 'sub1', status: 'completed', summary: '' }));
  assert.deepEqual(events, [
    { type: 'notice', level: 'info', text: 'Background task finished: checks' },
    { type: 'notice', level: 'error', text: 'Background task failed: tests' },
    { type: 'notice', level: 'info', text: 'Background task stopped: build' },
  ]);
});

test('a subagent is reported from start to end, and what it does stays out of the session', () => {
  const { host, events, subagents, subagentEvents } = fakeHost();
  const agent = new ClaudeAgent(host);
  feed(agent, { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'call1', name: 'Agent', input: { description: 'Check the docs', prompt: 'Read them' } }] }, parent_tool_use_id: null });
  feed(agent, system('task_started', { task_id: 'sub1', tool_use_id: 'call1', task_type: 'local_agent', subagent_type: 'Explore', description: 'Check the docs', is_backgrounded: false, prompt: 'Read them' }));
  feed(agent, system('task_started', { task_id: 'shell', tool_use_id: 'call9', task_type: 'local_bash', description: 'npm test' }));
  feed(agent, inside('user', { content: [{ type: 'text', text: 'Read them' }] }));
  feed(agent, inside('assistant', { id: 'i1', model: 'claude-haiku-5-5', content: [{ type: 'thinking', thinking: '' }, { type: 'tool_use', id: 'read1', name: 'Read', input: { file_path: '/a.md' } }] }));
  feed(agent, inside('user', { content: [{ type: 'tool_result', tool_use_id: 'read1', content: 'text' }] }));
  feed(agent, system('task_updated', { task_id: 'sub1', patch: { is_backgrounded: true } }));
  feed(agent, inside('assistant', { id: 'i2', model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'All good.' }] }));
  feed(agent, inside('assistant', { id: 'i3', content: [{ type: 'text', text: 'From nowhere' }] }, 'unknown'));
  feed(agent, system('task_updated', { task_id: 'sub1', patch: { status: 'completed', end_time: 5 } }));
  feed(agent, system('task_notification', { task_id: 'sub1', tool_use_id: 'call1', status: 'completed', summary: 'All good.' }));

  assert.deepEqual(events.map((e) => e.type === 'toolCall' && e.title), ['Check the docs']);
  assert.deepEqual(subagentEvents.map(([id, b]) => [id, b.type]), [['sub1', 'userMessage'], ['sub1', 'toolCall'], ['sub1', 'toolResult'], ['sub1', 'message']]);
  assert.deepEqual(subagents.map((s) => [s.status, s.background, s.model]), [
    ['running', false, undefined],
    ['running', false, 'claude-haiku-5-5'],
    ['running', true, 'claude-haiku-5-5'],
    ['completed', true, 'claude-haiku-5-5'],
  ]);
  const { startedAt, endedAt, ...last } = subagents.at(-1)!;
  assert.ok(endedAt! >= startedAt);
  assert.deepEqual(last, { id: 'sub1', toolCallId: 'call1', description: 'Check the docs', agentType: 'Explore', model: 'claude-haiku-5-5', background: true, status: 'completed', result: 'All good.' });
});

test('a failed subagent says why, a killed one is stopped, and a resumed one runs again under its first call', () => {
  const { host, subagents, subagentEvents } = fakeHost();
  const agent = new ClaudeAgent(host);
  const start = (id: string, call: string, more = {}) => system('task_started', { task_id: id, tool_use_id: call, task_type: 'local_agent', description: id, is_backgrounded: true, ...more });
  feed(agent, start('sub1', 'call1'));
  feed(agent, system('task_updated', { task_id: 'sub1', patch: { status: 'failed', error: 'Out of tokens' } }));
  feed(agent, system('task_notification', { task_id: 'sub1', status: 'failed', summary: 'Agent failed' }));
  assert.deepEqual([subagents.at(-1)!.status, subagents.at(-1)!.error], ['failed', 'Out of tokens']);

  feed(agent, start('sub1', 'send-message-call'));
  assert.deepEqual([subagents.at(-1)!.status, subagents.at(-1)!.toolCallId, subagents.at(-1)!.error, subagents.at(-1)!.endedAt], ['running', 'call1', undefined, undefined]);

  // Claude doesn't repeat a background subagent's prompt as a message, but does send what it is told later.
  feed(agent, start('sub2', 'call2', { parent_task_id: 'sub1', prompt: 'Look' }));
  feed(agent, inside('user', { content: 'Also look here' }, 'sub2'));
  assert.deepEqual(subagentEvents.map(([id, b]) => [id, b.type === 'userMessage' && b.text]), [['sub2', 'Look'], ['sub2', 'Also look here']]);
  feed(agent, system('task_updated', { task_id: 'sub2', patch: { status: 'killed' } }));
  assert.deepEqual([subagents.at(-1)!.status, subagents.at(-1)!.parentId], ['stopped', 'sub1']);
});

// Claude reports a turn refused for usage as a successful result with is_error set.
const limitedResult = (text: string) => ({ ...result(), is_error: true, result: text });

test('a turn refused for usage fails with the window Claude named and when it resets', () => {
  const { host, ended } = fakeHost();
  const agent = new ClaudeAgent(host);
  feed(agent, { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day_opus', resetsAt: 1766534400 }, uuid: 'u-rl', session_id: 'native-1' });
  feed(agent, { ...assistant('msg_1', "You've hit your limit"), error: 'rate_limit' });
  feed(agent, limitedResult("You've hit your limit · resets Monday"));
  assert.deepEqual(ended, [{ outcome: 'failed', error: "You've hit your limit · resets Monday", usageLimit: { period: 'weekly', label: 'Opus', resetsAt: 1766534400000 } }]);

  // The next turn starts clean.
  feed(agent, assistant('msg_2', 'Done.'));
  feed(agent, result());
  assert.deepEqual(ended.at(-1), { outcome: 'completed' });
});

test('a usage refusal Claude gives no window for still counts as a usage limit', () => {
  const { host, ended } = fakeHost();
  const agent = new ClaudeAgent(host);
  feed(agent, { ...assistant('msg_1', 'Limit reached'), error: 'rate_limit' });
  feed(agent, limitedResult(''));
  assert.deepEqual(ended, [{ outcome: 'failed', error: 'Usage limit reached', usageLimit: {} }]);
});

test('a rejected rate limit that Claude gets past with extra usage does not fail the turn', () => {
  const { host, ended } = fakeHost();
  const agent = new ClaudeAgent(host);
  feed(agent, { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1 }, uuid: 'u-rl', session_id: 'native-1' });
  feed(agent, assistant('msg_1', 'Done.'));
  feed(agent, result());
  assert.deepEqual(ended, [{ outcome: 'completed' }]);
});

const tasksChanged = (tasks: { task_id: string; ambient?: boolean; task_type?: string }[]) => ({
  type: 'system',
  subtype: 'background_tasks_changed',
  tasks: tasks.map((t) => ({ task_type: 'local_bash', description: t.task_id, ...t })),
  uuid: 'u-tasks',
  session_id: 'native-1',
});

// A live task alone is not waiting: the agent may have left an emulator or a dev server running.
test('a running task does not count as background work until the agent waits on it', () => {
  const { host, background } = fakeHost();
  const agent = new ClaudeAgent(host);
  feed(agent, tasksChanged([{ task_id: 'emulator' }, { task_id: 'checks' }]));
  assert.deepEqual(background, []);
  assert.equal(agent.waitFor(['checks']).isError, undefined);
  assert.deepEqual(background, [true]);
  feed(agent, tasksChanged([{ task_id: 'emulator' }]));
  assert.deepEqual(background, [true, false]);
});

test('background work lasts until every awaited task ends', () => {
  const { host, background } = fakeHost();
  const agent = new ClaudeAgent(host);
  feed(agent, tasksChanged([{ task_id: 'build' }, { task_id: 'tests' }]));
  agent.waitFor(['build', 'tests']);
  feed(agent, tasksChanged([{ task_id: 'tests' }]));
  assert.deepEqual(background, [true]);
  feed(agent, tasksChanged([]));
  assert.deepEqual(background, [true, false]);
});

test('a background subagent counts as background work without the agent waiting on it', () => {
  const { host, background } = fakeHost();
  const agent = new ClaudeAgent(host);
  feed(agent, tasksChanged([{ task_id: 'dev-server' }, { task_id: 'a1', task_type: 'local_agent' }, { task_id: 'a2', task_type: 'local_agent' }]));
  assert.deepEqual(background, [true]);
  feed(agent, tasksChanged([{ task_id: 'dev-server' }, { task_id: 'a2', task_type: 'local_agent' }]));
  assert.deepEqual(background, [true, true], 'reported again, since the count shown changed');
  feed(agent, tasksChanged([{ task_id: 'dev-server' }]));
  assert.deepEqual(background, [true, true, false]);
});

test('waiting on an ambient or unknown task is refused, listing the running ones', () => {
  const { host, background } = fakeHost();
  const agent = new ClaudeAgent(host);
  feed(agent, tasksChanged([{ task_id: 'watch', ambient: true }, { task_id: 'checks' }]));
  const r = agent.waitFor(['watch', 'nope']);
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /watch, nope.*checks/);
  assert.deepEqual(background, []);
});

test('waiting only on finished tasks says so, without an error or marking the session as waiting', () => {
  const { host, background } = fakeHost();
  const agent = new ClaudeAgent(host);
  feed(agent, tasksChanged([{ task_id: 'build' }, { task_id: 'tests' }]));
  feed(agent, tasksChanged([{ task_id: 'tests' }]));
  feed(agent, tasksChanged([]));
  const r = agent.waitFor(['build', 'tests']);
  assert.equal(r.isError, undefined);
  assert.equal(r.content[0].text, 'Already finished: build, tests.');
  assert.deepEqual(background, []);
});

test('a wait on running and finished tasks waits on the running ones and reports the rest', () => {
  const { host, background } = fakeHost();
  const agent = new ClaudeAgent(host);
  feed(agent, tasksChanged([{ task_id: 'build' }, { task_id: 'tests' }]));
  feed(agent, tasksChanged([{ task_id: 'tests' }]));
  const r = agent.waitFor(['build', 'tests']);
  assert.equal(r.isError, undefined);
  assert.equal(r.content[0].text, 'Waiting on tests. Already finished: build.');
  feed(agent, tasksChanged([]));
  assert.deepEqual(background, [true, false]);
});

test('an unknown task is still an error, but the running ones with it are waited on', () => {
  const { host, background } = fakeHost();
  const agent = new ClaudeAgent(host);
  feed(agent, tasksChanged([{ task_id: 'tests' }]));
  const r = agent.waitFor(['tests', 'nope']);
  assert.equal(r.isError, true);
  assert.equal(r.content[0].text, 'Waiting on tests. Not running background tasks: nope. Running: tests (tests).');
  assert.deepEqual(background, [true]);
});

test('a finished task that is resumed can be waited on again', () => {
  const { host, background } = fakeHost();
  const agent = new ClaudeAgent(host);
  feed(agent, tasksChanged([{ task_id: 'build' }]));
  feed(agent, tasksChanged([]));
  feed(agent, tasksChanged([{ task_id: 'build' }]));
  assert.equal(agent.waitFor(['build']).content[0].text, 'Waiting on build.');
  assert.deepEqual(background, [true]);
});

test("Claude's generated title is passed on once it appears, but not the prompt the summary falls back to", async () => {
  const { host, titles } = fakeHost();
  const agent = new ClaudeAgent(host);
  Object.assign(agent, { cwd: '/code/x', titleWaits: [0, 1, 1] });
  // The SDK reports Claude's ai-title as customTitle.
  const infos = [
    { sessionId: 'native-1', summary: 'and the logout one', firstPrompt: 'fix the bug please', lastModified: 1 },
    { sessionId: 'native-1', summary: 'Fix the login bug', customTitle: 'Fix the login bug', firstPrompt: 'fix the bug please', lastModified: 2 },
  ];
  agent.sessionInfo = async () => infos.shift() ?? infos[0];
  feed(agent, assistant('msg_1', 'Fixed.'));
  feed(agent, result());
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(titles, ['Fix the login bug']);
  // Once titled, later turns don't look again.
  feed(agent, result());
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(titles, ['Fix the login bug']);
});

test('no title is passed on while the session has none', async () => {
  const { host, titles } = fakeHost();
  const agent = new ClaudeAgent(host);
  Object.assign(agent, { cwd: '/code/x', titleWaits: [0] });
  agent.sessionInfo = async () => ({ sessionId: 'native-1', summary: 'hi', firstPrompt: 'hi', lastModified: 1 });
  feed(agent, assistant('msg_1', 'Hi.'));
  feed(agent, result());
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(titles, []);
});

test('readableMcpName shows the server and tool with spaces, and leaves other tools alone', () => {
  assert.equal(readableMcpName('mcp__confidence_session__wait_for_tasks'), 'confidence session: wait for tasks');
  assert.equal(readableMcpName('mcp__github__create_issue'), 'github: create issue');
  assert.equal(readableMcpName('Bash'), null);
  assert.equal(readableMcpName('mcp__broken'), null);
});

test("an MCP tool call's card takes no title from its input, so it shows the tool's name", () => {
  const { host, events } = fakeHost();
  const agent = new ClaudeAgent(host);
  const tool = (id: string, name: string, input: Record<string, unknown>) => ({
    type: 'assistant',
    message: { id: `msg_${id}`, content: [{ type: 'tool_use', id, name, input }] },
    parent_tool_use_id: null,
    uuid: `u-${id}`,
    session_id: 'native-1',
  });
  feed(agent, tool('t1', 'mcp__web__fetch', { url: 'https://example.com' }));
  feed(agent, tool('t2', 'WebFetch', { url: 'https://example.com' }));
  feed(agent, tool('t3', 'Read', { file_path: '/nowhere/a.ts' }));
  const calls = events.filter((e) => e.type === 'toolCall');
  assert.deepEqual(calls.map((e) => [e.name, e.title]), [['mcp__web__fetch', undefined], ['WebFetch', 'https://example.com'], ['Read', 'Read /nowhere/a.ts']]);
});

test("the approval for another server's MCP tool names it readably", async () => {
  const { host } = fakeHost();
  const titles: string[] = [];
  host.requestApproval = async (r) => {
    titles.push(r.title);
    return { optionId: 'deny' };
  };
  const agent = new ClaudeAgent(host);
  await (agent as unknown as { canUseTool(n: string, i: object, s: unknown): Promise<unknown> }).canUseTool('mcp__github__create_issue', { title: 'x' }, []);
  assert.deepEqual(titles, ['Use github: create issue?']);
});

test('WebSearch cards use query, mode and structured linked results',()=>{
 const {host,events}=fakeHost();const agent=new ClaudeAgent(host);
 feed(agent,{type:'assistant',message:{id:'search-message',content:[{type:'tool_use',id:'search',name:'WebSearch',input:{query:'Preact hooks',allowed_domains:['preactjs.com']}}]},parent_tool_use_id:null});
 feed(agent,{type:'user',message:{content:[{type:'tool_result',tool_use_id:'search',content:'Links: [{"title":"Hooks","url":"https://preactjs.com/guide/v10/hooks/"}]\n**Use hooks.**'}]},parent_tool_use_id:null});
 const call=events.find(e=>e.type==='toolCall');assert.ok(call?.type==='toolCall');assert.equal(call.title,'Preact hooks');assert.equal(call.searchMode,'Only preactjs.com');
 const result=events.find(e=>e.type==='toolResult');assert.ok(result?.type==='toolResult');assert.equal(result.searchResults?.[0]?.title,'Hooks');assert.equal(result.output,'**Use hooks.**');
});

test('CI waits downgrade to background when checks finish, then idle', () => {
  const { host } = fakeHost();
  const changes: unknown[] = [];
  host.backgroundWork = (active, reason) => { changes.push([active, reason]); };
  const agent = new ClaudeAgent(host);
  feed(agent, tasksChanged([{ task_id: 'checks' }, { task_id: 'build' }]));
  agent.waitFor(['build']);
  agent.waitFor(['checks'], 'ci');
  feed(agent, tasksChanged([{ task_id: 'build' }]));
  feed(agent, tasksChanged([]));
  assert.deepEqual(changes, [[true, undefined], [true, 'ci'], [true, undefined], [false, undefined]]);
});

test('background work is named by its reasons and the number of live subagents', () => {
  const { host } = fakeHost();
  const changes: unknown[] = [];
  host.backgroundWork = (_active, reason, waitingFor) => { changes.push(reason ?? waitingFor); };
  const agent = new ClaudeAgent(host);
  const a1 = { task_id: 'a1', task_type: 'local_agent' };
  const a2 = { task_id: 'a2', task_type: 'local_agent' };
  const tests = { task_id: 'tests' };
  const checks = { task_id: 'checks' };
  feed(agent, tasksChanged([a1, a2, tests, checks]));
  agent.waitFor(['a1']); // already counted as a subagent
  agent.waitFor(['tests'], 'test');
  agent.waitFor(['checks'], 'ci');
  feed(agent, tasksChanged([a1, a2, tests]));
  feed(agent, tasksChanged([a2, tests]));
  feed(agent, tasksChanged([tests]));
  feed(agent, tasksChanged([]));
  assert.deepEqual(changes, ['2 subagents', 'tests and 2 subagents', 'ci', 'tests and 2 subagents', 'tests and a subagent', 'tests', undefined]);
});

test('describeWait lists known work first and leaves wholly unknown work unnamed', () => {
  assert.equal(describeWait([undefined], 0), undefined);
  assert.equal(describeWait(['build'], 0), 'a build');
  assert.equal(describeWait(['build', 'build', 'test', 'test'], 0), '2 builds and tests');
  assert.equal(describeWait(['test', 'build', undefined], 3), 'a build, tests, 3 subagents and other work');
});
