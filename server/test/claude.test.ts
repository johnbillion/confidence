// The Claude adapter's mapping of SDK messages to turns, fed directly without a Claude process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ClaudeAgent, describeWait } from '../src/agents/claude.ts';
import { readableMcpName, type AgentHost } from '../src/agents/types.ts';
import type { EventBody, TurnOutcome, UsageLimitHit } from '../src/generated/protocol.ts';

function fakeHost() {
  const events: EventBody[] = [];
  const ended: { outcome: TurnOutcome; error?: string; usageLimit?: UsageLimitHit }[] = [];
  const background: boolean[] = [];
  const titles: string[] = [];
  const host: AgentHost = {
    emit: (body) => void events.push(body),
    requestApproval: () => Promise.reject(new Error('not used')),
    turnEnded: (outcome, error, usageLimit) => void ended.push({ outcome, ...(error ? { error } : {}), ...(usageLimit ? { usageLimit } : {}) }),
    backgroundWork: (active) => void background.push(active),
    titled: (title) => void titles.push(title),
    exited: () => {},
    log: () => {},
  };
  return { host, events, ended, background, titles };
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
