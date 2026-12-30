// The app's main flows. Scrolling isn't covered: happy-dom has no layout.
import { fireEvent, screen, within } from './ui.tsx';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Network } from '../src/core/platform.ts';
import { operations, PROTOCOL_VERSION, type OperationName, type ScheduleInput } from '../src/core/protocol.ts';
import { sessionLinkText } from '../src/core/links.ts';
import { screenPath } from '../src/app/ui/context.ts';
import { openLink } from '../src/app/native.ts';
import { browserRouter } from '../src/app/ui/app.tsx';
import { afterTitle } from '../src/app/ui/home.tsx';
import { absent, allTestIds, byTestId, eventually, gone, run, settle, type, type Launched } from './ui.tsx';

async function home(t: Launched) {
  await eventually(() => byTestId('new-session'));
  void t;
}

async function startSession(prompt: string) {
  await eventually(() => byTestId('new-session'));
  fireEvent.click(byTestId('new-session'));
  await eventually(() => byTestId('message-input'));
  type('message-input', prompt);
  fireEvent.click(byTestId('send'));
}

const back = () => fireEvent.click(byTestId('back'));
const noProjectRow = () => eventually(() => screen.getAllByTestId('project-row').find((r) => r.textContent?.includes('No project')) ?? assert.fail('no row'));
const said = (text: string) => eventually(() => screen.getByText(`You said: ${text}`));

async function settleOne(t: Launched, prompt: string) {
  await startSession(prompt);
  await said(prompt);
  fireEvent.click(byTestId('session-menu'));
  fireEvent.click(byTestId('settle'));
  await eventually(() => byTestId('open-settled'));
  // The settle is only sent once the row has collapsed.
  await eventually(() => gone('session-swipe'));
  await eventually(() => assert.equal([...t.server.sessions.values()][0]?.status, 'settled'));
}

/** A drag by mouse, from the left edge to `dx` pixels across. */
function swipe(el: HTMLElement, dx: number) {
  fireEvent.pointerDown(el, { button: 0, pointerId: 1, clientX: 200, clientY: 10 });
  for (let i = 1; i <= 10; i++) fireEvent.pointerMove(el, { pointerId: 1, clientX: 200 + (dx * i) / 10, clientY: 10 });
  fireEvent.pointerUp(el, { pointerId: 1, clientX: 200 + dx, clientY: 10 });
}

await run('the app pairs itself with the server that served it', async (t) => {
  await home(t);
  assert.deepEqual(
    t.hub.state.servers.map((s) => [s.key, s.url]),
    [['fake', 'https://box.tail1234.ts.net']],
  );
});

await run('start a session offline, then reconnect', async (t) => {
  // Paired earlier; offline now.
  await home(t);
  t.network.set(Network.offline);
  await settle();
  await startSession('hello from the train');
  await eventually(() => assert.equal(byTestId('user-message').textContent, 'hello from the train'));
  assert.equal(byTestId('message-status').textContent, 'Queued');
  await eventually(() => screen.getByText(/No network/), 4_000);
  // Starting a session is a create: it can be deleted later, so there is no Undo.
  gone('undo');
  const sentBefore = t.server.received.length;

  t.network.set(Network.online);
  await said('hello from the train');
  await eventually(() => gone('message-status'));
  const changes = t.server.ran.slice(sentBefore).map((c) => c.op).filter((op) => op.startsWith('sessions.') && operations[op as OperationName]?.kind !== 'read');
  assert.deepEqual(changes, ['sessions.create']);
});

await run('an unsent new session is kept as a draft', async (t) => {
  await home(t);
  fireEvent.click(byTestId('new-session'));
  type('message-input', 'half a thought');
  back();
  await eventually(() => screen.getAllByText(/Draft/)[0]!);
  fireEvent.click(screen.getByText('half a thought'));
  await eventually(() => assert.equal((byTestId('message-input') as HTMLTextAreaElement).value, 'half a thought'));
  fireEvent.click(byTestId('send'));
  await said('half a thought');
  back();
  await eventually(() => screen.getByText(/Unsettled/));
  absent(screen.queryByText(/Draft/), 'Draft');
  assert.equal(t.server.sessions.size, 1);
});

await run('shared text opens an unsent draft and can be edited before starting', async (t) => {
  await home(t);
  const text = 'Read https://example.com/?a=1&b=2\nThen explain + # details';
  openLink(`confidence://new?text=${encodeURIComponent(text)}`, {
    pair: () => {}, openSession: () => {},
    newSession: (initialText) => t.router.open(screenPath({ name: 'newSession', draftId: 'share-draft', initialText })),
  });
  await eventually(() => assert.equal((byTestId('message-input') as HTMLTextAreaElement).value, text));
  assert.equal(t.server.sessions.size, 0);
  await eventually(() => assert.equal(t.hub.state.servers[0]?.sessionDrafts.get('share-draft')?.text, text));
  back();
  await eventually(() => screen.getByText(/Read https:/));
  assert.equal(byTestId('session-preview').textContent, 'Then explain + # details');
  fireEvent.click(screen.getByText(/Read https:/));
  await eventually(() => assert.equal((byTestId('message-input') as HTMLTextAreaElement).value, text));
  type('message-input', 'Edited shared text');
  fireEvent.click(byTestId('send'));
  await said('Edited shared text');
  assert.equal(t.server.sessions.size, 1);
});

await run('an unsent message is put back', async () => {
  await startSession('first');
  await said('first');
  type('message-input', 'second, not sent');
  back();
  await eventually(() => byTestId('session-row'));
  fireEvent.click(byTestId('session-row').querySelector('.session-row-main')!);
  await said('first');
  assert.equal((byTestId('message-input') as HTMLTextAreaElement).value, 'second, not sent');
});

await run('an attached file is kept in the draft and sent with the message', async (t) => {
  await startSession('first');
  await said('first');
  const input = byTestId('file-input') as HTMLInputElement;
  const file = new File(['hello'], 'notes.txt', { type: 'text/plain' });
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  fireEvent.change(input);
  await eventually(() => byTestId('draft-attachment'));
  back();
  await eventually(() => byTestId('session-row'));
  fireEvent.click(byTestId('session-row').querySelector('.session-row-main')!);
  await eventually(() => byTestId('draft-attachment'));
  const send = byTestId('send') as HTMLButtonElement;
  assert.equal(send.disabled, false);
  fireEvent.click(send);
  await eventually(() => byTestId('message-attachment'));
  gone('draft-attachment');
  const send2 = await eventually(() => t.server.received.findLast((c) => c.op === 'sessions.send') ?? assert.fail('not sent'));
  const sent = send2.input as { attachments: { data: string }[] };
  assert.equal(Buffer.from(sent.attachments[0]!.data, 'base64').toString(), 'hello');
});

await run('a server with a newer API version shows a warning', async (t) => {
  t.server.protocol = PROTOCOL_VERSION + 1;
  await home(t);
  await eventually(() => byTestId('version-banner'));
});

await run('a server with the same API version shows no warning', async (t) => {
  await home(t);
  await eventually(() => assert.ok(t.hub.isConnected('fake')));
  await settle();
  gone('version-banner');
});

await run('answer an approval', async (t) => {
  await startSession('approve: rm -rf build');
  await eventually(() => byTestId('option-allow'));
  screen.getByText('rm -rf build');
  fireEvent.click(byTestId('option-allow'));
  await eventually(() => screen.getByText('Approved'));
  await eventually(() => screen.getByText('Answered: Allow'));
  assert.ok(t.server.ran.some((c) => c.op === 'approvals.answer' && JSON.stringify(c.input).includes('"allow"')));
});

await run('several questions are shown one at a time, and one takes more than one choice', async (t) => {
  await startSession('hi');
  await said('hi');
  const sessionId = [...t.server.sessions.keys()][0]!;
  t.server.emit(sessionId, {
    type: 'approvalRequested',
    requestId: 'q-1',
    kind: 'question',
    title: 'The agent has some questions',
    options: [
      { id: 'answer', label: 'Send', kind: 'allow' },
      { id: 'skip', label: 'Skip', kind: 'deny' },
    ],
    questions: [
      { id: 'db', prompt: 'Which database?', header: 'Database', choices: ['SQLite', 'Postgres'] },
      { id: 'features', prompt: 'Which features?', header: 'Features', choices: ['Search', 'Export', 'Sync'], multiSelect: true },
    ],
  });
  await eventually(() => screen.getByText('1 of 2'));
  screen.getByText('Which database?');
  fireEvent.click(byTestId('choice-db-SQLite'));
  // Picking the only choice moves on to the next question.
  await eventually(() => screen.getByText('2 of 2'));
  screen.getByText('Which features?');
  // Send stays off until every question has an answer.
  assert.ok((byTestId('option-answer') as HTMLButtonElement).disabled);
  fireEvent.click(byTestId('choice-features-Sync'));
  fireEvent.click(byTestId('choice-features-Search'));
  fireEvent.click(byTestId('choice-features-Sync'));
  fireEvent.click(byTestId('choice-features-Search'));
  await eventually(() => assert.ok((byTestId('option-answer') as HTMLButtonElement).disabled));
  fireEvent.click(byTestId('choice-features-Sync'));
  fireEvent.click(byTestId('choice-features-Search'));
  await eventually(() => assert.ok(!(byTestId('option-answer') as HTMLButtonElement).disabled));
  fireEvent.click(byTestId('option-answer'));
  const answer = await eventually(() => t.server.ran.find((c) => c.op === 'approvals.answer') ?? assert.fail('not answered'));
  const answers = (answer.input as { answers: Record<string, string> }).answers;
  assert.equal(answers.db, 'SQLite');
  assert.equal(answers.features, 'Search, Sync');
});

await run('settle a session', async (t) => {
  await startSession('tidy up');
  await said('tidy up');
  fireEvent.click(byTestId('session-menu'));
  fireEvent.click(byTestId('settle'));
  await eventually(() => assert.equal([...t.server.sessions.values()][0]!.status, 'settled'));
  await eventually(() => byTestId('new-session'));
  gone('session-menu');
});

await run("new session from a session's menu keeps its project", async () => {
  await startSession('first one');
  await said('first one');
  fireEvent.click(byTestId('session-menu'));
  fireEvent.click(byTestId('new-session-here'));
  await eventually(() => byTestId('project-picker'));
  assert.equal(byTestId('project-picker').textContent, 'No project');
  assert.equal((byTestId('message-input') as HTMLTextAreaElement).value, '');
});

await run('replies are rendered as Markdown', async (t) => {
  await startSession('format it');
  await said('format it');
  const id = [...t.server.sessions.keys()][0]!;
  t.server.emit(id, { type: 'message', itemId: 'md', text: '# Title\n\nSome **bold** and `code`.\n\n- first\n- second\n\n```\nval x = 1\n```' });
  await eventually(() => screen.getByText('Title'));
  const md = allTestIds('assistant-message').at(-1)!;
  // Chat headings are smaller tags, styled by level.
  assert.equal(md.querySelector('.md-h1')?.textContent, 'Title');
  assert.equal(md.querySelector('strong')?.textContent, 'bold');
  assert.equal(md.querySelector('p code')?.textContent, 'code');
  assert.deepEqual([...md.querySelectorAll('li')].map((li) => li.textContent), ['first', 'second']);
  assert.equal(md.querySelector('pre')?.textContent?.trim(), 'val x = 1');
  assert.ok(!md.textContent!.includes('**'));
});

await run('plain URLs are links in every kind of chat text', async (t) => {
  await startSession('see https://example.com/in');
  await eventually(() => assert.equal(allTestIds('assistant-message').length, 1));
  const id = [...t.server.sessions.keys()][0]!;
  t.server.emit(id, { type: 'message', itemId: 'm', text: 'Run `curl https://example.com/code`\n\n```\nopen https://example.com/block\n```' });
  t.server.emit(id, { type: 'reasoning', itemId: 'r', text: 'Reading https://example.com/think' });
  t.server.emit(id, { type: 'toolCall', itemId: 'tool', name: 'Bash', title: 'Fetch' });
  t.server.emit(id, { type: 'toolResult', itemId: 'tool', output: 'Saved to https://example.com/out.', isError: false });
  const hrefs = () => [...document.querySelectorAll('a')].map((a) => a.getAttribute('href'));
  await eventually(() => assert.ok(hrefs().includes('https://example.com/out')));
  for (const url of ['in', 'code', 'think'].map((p) => `https://example.com/${p}`)) assert.ok(hrefs().includes(url), url);
  assert.ok(!hrefs().includes('https://example.com/block'));
  assert.equal(byTestId('user-message').querySelector('a')?.getAttribute('target'), '_blank');
});

await run("a message's copy button copies its text", async () => {
  await startSession('copy me');
  await said('copy me');
  fireEvent.click(allTestIds('copy-message')[1]!);
  await eventually(async () => assert.equal(await navigator.clipboard.readText(), 'You said: copy me'));
});

await run('a session link opens the session', async (t) => {
  await startSession('link to me');
  await said('link to me');
  fireEvent.click(byTestId('session-menu'));
  fireEvent.click(byTestId('copy-link'));
  const id = [...t.server.sessions.keys()][0]!;
  const link = await eventually(async () => {
    const text = await navigator.clipboard.readText();
    assert.ok(text.startsWith('confidence://session?'));
    return text;
  });
  assert.equal(link, sessionLinkText({ serverId: 'fake', sessionId: id }));
  back();
  await eventually(() => byTestId('new-session'));

  // Pasted anywhere but a text box, it opens the session.
  const paste = new Event('paste', { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown };
  paste.clipboardData = { getData: () => link };
  document.body.dispatchEvent(paste);
  await said('link to me');
  byTestId('message-input');
});

await run('a session address opens the session', async (t) => {
  await startSession('address me');
  await said('address me');
  const id = [...t.server.sessions.keys()][0]!;
  back();
  await eventually(() => byTestId('new-session'));
  t.router.open(`/session/fake/${id}`);
  await said('address me');
  // Back goes to Home.
  back();
  await eventually(() => byTestId('new-session'));
});

const address = () => location.pathname + location.search + location.hash;

test('an old hash address is replaced with its path', () => {
  history.replaceState(null, '', '/#/session/fake/s%201');
  browserRouter();
  assert.equal(address(), '/session/fake/s%201');
  history.replaceState(null, '', '/#/new?project=p1');
  browserRouter();
  assert.equal(address(), '/new?project=p1');
  history.replaceState(null, '', '/');
});

await run('an old hash address opens its screen', async () => {
  assert.equal(address(), '/settings');
  await eventually(() => byTestId('open-undo-history'));
}, { browserHistory: true, path: '/#/settings' });

await run('a setting shows the note the server gives it, such as whether push is set up', async () => {
  await eventually(() => byTestId('open-settings'));
  fireEvent.click(byTestId('open-settings'));
  const note = await eventually(() => byTestId('note-push.enabled'));
  assert.match(note.textContent ?? '', /confidence push-key/);
});

await run('screens are in the browser history, and Back and Forward follow it', async () => {
  await eventually(() => byTestId('new-session'));
  fireEvent.click(byTestId('open-settings'));
  await eventually(() => byTestId('open-undo-history'));
  assert.equal(address(), '/settings');
  fireEvent.click(byTestId('open-undo-history'));
  await eventually(() => assert.equal(address(), '/undo'));
  history.back();
  await eventually(() => byTestId('open-undo-history'));
  assert.equal(address(), '/settings');
  history.back();
  await eventually(() => byTestId('new-session'));
  assert.equal(address(), '/');
  history.forward();
  await eventually(() => byTestId('open-undo-history'));
  // The app's own Back button goes back in the history too.
  back();
  await eventually(() => byTestId('new-session'));
  assert.equal(address(), '/');
}, { browserHistory: true });

await run("a project's icon shows next to its name", async (t) => {
  // A 1×1 PNG.
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
  t.server.projects.set('p-icon', { id: 'p-icon', name: 'Iconic', path: '/code/iconic', kind: 'project', createdAt: 1, icon: { hash: 'h1', mimeType: 'image/png' } });
  t.server.iconData.set('p-icon', png);
  await eventually(() => screen.getByText('Iconic'));
  const icon = await eventually(() => byTestId('project-icon'));
  // An icon with transparent parts would show the letter through it.
  assert.equal(icon.closest('.project-badge')?.textContent, '');
  assert.equal(t.server.ran.filter((c) => c.op === 'projects.icon').length, 1);
});

await run('swipe a session to settle it', async (t) => {
  await startSession('swipe me');
  await said('swipe me');
  back();
  await eventually(() => byTestId('session-swipe'));

  swipe(byTestId('session-swipe'), -300);
  await settle(300);
  assert.ok(t.server.ran.every((c) => c.op !== 'sessions.settle'));

  swipe(byTestId('session-swipe'), 300);
  await eventually(() => gone('session-swipe'));
  await eventually(() => assert.equal([...t.server.sessions.values()][0]!.status, 'settled'));
});

await run('undoing a swiped settle brings the row back without settling again', async (t) => {
  await startSession('swipe and undo');
  await said('swipe and undo');
  back();
  await eventually(() => byTestId('session-swipe'));
  swipe(byTestId('session-swipe'), 300);
  await eventually(() => byTestId('undo'));
  fireEvent.click(byTestId('undo'));
  await eventually(() => assert.notEqual([...t.server.sessions.values()][0]!.status, 'settled'));
  t.server.announceChanged('sessions');
  await eventually(() => screen.getByText('swipe and undo'));
  // A restored swipe state would settle it again a moment later.
  await settle(1_000);
  assert.equal(t.server.ran.filter((c) => c.op === 'sessions.settle').length, 1);
  absent(screen.queryByText('Settled', { selector: ':not(.filter-chip-label)' }), 'Settled');
});

/** Starts a session whose agent stops to ask for approval, so it is still mid-turn, then goes back to the list. */
async function workingSession(t: Launched, prompt: string) {
  await startSession(`approve: ${prompt}`);
  await eventually(() => byTestId('option-allow'));
  await eventually(() => assert.equal([...t.server.sessions.values()][0]!.status, 'waiting'));
  t.server.announceChanged('sessions');
}

const settledOnServer = (t: Launched) => t.server.ran.filter((c) => c.op === 'sessions.settle').length;

await run('settling a working session from its menu asks first', async (t) => {
  await workingSession(t, 'ls');
  await eventually(() => assert.equal(t.hub.state.servers[0]!.sessions[0]?.status, 'waiting'));
  fireEvent.click(byTestId('session-menu'));
  fireEvent.click(byTestId('settle'));
  await eventually(() => screen.getByText('The agent is waiting for your answer. Settling the session stops it.'));
  fireEvent.click(byTestId('settle-confirm-no'));
  await eventually(() => gone('settle-confirm'));
  await settle(300);
  assert.equal(settledOnServer(t), 0);
  byTestId('session-menu');

  // A native modal dialog: Escape fires `cancel`, which dismisses it like Cancel.
  fireEvent.click(byTestId('session-menu'));
  fireEvent.click(byTestId('settle'));
  const dialog = await eventually(() => byTestId('settle-confirm') as HTMLDialogElement);
  assert.equal(dialog.tagName, 'DIALOG');
  assert.ok(dialog.open);
  fireEvent(dialog, new Event('cancel', { cancelable: true }));
  await eventually(() => gone('settle-confirm'));
  await settle(300);
  assert.equal(settledOnServer(t), 0);

  fireEvent.click(byTestId('session-menu'));
  fireEvent.click(byTestId('settle'));
  await eventually(() => byTestId('settle-confirm-yes'));
  fireEvent.click(byTestId('settle-confirm-yes'));
  await eventually(() => assert.equal([...t.server.sessions.values()][0]!.status, 'settled'));
});

await run("settling a working session from a row's menu asks first", async (t) => {
  await workingSession(t, 'ls');
  back();
  await eventually(() => assert.equal(t.hub.state.servers[0]!.sessions[0]?.status, 'waiting'));
  await eventually(() => byTestId('row-menu'));
  fireEvent.click(byTestId('row-menu'));
  fireEvent.click(byTestId('settle'));
  await eventually(() => byTestId('settle-confirm'));
  fireEvent.click(byTestId('settle-confirm-no'));
  await eventually(() => gone('settle-confirm'));
  await settle(300);
  assert.equal(settledOnServer(t), 0);

  // Right-clicking the row opens the same menu.
  fireEvent.contextMenu(byTestId('session-row'));
  const menu = await eventually(() => within(byTestId('context-menu')));
  assert.deepEqual(menu.getAllByRole('menuitem').filter((i) => !i.querySelector('svg')).map((i) => i.textContent), []);
  assert.ok(menu.getByTestId('delete').classList.contains('danger'));
  fireEvent.click(menu.getByTestId('settle'));
  await eventually(() => byTestId('settle-confirm-yes'));
  fireEvent.click(byTestId('settle-confirm-yes'));
  await eventually(() => assert.equal([...t.server.sessions.values()][0]!.status, 'settled'));
});

await run('swiping a working session to settle it asks first', async (t) => {
  await workingSession(t, 'ls');
  back();
  await eventually(() => assert.equal(t.hub.state.servers[0]!.sessions[0]?.status, 'waiting'));
  await eventually(() => byTestId('session-swipe'));
  swipe(byTestId('session-swipe'), 300);
  await eventually(() => byTestId('settle-confirm'));
  fireEvent.click(byTestId('settle-confirm-no'));
  await eventually(() => gone('settle-confirm'));
  await settle(300);
  assert.equal(settledOnServer(t), 0);
  byTestId('session-swipe');

  swipe(byTestId('session-swipe'), 300);
  await eventually(() => byTestId('settle-confirm-yes'));
  fireEvent.click(byTestId('settle-confirm-yes'));
  await eventually(() => gone('session-swipe'));
  await eventually(() => assert.equal([...t.server.sessions.values()][0]!.status, 'settled'));
});

await run('unsettle a settled session from its menu', async (t) => {
  await settleOne(t, 'menu unsettle');
  fireEvent.click(byTestId('open-settled'));
  fireEvent.click(screen.getByText('menu unsettle'));
  await eventually(() => byTestId('session-menu'));
  fireEvent.click(byTestId('session-menu'));
  gone('settle');
  fireEvent.click(byTestId('unsettle'));
  await eventually(() => assert.notEqual([...t.server.sessions.values()][0]!.status, 'settled'));
  byTestId('session-menu');
});

await run('swipe a settled session to unsettle it', async (t) => {
  await settleOne(t, 'swipe unsettle');
  fireEvent.click(byTestId('open-settled'));
  await eventually(() => byTestId('session-swipe'));
  swipe(byTestId('session-swipe'), 300);
  await eventually(() => gone('session-swipe'));
  await eventually(() => assert.notEqual([...t.server.sessions.values()][0]!.status, 'settled'));
});

await run('swipe a settled session to delete it', async (t) => {
  await settleOne(t, 'swipe delete');
  fireEvent.click(byTestId('open-settled'));
  await eventually(() => byTestId('session-swipe'));
  swipe(byTestId('session-swipe'), -300);
  await eventually(() => gone('session-swipe'));
  await eventually(() => assert.notEqual([...t.server.sessions.values()][0]!.trashedAt, undefined));
});

await run('the menu beside Send sends the message in a fork', async (t) => {
  await startSession('before the fork');
  await said('before the fork');
  type('message-input', 'after the fork');
  fireEvent.click(byTestId('send-more'));
  assert.equal((byTestId('send-queue') as HTMLButtonElement).disabled, true);
  fireEvent.click(byTestId('send-fork'));
  await said('after the fork');
  const fork = t.server.received.findLast((c) => c.op === 'sessions.fork')!.input as { text: string };
  assert.equal(fork.text, 'after the fork');
  assert.equal(t.server.sessions.size, 2);
});

for (const how of ['fork', 'settled'] as const) {
  await run(`a sent message is not put back as a draft (${how})`, async (t) => {
    await startSession('first');
    await said('first');
    const { id } = [...t.server.sessions.values()][0]!;
    if (how === 'settled') {
      t.hub.perform('sessions.settle', { sessionId: id });
      await eventually(() => byTestId('settled-note'));
    }
    type('message-input', 'second');
    const draft = () => t.hub.state.prefs.get(`messageDraft:fake:${id}`);
    await eventually(() => assert.equal(draft(), 'second'));
    if (how === 'fork') {
      fireEvent.click(byTestId('send-more'));
      fireEvent.click(byTestId('send-fork'));
    } else {
      fireEvent.click(byTestId('send'));
    }
    await said('second');
    assert.equal((byTestId('message-input') as HTMLTextAreaElement).value, '');
    assert.equal(draft(), undefined);
  });
}

await run('Ctrl-Enter sends', async (t) => {
  await startSession('keys');
  await said('keys');
  type('message-input', 'by keyboard');
  fireEvent.keyDown(byTestId('message-input'), { key: 'Enter', ctrlKey: true });
  await said('by keyboard');
  assert.ok(t.server.ran.some((c) => c.op === 'sessions.send'));
});

await run('Enter sends, but not with Shift or while composing', async (t) => {
  await startSession('keys');
  await said('keys');
  type('message-input', 'by enter');
  // fireEvent returns false when the key's default action, the new line, was prevented.
  const enter = (init: Record<string, unknown> = {}) => fireEvent.keyDown(byTestId('message-input'), { key: 'Enter', ...init });
  assert.equal(enter({ shiftKey: true }), true);
  assert.equal(enter({ isComposing: true }), true);
  assert.equal(enter({ keyCode: 229 }), true);
  assert.equal(t.server.received.some((c) => c.op === 'sessions.send'), false);
  assert.equal(enter(), false);
  await said('by enter');
  assert.ok(t.server.ran.some((c) => c.op === 'sessions.send'));
});

await run('Enter adds a line on a touch device', async (t) => {
  Object.defineProperty(window.navigator, 'maxTouchPoints', { value: 5, configurable: true });
  try {
    await startSession('keys');
    await said('keys');
    type('message-input', 'by touch');
    assert.equal(fireEvent.keyDown(byTestId('message-input'), { key: 'Enter' }), true);
    assert.equal(t.server.received.some((c) => c.op === 'sessions.send'), false);
  } finally {
    Reflect.deleteProperty(window.navigator, 'maxTouchPoints');
  }
});

await run('Up in an empty message box brings back the previous message', async (t) => {
  const input = () => byTestId('message-input') as HTMLTextAreaElement;
  const up = (init: Record<string, unknown> = {}) => fireEvent.keyDown(input(), { key: 'ArrowUp', ...init });

  // Not in New session.
  await home(t);
  fireEvent.click(byTestId('new-session'));
  await eventually(() => byTestId('message-input'));
  up();
  assert.equal(input().value, '');
  back();

  await startSession('first');
  await said('first');
  type('message-input', 'second');
  fireEvent.click(byTestId('send'));
  await said('second');

  up({ shiftKey: true });
  up({ ctrlKey: true });
  up({ isComposing: true });
  assert.equal(input().value, '');

  up();
  await eventually(() => assert.equal(input().value, 'second'));
  assert.equal(input().selectionStart, 'second'.length);
  // With text in the box, Up is left alone.
  type('message-input', 'other');
  up();
  assert.equal(input().value, 'other');

  // A message still queued in the outbox counts too.
  type('message-input', '');
  t.network.set(Network.offline);
  await settle();
  type('message-input', 'third');
  fireEvent.click(byTestId('send'));
  await eventually(() => assert.equal(input().value, ''));
  up();
  await eventually(() => assert.equal(input().value, 'third'));
});

await run('a session swiped to settle in a project list comes back settled', async () => {
  await startSession('swipe me here');
  await said('swipe me here');
  back();
  await eventually(() => screen.getByText('Unsettled'));
  fireEvent.click(await noProjectRow());
  await eventually(() => byTestId('session-swipe'));
  swipe(byTestId('session-swipe'), 300);
  await eventually(() => screen.getByText('Settled', { selector: ':not(.filter-chip-label)' }));
  screen.getByText('swipe me here');
});

await run('session lists show status, and hide the project inside a project', async () => {
  await startSession('status please');
  await said('status please');
  back();
  await eventually(() => screen.getByText('Unsettled'));
  screen.getByText('No project ·');
  fireEvent.click(await noProjectRow());
  await eventually(() => byTestId('session-row'));
  assert.equal(screen.getByText('Unsettled').className, 'sr-only');
  absent(screen.queryByText('No project ·'), 'project name');
});

await run('permanent delete asks first, and Cancel changes nothing', async (t) => {
  await startSession('short lived');
  await said('short lived');
  fireEvent.click(byTestId('session-menu'));
  fireEvent.click(byTestId('delete'));
  await eventually(() => byTestId('open-trash'));
  fireEvent.click(byTestId('open-trash'));
  await eventually(() => screen.getByText('30 days left'));
  fireEvent.click(byTestId('purge'));
  await eventually(() => screen.getByText('Are you sure?'));
  fireEvent.click(byTestId('confirm-no'));
  await eventually(() => gone('confirm-no'));
  assert.ok(t.server.ran.every((c) => c.op !== 'sessions.purge'));
  assert.equal(t.server.sessions.size, 1);
});

await run("the terminal opens from a session's menu and sends commands", async (t) => {
  await startSession('shell');
  await said('shell');
  fireEvent.click(byTestId('session-menu'));
  fireEvent.click(byTestId('open-terminal'));
  await eventually(() => assert.equal(byTestId('terminal-output').textContent, '$ '));
  type('terminal-input', 'ls');
  fireEvent.submit(byTestId('terminal-input').closest('form')!);
  await eventually(() => assert.ok(t.server.terminalInput.some((i) => i.data === 'ls\r')));
  assert.equal((byTestId('terminal-input') as HTMLInputElement).value, '');
});

const ranInput = (t: Launched, op: string) => [...t.server.ran].reverse().find((c) => c.op === op)?.input as Record<string, unknown> | undefined;
const onlySession = (t: Launched) => [...t.server.sessions.values()][0]!;

await run('a notification the server sends shows while the tab is hidden, and clicking it opens the session', async (t) => {
  await startSession('approve: deploy');
  const n = await eventually(() => t.notifier.shown.find((n) => n.body === 'deploy') ?? assert.fail('no notification'));
  assert.equal(n.title, onlySession(t).title);
  back();
  n.open();
  await eventually(() => byTestId('option-allow'));
}, { visible: false });

await run('the app tells the server whether you are using it, and which session is on screen', async (t) => {
  await eventually(() => assert.deepEqual(t.server.presence.at(-1), { type: 'presence', active: true }));
  await startSession('hello');
  const id = await eventually(() => onlySession(t).id);
  await eventually(() => assert.deepEqual(t.server.presence.at(-1), { type: 'presence', active: true, sessionId: id }));
  back();
  await eventually(() => assert.deepEqual(t.server.presence.at(-1), { type: 'presence', active: true }));
  t.hub.setForeground(false);
  await eventually(() => assert.deepEqual(t.server.presence.at(-1), { type: 'presence', active: false }));
});

await run('a notification for another session shows while you use the app', async (t) => {
  await startSession('hello');
  const id = await eventually(() => onlySession(t).id);
  await eventually(() => byTestId('back'));
  t.server.sessions.set('s-other', { ...onlySession(t), id: 's-other', title: 'Other work' });
  t.server.notify('s-other', 'deploy', 'approval');
  t.server.notify(id, 'Finished', 'turnEnded');
  await eventually(() => assert.deepEqual(t.notifier.shown.map((n) => [n.title, n.body]), [['Other work', 'deploy']]));
});

/** Tomorrow at 09:30 in local time, as the date and time inputs take it. */
function tomorrowAt930() {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  d.setHours(9, 30, 0, 0);
  const pad = (n: number) => String(n).padStart(2, '0');
  return { at: d.getTime(), date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, time: '09:30' };
}

await run('schedule a new session to start later', async (t) => {
  await home(t);
  fireEvent.click(byTestId('new-session'));
  await eventually(() => byTestId('schedule-picker'));
  assert.equal(byTestId('schedule-picker').textContent, 'Start now');
  type('message-input', 'nightly report');
  fireEvent.click(byTestId('schedule-picker'));
  await eventually(() => byTestId('schedule-dialog'));
  const when = tomorrowAt930();
  type('schedule-date', when.date);
  type('schedule-time', when.time);
  fireEvent.click(byTestId('schedule-save'));
  await eventually(() => gone('schedule-dialog'));
  assert.match(byTestId('schedule-picker').textContent ?? '', /^Tomorrow, /);
  fireEvent.click(byTestId('send'));
  await eventually(() => assert.equal(onlySession(t).status, 'scheduled'));
  assert.equal(onlySession(t).schedule?.runAt, when.at);
  assert.equal(onlySession(t).schedule?.repeat, 'newSession');
  await eventually(() => assert.match(byTestId('schedule-summary').textContent ?? '', /^Starts tomorrow, /));
  gone('message-input');
  fireEvent.click(byTestId('session-menu'));
  gone('settle');
});

await run('a picked schedule is kept in the draft', async (t) => {
  await home(t);
  fireEvent.click(byTestId('new-session'));
  await eventually(() => byTestId('schedule-picker'));
  type('message-input', 'nightly report');
  fireEvent.click(byTestId('schedule-picker'));
  await eventually(() => byTestId('schedule-dialog'));
  const when = tomorrowAt930();
  type('schedule-date', when.date);
  type('schedule-time', when.time);
  fireEvent.click(byTestId('schedule-save'));
  await eventually(() => gone('schedule-dialog'));
  back();
  await eventually(() => screen.getAllByText(/Draft/)[0]!);
  fireEvent.click(screen.getByText('nightly report'));
  await eventually(() => assert.match(byTestId('schedule-picker').textContent ?? '', /^Tomorrow, /));
  fireEvent.click(byTestId('send'));
  await eventually(() => assert.equal(onlySession(t).schedule?.runAt, when.at));
});

await run('a new session scheduled offline shows its schedule before the server has it', async (t) => {
  await home(t);
  t.network.set(Network.offline);
  await settle();
  fireEvent.click(byTestId('new-session'));
  await eventually(() => byTestId('message-input'));
  type('message-input', 'offline plan');
  fireEvent.click(byTestId('schedule-picker'));
  await eventually(() => byTestId('schedule-dialog'));
  const when = tomorrowAt930();
  type('schedule-date', when.date);
  type('schedule-time', when.time);
  fireEvent.click(byTestId('schedule-save'));
  fireEvent.click(byTestId('send'));
  await eventually(() => assert.match(byTestId('schedule-summary').textContent ?? '', /^Starts tomorrow, /));
  gone('message-input');
  assert.equal(t.server.sessions.size, 0);
  t.network.set(Network.online);
  await eventually(() => assert.equal(onlySession(t).schedule?.runAt, when.at), 6_000);
});

await run('the schedule picker can go back to starting now', async (t) => {
  await home(t);
  fireEvent.click(byTestId('new-session'));
  await eventually(() => byTestId('message-input'));
  type('message-input', 'now please');
  fireEvent.click(byTestId('send-more'));
  fireEvent.click(byTestId('send-schedule'));
  await eventually(() => byTestId('schedule-dialog'));
  fireEvent.click(byTestId('schedule-save'));
  await eventually(() => byTestId('schedule-clear'));
  fireEvent.click(byTestId('schedule-clear'));
  await eventually(() => assert.equal(byTestId('schedule-picker').textContent, 'Start now'));
  fireEvent.click(byTestId('send'));
  await said('now please');
  assert.equal(ranInput(t, 'sessions.create')?.schedule, undefined);
});

await run('a repeating new session picks its unit, interval and weekdays', async (t) => {
  await home(t);
  fireEvent.click(byTestId('new-session'));
  await eventually(() => byTestId('message-input'));
  type('message-input', 'standup notes');
  fireEvent.click(byTestId('schedule-picker'));
  await eventually(() => byTestId('schedule-dialog'));
  fireEvent.click(byTestId('repeat-week'));
  type('repeat-every', '0');
  await eventually(() => assert.equal((byTestId('schedule-save') as HTMLButtonElement).disabled, true));
  type('repeat-every', '2');
  fireEvent.click(byTestId('weekday-5'));
  fireEvent.click(byTestId('weekday-1'));
  fireEvent.click(byTestId('repeat-same-session'));
  fireEvent.click(byTestId('schedule-save'));
  await eventually(() => gone('schedule-dialog'));
  assert.match(byTestId('schedule-picker').textContent ?? '', /^Every 2 weeks on .+, .+ from now$/);
  fireEvent.click(byTestId('send'));
  await eventually(() => assert.equal(onlySession(t).status, 'scheduled'));
  // A repeat starts now unless a time is picked, which the server takes as no run time.
  assert.equal((ranInput(t, 'sessions.create')?.schedule as ScheduleInput | undefined)?.runAt, undefined);
  const s = onlySession(t).schedule!;
  assert.equal(s.repeat, 'sameSession');
  assert.deepEqual({ every: s.recurrence?.every, unit: s.recurrence?.unit, weekdays: s.recurrence?.weekdays }, { every: 2, unit: 'week', weekdays: [1, 5] });
  assert.equal(s.recurrence?.timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
});

await run('a repeating new session can start at a picked time', async (t) => {
  await home(t);
  fireEvent.click(byTestId('new-session'));
  await eventually(() => byTestId('message-input'));
  type('message-input', 'daily report');
  fireEvent.click(byTestId('schedule-picker'));
  await eventually(() => byTestId('schedule-dialog'));
  fireEvent.click(byTestId('repeat-day'));
  gone('schedule-date');
  fireEvent.click(byTestId('start-at'));
  const when = tomorrowAt930();
  type('schedule-date', when.date);
  type('schedule-time', when.time);
  fireEvent.click(byTestId('schedule-save'));
  await eventually(() => gone('schedule-dialog'));
  assert.match(byTestId('schedule-picker').textContent ?? '', /^Every day from tomorrow, /);
  fireEvent.click(byTestId('send'));
  await eventually(() => assert.equal(onlySession(t).schedule?.runAt, when.at));
});

await run('edit and cancel a scheduled session', async (t) => {
  await home(t);
  fireEvent.click(byTestId('new-session'));
  await eventually(() => byTestId('message-input'));
  type('message-input', 'later');
  fireEvent.click(byTestId('schedule-picker'));
  await eventually(() => byTestId('schedule-dialog'));
  fireEvent.click(byTestId('schedule-save'));
  fireEvent.click(byTestId('send'));
  await eventually(() => byTestId('schedule-edit'));
  await eventually(() => assert.equal(onlySession(t).status, 'scheduled'));
  fireEvent.click(byTestId('schedule-edit'));
  await eventually(() => byTestId('schedule-prompt'));
  type('schedule-prompt', 'later, changed');
  fireEvent.click(byTestId('repeat-day'));
  fireEvent.click(byTestId('schedule-save'));
  await eventually(() => assert.equal(onlySession(t).schedule?.prompt, 'later, changed'));
  assert.equal(onlySession(t).schedule?.recurrence?.unit, 'day');
  await eventually(() => assert.match(byTestId('schedule-summary').textContent ?? '', /^Every day, a new session each time\. Next: /));
  assert.equal(byTestId('schedule-stop').textContent, 'Cancel');
  fireEvent.click(byTestId('schedule-stop'));
  await eventually(() => assert.notEqual(onlySession(t).trashedAt, undefined));
});

/** Starts a session, then picks "when it is settled" for a new one with `prompt`, leaving New session open. Returns the first session's id. */
async function pickAfterSettled(t: Launched, prompt: string) {
  await startSession('first');
  await said('first');
  const first = onlySession(t).id;
  back();
  await home(t);
  fireEvent.click(byTestId('new-session'));
  await eventually(() => byTestId('message-input'));
  type('message-input', prompt);
  fireEvent.click(byTestId('schedule-picker'));
  await eventually(() => byTestId('schedule-dialog'));
  fireEvent.click(byTestId('schedule-after-settled'));
  await eventually(() => byTestId(`schedule-after-${first}`));
  gone('repeat-once');
  assert.equal((byTestId('schedule-save') as HTMLButtonElement).disabled, true);
  fireEvent.click(byTestId(`schedule-after-${first}`));
  fireEvent.click(byTestId('schedule-save'));
  await eventually(() => gone('schedule-dialog'));
  assert.equal(byTestId('schedule-picker').textContent, 'When "first" is settled');
  return first;
}

const otherSession = (t: Launched, id: string) => [...t.server.sessions.values()].find((s) => s.id !== id);

await run('schedule a new session to start when another is settled', async (t) => {
  const first = await pickAfterSettled(t, 'review it');
  fireEvent.click(byTestId('send'));
  await eventually(() => assert.equal(otherSession(t, first)?.status, 'scheduled'));
  const waiting = otherSession(t, first)!.id;
  assert.equal(otherSession(t, first)!.schedule?.afterSettled, first);
  assert.deepEqual(ranInput(t, 'sessions.create')?.schedule, { afterSettled: first, repeat: 'newSession' });
  await eventually(() => assert.equal(byTestId('schedule-summary').textContent, 'Starts when first is settled'));
  gone('message-input');
  fireEvent.click(byTestId('schedule-target'));
  await eventually(() => gone('schedule-card'));
  await said('first');
  fireEvent.click(byTestId('session-menu'));
  fireEvent.click(byTestId('settle'));
  await eventually(() => assert.equal(t.server.sessions.get(waiting)?.schedule, undefined));
  assert.ok(t.server.events.get(waiting)?.some((e) => e.body.type === 'userMessage' && e.body.text === 'review it'));
});

await run('a schedule that waits for a session is kept in the draft', async (t) => {
  const first = await pickAfterSettled(t, 'after the first');
  back();
  await eventually(() => screen.getAllByText(/Draft/)[0]!);
  fireEvent.click(screen.getByText('after the first'));
  await eventually(() => assert.equal(byTestId('schedule-picker').textContent, 'When "first" is settled'));
  fireEvent.click(byTestId('send'));
  await eventually(() => assert.equal(otherSession(t, first)?.schedule?.afterSettled, first));
});

await run('a schedule says when the session it waits for is gone', async (t) => {
  const first = await pickAfterSettled(t, 'orphan');
  fireEvent.click(byTestId('send'));
  await eventually(() => byTestId('schedule-target'));
  t.server.sessions.delete(first);
  t.server.announceChanged('sessions');
  await eventually(() => assert.equal(byTestId('schedule-summary').textContent, 'The session this was waiting for is gone'));
  fireEvent.click(byTestId('schedule-edit'));
  await eventually(() => byTestId('schedule-no-sessions'));
  assert.equal((byTestId('schedule-save') as HTMLButtonElement).disabled, true);
  fireEvent.click(byTestId('schedule-at-time'));
  await eventually(() => assert.equal((byTestId('schedule-save') as HTMLButtonElement).disabled, false));
});

async function scheduleOne(t: Launched, prompt: string) {
  await home(t);
  fireEvent.click(byTestId('new-session'));
  await eventually(() => byTestId('message-input'));
  type('message-input', prompt);
  fireEvent.click(byTestId('schedule-picker'));
  await eventually(() => byTestId('schedule-dialog'));
  const when = tomorrowAt930();
  type('schedule-date', when.date);
  type('schedule-time', when.time);
  fireEvent.click(byTestId('schedule-save'));
  fireEvent.click(byTestId('send'));
  await eventually(() => byTestId('schedule-edit'));
  await eventually(() => assert.equal(onlySession(t).status, 'scheduled'));
  return when;
}

await run('a scheduled session has no Settle in its menus', async (t) => {
  await scheduleOne(t, 'no settling yet');
  fireEvent.click(byTestId('session-menu'));
  await eventually(() => byTestId('delete'));
  gone('settle');
  gone('unsettle');
  back();
  fireEvent.click(await eventually(() => byTestId('open-scheduled')));
  await eventually(() => byTestId('row-menu'));
  fireEvent.click(byTestId('row-menu'));
  await eventually(() => byTestId('delete'));
  gone('settle');
  gone('unsettle');
});

await run('swipe a scheduled session to cancel it, and Undo brings its schedule back', async (t) => {
  const when = await scheduleOne(t, 'cancel by swipe');
  back();
  fireEvent.click(await eventually(() => byTestId('open-scheduled')));
  await eventually(() => byTestId('session-swipe'));
  swipe(byTestId('session-swipe'), 300);
  await eventually(() => gone('session-swipe'));
  await eventually(() => assert.notEqual(onlySession(t).trashedAt, undefined));
  assert.ok(t.server.ran.every((c) => c.op !== 'sessions.settle'));
  await eventually(() => screen.getByText('Cancelled'));
  fireEvent.click(byTestId('undo'));
  await eventually(() => assert.equal(onlySession(t).trashedAt, undefined));
  assert.equal(onlySession(t).status, 'scheduled');
  assert.equal(onlySession(t).schedule?.runAt, when.at);
  t.server.announceChanged('sessions');
  await eventually(() => screen.getByText('cancel by swipe', { selector: '.session-title' }));
  await eventually(() => assert.match(byTestId('session-row').textContent ?? '', /Scheduled/));
});

await run('scheduled sessions leave the Active list for the Scheduled list until they start', async (t) => {
  await home(t);
  absent(screen.queryByTestId('open-scheduled'), 'Scheduled chip');
  const soon = Date.now() + 3_600_000;
  t.hub.perform('sessions.create', { sessionId: 'later', prompt: 'later one', config: { agent: 'fake' }, schedule: { runAt: soon + 3_600_000 } });
  t.hub.perform('sessions.create', { sessionId: 'sooner', prompt: 'sooner one', config: { agent: 'fake' }, schedule: { runAt: soon } });
  await eventually(() => assert.match(byTestId('open-scheduled').textContent ?? '', /Scheduled · 2/));
  absent(screen.queryByTestId('session-row'), 'scheduled row in Active');

  fireEvent.click(byTestId('open-scheduled'));
  await eventually(() => assert.equal(screen.getAllByTestId('session-row').length, 2));
  assert.deepEqual(
    screen.getAllByTestId('session-row').map((r) => /sooner|later/.exec(r.textContent ?? '')?.[0]),
    ['sooner', 'later'],
  );
  fireEvent.click(screen.getAllByTestId('session-row')[0]!.querySelector('.session-row-main')!);
  fireEvent.click(await eventually(() => byTestId('schedule-run-now')));
  await said('sooner one');
  back();
  await eventually(() => assert.equal(screen.getAllByTestId('session-row').length, 1));
  back();
  await eventually(() => assert.match(byTestId('open-scheduled').textContent ?? '', /Scheduled · 1/));
  await eventually(() => assert.match(byTestId('session-row').textContent ?? '', /sooner/));
});

await run('scheduled rows show their prompt, next run and whether they repeat', async (t) => {
  await home(t);
  const { at } = tomorrowAt930();
  const create = (sessionId: string, schedule: object) => t.hub.perform('sessions.create', { sessionId, prompt: `${sessionId} title\nprompt of ${sessionId}`, config: { agent: 'fake' }, schedule });
  create('single', { runAt: at });
  create('weekly', { runAt: at + 60_000, recurrence: { every: 1, unit: 'week', weekdays: [1], timeZone: 'UTC' } });
  fireEvent.click(await eventually(() => byTestId('open-scheduled')));
  await eventually(() => assert.equal(screen.getAllByTestId('session-row').length, 2));
  await eventually(() => screen.getAllByTestId('session-row').forEach((r) => assert.doesNotMatch(r.textContent ?? '', /Not sent/)));
  const [single, weekly] = screen.getAllByTestId('session-row').map((r) => ({
    sub: r.querySelector('.session-sub')?.textContent ?? '',
    preview: r.querySelector('.session-preview')?.textContent ?? '',
    icon: r.querySelector('.status-blob path')?.getAttribute('d'),
  }));
  assert.match(single!.sub, /Tomorrow, /);
  assert.ok(!/ago|just now/i.test(single!.sub));
  assert.equal(single!.preview, 'prompt of single');
  assert.match(weekly!.sub, /Tomorrow, /);
  assert.match(weekly!.preview, /^prompt of weeklyRepeats every week on /);
  assert.notEqual(single!.icon, weekly!.icon);
});

test('the prompt line of a session that has not started leaves out what its title says', () => {
  assert.equal(afterTitle('Update versions', 'Update versions'), '');
  assert.equal(afterTitle('Update versions\n\nGet the  list', 'Update versions'), 'Get the list');
  assert.equal(afterTitle('Update versions, then test', 'Update versions…'), 'then test');
  assert.equal(afterTitle('Update versions', 'Upd'), 'Update versions');
  assert.equal(afterTitle('Update versions', 'Renamed'), 'Update versions');
});

await run('schedule a message in a started session, then stop the repeat', async (t) => {
  await startSession('first');
  await said('first');
  fireEvent.click(byTestId('send-more'));
  fireEvent.click(byTestId('send-schedule'));
  await eventually(() => screen.getByText('Type the message to schedule first.'));
  gone('schedule-dialog');
  type('message-input', 'check the build');
  fireEvent.click(byTestId('send-more'));
  fireEvent.click(byTestId('send-schedule'));
  await eventually(() => byTestId('schedule-dialog'));
  assert.equal((byTestId('schedule-prompt') as HTMLTextAreaElement).value, 'check the build');
  // Only a session that hasn't started can start a new session each run.
  fireEvent.click(byTestId('repeat-hour'));
  gone('repeat-new-session');
  fireEvent.click(byTestId('schedule-save'));
  await eventually(() => assert.equal(onlySession(t).schedule?.prompt, 'check the build'));
  assert.equal(onlySession(t).schedule?.repeat, 'sameSession');
  assert.equal((byTestId('message-input') as HTMLTextAreaElement).value, '');
  await eventually(() => assert.match(byTestId('schedule-summary').textContent ?? '', /^Every hour, in this session\. Next: /));
  assert.equal(byTestId('schedule-stop').textContent, 'Stop repeating');
  fireEvent.click(byTestId('schedule-stop'));
  await eventually(() => assert.equal(onlySession(t).schedule, undefined));
  await eventually(() => gone('schedule-card'));
  assert.equal(onlySession(t).trashedAt, undefined);
});

await run('files are only scheduled with a new session', async () => {
  await startSession('first');
  await said('first');
  type('message-input', 'with a file');
  const input = byTestId('file-input') as HTMLInputElement;
  Object.defineProperty(input, 'files', { configurable: true, value: [new File(['hi'], 'notes.txt', { type: 'text/plain' })] });
  fireEvent.change(input);
  await eventually(() => byTestId('draft-attachment'));
  fireEvent.click(byTestId('send-more'));
  fireEvent.click(byTestId('send-schedule'));
  await eventually(() => screen.getByText('Files can only be scheduled when starting a new session.'));
  gone('schedule-dialog');
});

await run("an MCP tool call's card shows its server in bold and the rest readably", async (t) => {
  await startSession('look around');
  await said('look around');
  const id = [...t.server.sessions.keys()][0]!;
  t.server.emit(id, { type: 'toolCall', itemId: 'mcp-1', name: 'mcp__confidence_session__wait_for_tasks' });
  t.server.emit(id, { type: 'toolCall', itemId: 'bash-1', name: 'Bash', title: 'List files' });
  await eventually(() => assert.equal(screen.getAllByTestId('tool').length, 2));
  const [mcp, bash] = screen.getAllByTestId('tool');
  assert.equal(mcp!.querySelector('strong')?.textContent, 'confidence');
  assert.equal(mcp!.querySelector('.tool-head')?.textContent, 'confidence session: wait for tasks');
  assert.equal(bash!.querySelector('strong'), null);
  assert.equal(bash!.querySelector('.tool-head')?.textContent, 'List files');
});

await run('a command row shows the command, then its output', async (t) => {
  await startSession('run it');
  await said('run it');
  const id = [...t.server.sessions.keys()][0]!;
  t.server.emit(id, { type: 'toolCall', itemId: 'bash-1', name: 'Bash', title: 'List files', input: { command: 'ls -la\npwd' } });
  const shown = () => [...byTestId('tool').querySelectorAll('pre')].map((p) => p.textContent);
  await eventually(() => assert.deepEqual(shown(), ['ls -la\npwd']));
  t.server.emit(id, { type: 'toolResult', itemId: 'bash-1', output: 'a.txt' });
  await eventually(() => assert.deepEqual(shown(), ['ls -la\npwd', 'a.txt']));
  assert.equal(byTestId('tool').querySelector('.tool-head')?.textContent, 'List files');
});

await run('a wide window shows the sidebar beside the open session', async (t) => {
  const dom = (window as unknown as { happyDOM: { setViewport(v: { width: number; height: number }): void } }).happyDOM;
  dom.setViewport({ width: 1280, height: 800 });
  try {
    await eventually(() => byTestId('sidebar'));
    byTestId('nothing-open');
    await startSession('side by side');
    await said('side by side');
    byTestId('sidebar');
    // The sidebar is the way back, so the session has no Back button.
    gone('back');
    const row = await eventually(() => byTestId('session-row'));
    assert.equal(row.getAttribute('aria-current'), 'page');

    fireEvent.click(byTestId('open-settled'));
    await eventually(() => screen.getByText('No settled sessions.'));
    // Switching lists in the sidebar leaves the open session alone.
    await said('side by side');

    fireEvent.click(byTestId('show-active'));
    await eventually(() => byTestId('session-row'));

    // A project in the sidebar filters the sessions; it doesn't open anything.
    t.server.projects.set('p-web', { id: 'p-web', name: 'Website', path: '/code/website', kind: 'project', createdAt: 1 });
    t.server.announceChanged('projects');
    const website = () => screen.getAllByTestId('project-row').find((r) => r.textContent?.includes('Website')) ?? assert.fail('no Website row');
    fireEvent.click(await eventually(website));
    await eventually(() => byTestId('project-filter'));
    assert.equal(website().getAttribute('aria-pressed'), 'true');
    await eventually(() => gone('session-row'));
    screen.getByText('Nothing running or waiting in Website.');
    await said('side by side');

    // New session starts in the filtered project.
    fireEvent.click(byTestId('new-session'));
    await eventually(() => assert.match(byTestId('project-picker').textContent ?? '', /Website/));

    fireEvent.click(byTestId('clear-project-filter'));
    await eventually(() => byTestId('session-row'));
    gone('project-filter');

    // "No project" filters too, and clicking it again clears the filter.
    fireEvent.click(await noProjectRow());
    await eventually(() => byTestId('project-filter'));
    byTestId('session-row');
    fireEvent.click(await noProjectRow());
    await eventually(() => gone('project-filter'));

    // Right-clicking a project offers New session; "No project" has no Rename.
    fireEvent.contextMenu(await noProjectRow());
    await eventually(() => byTestId('context-menu'));
    byTestId('project-new-session');
    gone('rename-project');
    fireEvent.keyDown(document, { key: 'Escape' });
    await eventually(() => gone('context-menu'));
    fireEvent.contextMenu(website());
    const menu = await eventually(() => within(byTestId('context-menu')));
    assert.deepEqual(menu.getAllByRole('menuitem').filter((i) => !i.querySelector('svg')).map((i) => i.textContent), []);
    assert.ok(menu.getByTestId('remove-project').classList.contains('danger'));
    fireEvent.click(menu.getByTestId('project-new-session'));
    await eventually(() => assert.match(byTestId('project-picker').textContent ?? '', /Website/));
    gone('context-menu');

    // The row's button opens the same menu.
    fireEvent.click(await noProjectRow());
    fireEvent.click(byTestId('new-session'));
    await eventually(() => assert.doesNotMatch(byTestId('project-picker').textContent ?? '', /Website/));
    fireEvent.click(screen.getByLabelText('Website actions'));
    fireEvent.click(await eventually(() => byTestId('project-new-session')));
    await eventually(() => assert.match(byTestId('project-picker').textContent ?? '', /Website/));
  } finally {
    dom.setViewport({ width: 412, height: 860 });
  }
});

await run('a wide window switches between the list, project columns and the status board', async (t) => {
  const dom = (window as unknown as { happyDOM: { setViewport(v: { width: number; height: number }): void } }).happyDOM;
  dom.setViewport({ width: 1600, height: 900 });
  try {
    await eventually(() => byTestId('sidebar'));
    fireEvent.click(byTestId('view-columns'));
    await eventually(() => byTestId('columns-view'));
    gone('sidebar');
    assert.equal(t.hub.state.prefs.get('desktopView'), 'columns');
    screen.getByText('Nothing running or waiting.');

    // New session opens in the pane, and once sent the session moves into its project's column.
    await startSession('in a column');
    await eventually(() => byTestId('column-session'));
    await said('in a column');
    gone('view-pane');
    gone('back');
    const column = byTestId('column');
    assert.match(column.textContent ?? '', /No project/);

    // Closing the session leaves its card in the column; the card opens it again.
    fireEvent.click(byTestId('close-column-session'));
    await eventually(() => gone('column-session'));
    fireEvent.click(within(byTestId('column')).getByText('in a column'));
    await eventually(() => byTestId('column-session'));

    // A folded column shows its sessions as status shapes; unfolding brings the open session back.
    fireEvent.click(byTestId('fold-column'));
    await eventually(() => byTestId('unfold-column'));
    gone('column-session');
    fireEvent.click(byTestId('unfold-column'));
    await eventually(() => byTestId('column-session'));

    // Screens other than a session open in the pane beside the columns.
    fireEvent.click(byTestId('open-settings'));
    await eventually(() => byTestId('view-pane'));
    fireEvent.click(byTestId('close-pane'));
    await eventually(() => gone('view-pane'));

    // The board puts the finished session under Done, with no status text, and opens it in the pane.
    fireEvent.click(byTestId('view-board'));
    await eventually(() => byTestId('board-view'));
    const done = await eventually(() => within(byTestId('lane-done')).getByTestId('session-row'));
    absent(within(done).getByTestId('session-preview').querySelector('.muted'), 'status text');
    gone('column-session');
    fireEvent.click(within(done).getByText('in a column'));
    await eventually(() => within(byTestId('view-pane')).getByTestId('chat'));
    await said('in a column');
    await eventually(() => assert.equal(within(byTestId('lane-done')).getByTestId('session-row').getAttribute('aria-current'), 'page'));
    fireEvent.click(byTestId('close-pane'));
    await eventually(() => gone('view-pane'));

    // A session waiting for CI counts as running.
    t.server.sessions.set('ci-board', { id: 'ci-board', title: 'On CI', status: 'ci', config: { agent: 'fake' }, createdAt: 1, lastActivityAt: 1, lastSequence: 0 });
    t.server.announceChanged('sessions');
    await eventually(() => within(byTestId('lane-running')).getByText('On CI'));

    // Not started has the next to start first, whatever was made last, and drafts after them.
    const soon = Date.now() + 3_600_000;
    for (const [sessionId, runAt] of [['second', soon + 60_000], ['first', soon], ['third', soon + 120_000]] as const)
      t.hub.perform('sessions.create', { sessionId, prompt: sessionId, config: { agent: 'fake' }, schedule: { runAt } });
    t.hub.saveSessionDraft('fake', { id: 'a-draft', text: 'a draft', config: { agent: 'fake' }, attachments: [], updatedAt: Date.now() + 1000 });
    const later = () => within(byTestId('lane-later')).getAllByTestId('session-row').map((r) => r.querySelector('.session-title')?.textContent?.trim());
    await eventually(() => assert.deepEqual(later(), ['first', 'second', 'third', 'a draft']));

    fireEvent.click(byTestId('view-list'));
    await eventually(() => byTestId('sidebar'));
    gone('board-view');
  } finally {
    dom.setViewport({ width: 412, height: 860 });
  }
});

await run('a narrow window always shows the list', async (t) => {
  t.hub.setPref('desktopView', 'columns');
  await home(t);
  gone('columns-view');
  gone('view-switch');
});

await run('models select their agent, show named defaults and account usage once', async (t) => {
  await home(t);
  fireEvent.click(byTestId('new-session'));
  await eventually(() => assert.match(byTestId('agent-menu').textContent ?? '', /Claude · Sonnet 5.6/));
  fireEvent.click(byTestId('agent-menu'));
  const headings = [...document.querySelectorAll('.menu-subheader')].map((el) => el.textContent);
  assert.deepEqual(headings, ['Claude · 58% session left · 82% week left', 'Codex · 95% week left']);
  assert.ok(screen.getByRole('menuitem', { name: /Default \(Sonnet 5.6\)/ }));
  assert.ok(screen.getByRole('menuitem', { name: /Opus 5.6.*Security.*77% week left/ }));
  assert.ok(!screen.queryByRole('menuitem', { name: 'Claude' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'GPT-5' }));
  await eventually(() => assert.match(byTestId('agent-menu').textContent ?? '', /Codex · GPT-5/));
  fireEvent.click(byTestId('agent-menu'));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Default (Sonnet 5.6)' }));
  await eventually(() => assert.match(byTestId('agent-menu').textContent ?? '', /Claude · Sonnet 5.6/));
});

/** A usage bar entry's name and rings, without its detail lines. */
const rings = (e: Element) => `${e.querySelector('.usage-agent')!.textContent}${e.querySelector('.usage-windows')!.textContent}`;

await run('home shows each agent’s usage left and its pace, with time to each reset, and reads it again when a turn ends', async (t) => {
  await home(t);
  await eventually(() => assert.equal(allTestIds('usage-entry').length, 2));
  const entries = () => allTestIds('usage-entry').map(rings);
  assert.deepEqual(entries(), ['Claude58%Session82%Week', 'Codex95%Week']);
  const claude = allTestIds('usage-entry')[0]!;
  assert.ok(claude.classList.contains('usage-brand-claude'));
  assert.equal(claude.querySelector('.usage-progress')!.getAttribute('stroke-dasharray'), '58 100');
  // 3 of the session's 5 hours are gone, so 42% used is under pace.
  assert.equal(claude.querySelector('.usage-window')!.getAttribute('aria-label'), 'Session: 58% left, under pace');
  assert.equal(claude.querySelectorAll('.usage-pace').length, 2);
  assert.ok(allTestIds('usage-entry')[1]!.classList.contains('usage-brand-codex'));
  const lines = [...claude.querySelectorAll('li')].map((l) => l.textContent ?? '');
  // The rings show what is left of the session and week, so only the Opus week's line says it.
  assert.deepEqual(lines, ['Session: under pace, resets in 2 hours', 'Week: under pace, resets in 3 days', 'Opus week: 77% left']);
  assert.match(claude.querySelector('time')!.getAttribute('title')!, /^(Today|Tomorrow), /);
  assert.equal(claude.querySelector('details, summary, button'), null);

  t.server.codexWeek = 95;
  await startSession('use some more');
  await said('use some more');
  back();
  await eventually(() => assert.equal(entries()[1], 'Codex5%Week'));
  const codex = allTestIds('usage-entry')[1]!;
  assert.ok(codex.classList.contains('usage-near'));
  assert.equal(codex.querySelector('.usage-window')!.getAttribute('aria-label'), 'Week: 5% left, over pace');
});

await run('home shows space free in the server’s temporary folder once under half is free, and reads it again when a turn ends', async (t) => {
  await home(t);
  await eventually(() => assert.equal(allTestIds('usage-entry').length, 2));
  gone('storage-entry');
  t.server.tempUsed = 4.5 * 1024 ** 3;
  await startSession('use some space');
  await said('use some space');
  back();
  const entry = await eventually(() => {
    const e = byTestId('storage-entry');
    assert.equal(rings(e), 'Temp25%Quota');
    return e;
  });
  assert.equal(entry.querySelector('.usage-window')!.getAttribute('aria-label'), 'Quota: 25% free');
  assert.equal(entry.querySelector('.usage-pace'), null);
  const lines = [...entry.querySelectorAll('li')].map((l) => l.textContent);
  assert.deepEqual(lines, ['/tmp: 1.5 GB free of 6.0 GB', 'Limited by your disk quota']);
  assert.ok(entry.classList.contains('usage-ok'));

  t.server.tempUsed = 6 * 1024 ** 3;
  await startSession('fill the disk');
  await said('fill the disk');
  back();
  await eventually(() => assert.equal(rings(byTestId('storage-entry')), 'Temp0%Quota'));
  assert.ok(byTestId('storage-entry').classList.contains('usage-full'));
});

await run('an agent update shows above the usage, installs on request, and says why it failed', async (t) => {
  await home(t);
  await eventually(() => assert.equal(allTestIds('usage-entry').length, 2));
  gone('agent-update');
  t.server.codexUpdate = { installed: '0.178.0', latest: '0.180.0', state: 'available' };
  t.server.announceChanged('agents');
  await eventually(() => assert.match(byTestId('agent-update').textContent ?? '', /Codex 0\.180\.0 is available.*Installed: 0\.178\.0/));
  assert.equal(byTestId('usage-bar').firstElementChild!.getAttribute('data-testid'), 'agent-update');

  fireEvent.click(byTestId('agent-update-button'));
  await eventually(() => assert.match(byTestId('agent-update').textContent ?? '', /Updating Codex to 0\.180\.0…/));
  gone('agent-update-button');
  await eventually(() => assert.equal(t.server.codexUpdate?.state, 'updating'));

  t.server.finishCodexUpdate('codex update failed: permission denied');
  await eventually(() => assert.match(byTestId('agent-update').textContent ?? '', /Codex 0\.180\.0 didn’t install.*permission denied/));
  assert.ok(byTestId('agent-update').classList.contains('agent-update-failed'));
  assert.equal(byTestId('agent-update-button').textContent, 'Try again');

  fireEvent.click(byTestId('agent-update-button'));
  await eventually(() => assert.match(byTestId('agent-update').textContent ?? '', /Updating Codex/));
  await eventually(() => assert.equal(t.server.codexUpdate?.state, 'updating'));
  t.server.finishCodexUpdate();
  await eventually(() => gone('agent-update'));
  assert.equal(allTestIds('usage-entry').length, 2);
});

await run('a turn that hits a usage limit offers to resume when usage resets', async (t) => {
  await home(t);
  await startSession('limit: carry on');
  await eventually(() => byTestId('usage-limit-card'));
  assert.match(byTestId('usage-limit-card').textContent ?? '', /Claude reached its session limit/);
  assert.match(byTestId('usage-limit-reset').textContent ?? '', /^Resets /);
  fireEvent.click(byTestId('resume-on-reset'));
  await eventually(() => byTestId('schedule-card'));
  gone('usage-limit-card');
  const sent = t.server.ran.find((c) => c.op === 'sessions.schedule')! as { input: { schedule?: ScheduleInput; prompt?: string } };
  assert.deepEqual(sent.input.schedule, { afterUsageReset: 'periodic', repeat: 'sameSession' });
  assert.equal(sent.input.prompt, 'Continue.');
  assert.match(byTestId('schedule-card').textContent ?? '', /Continue\./);

  // Stopping the schedule offers it again.
  fireEvent.click(byTestId('schedule-stop'));
  await eventually(() => byTestId('usage-limit-card'));
});

await run('no notification for the session on screen', async (t) => {
  await startSession('approve: deploy');
  await eventually(() => byTestId('option-allow'));
  await settle(200);
  assert.deepEqual(t.notifier.shown, []);
});

for (const wide of [false, true]) {
  await run(`sending to a settled session selects Active (${wide ? 'wide' : 'narrow'})`, async (t) => {
    const dom = (window as unknown as { happyDOM: { setViewport(v: { width: number; height: number }): void } }).happyDOM;
    if (wide) dom.setViewport({ width: 1280, height: 800 });
    try {
      await startSession('reopen from settled');
      await said('reopen from settled');
      const session = [...t.server.sessions.values()][0]!;
      t.hub.perform('sessions.settle', { sessionId: session.id });
      await eventually(() => assert.equal(t.hub.state.servers[0]!.sessions.find(s => s.id === session.id)?.status, 'settled'));
      if (!wide) back();
      fireEvent.click(await eventually(() => byTestId('open-settled')));
      const row = await eventually(() => byTestId('session-row'));
      fireEvent.click(row.querySelector('button')!);
      await eventually(() => byTestId('message-input'));
      type('message-input', 'one more thing');
      fireEvent.click(byTestId('send'));
      await said('one more thing');
      if (wide) {
        await eventually(() => assert.equal(byTestId('show-active').getAttribute('aria-selected'), 'true'));
        await eventually(() => assert.ok(byTestId('session-row').textContent?.includes('reopen from settled')));
      } else {
        back();
        await eventually(() => byTestId('new-session'));
        assert.equal(t.router.current(), '/');
        await eventually(() => assert.ok(byTestId('session-row').textContent?.includes('reopen from settled')));
      }
    } finally { if (wide) dom.setViewport({ width: 412, height: 860 }); }
  });
}

await run('draft rows show Draft instead of a date and offer confirmed Discard', async (t) => {
  await home(t);
  fireEvent.click(byTestId('new-session'));
  type('message-input', 'draft to discard');
  back();
  const row = await eventually(() => byTestId('session-row'));
  assert.ok(row.querySelector('.session-sub')?.textContent?.includes('Draft'));
  assert.ok(!row.querySelector('.session-sub')?.textContent?.includes('ago'));
  assert.equal(row.textContent?.trim(), 'draft to discardNo project · Draft');
  fireEvent.click(byTestId('row-menu'));
  await eventually(() => byTestId('row-discard-draft'));
  gone('new-session-here');
  fireEvent.click(byTestId('row-discard-draft'));
  fireEvent.click(await eventually(() => screen.getByRole('button', { name: /^Cancel$/ })));
  await eventually(() => gone('discard-draft-confirm'));
  byTestId('session-row');
  fireEvent.click(byTestId('row-menu'));
  fireEvent.click(await eventually(() => byTestId('row-discard-draft')));
  fireEvent.click(await eventually(() => byTestId('confirm-discard-draft')));
  await eventually(() => gone('session-row'));
  assert.equal(t.server.sessions.size, 0);
});

await run('an existing session row shows unsent text and attachment drafts', async (t) => {
  await startSession('existing session');
  await said('existing session');
  const id = [...t.server.sessions.keys()][0]!;
  type('message-input', 'still writing');
  back();
  await eventually(() => assert.ok(byTestId('session-row').querySelector('.session-sub')?.textContent?.includes('Draft')));
  t.hub.saveMessageDraft('fake', id, '', [{ id: 'f', name: 'image.png', mimeType: 'image/png', size: 1 }]);
  await eventually(() => assert.ok(byTestId('session-row').querySelector('.session-sub')?.textContent?.includes('Draft')));
  t.hub.saveMessageDraft('fake', id, '');
  await eventually(() => assert.ok(!byTestId('session-row').querySelector('.session-sub')?.textContent?.includes('Draft')));
});

await run('Run now queues offline then consumes a scheduled one-off on reconnect', async (t) => {
  await home(t);
  const id = 'run-now-ui';
  t.hub.perform('sessions.create', { sessionId: id, prompt: 'run this early', config: { agent: 'fake' }, schedule: { runAt: Date.now() + 3_600_000 } });
  await eventually(() => assert.equal(t.server.sessions.get(id)?.status, 'scheduled'));
  t.router.open(`/session/fake/${id}`);
  await eventually(() => byTestId('schedule-run-now'));
  t.network.set(Network.offline);
  fireEvent.click(byTestId('schedule-run-now'));
  await eventually(() => assert.equal((byTestId('schedule-run-now') as HTMLButtonElement).disabled, true));
  assert.equal(t.server.sessions.get(id)?.status, 'scheduled');
  t.network.set(Network.online);
  await said('run this early');
  await eventually(() => gone('schedule-card'));
  assert.equal(t.server.ran.filter(c => c.op === 'sessions.runNow').length, 1);
});

await run('Run now leaves a same-session repeat at its existing next time', async (t) => {
  await home(t);
  const id = 'run-now-repeat';
  const due = Date.now() + 3_600_000;
  t.hub.perform('sessions.create', { sessionId: id, prompt: 'report', config: { agent: 'fake' }, schedule: { runAt: due, recurrence: { every: 1, unit: 'day', timeZone: 'UTC' }, repeat: 'sameSession' } });
  await eventually(() => assert.equal(t.server.sessions.get(id)?.status, 'scheduled'));
  t.router.open(`/session/fake/${id}`);
  fireEvent.click(await eventually(() => byTestId('schedule-run-now')));
  await said('report');
  await eventually(() => assert.equal(t.hub.state.servers[0]!.sessions.find(s => s.id === id)?.status, 'idle'));
  byTestId('schedule-card');
  assert.equal(t.server.sessions.get(id)?.schedule?.runAt, due);
  assert.equal(t.server.sessions.get(id)?.schedule?.repeat, 'sameSession');
});

for (const reopen of [false, true]) {
  await run(`discarding an open draft cannot be reversed by its editor (${reopen ? 'reopened' : 'new'})`, async () => {
    const dom = (window as unknown as { happyDOM: { setViewport(v: { width: number; height: number }): void } }).happyDOM;
    dom.setViewport({ width: 1280, height: 800 });
    try {
      await eventually(() => byTestId('new-session'));
      fireEvent.click(byTestId('new-session'));
      type('message-input', 'draft with a pending save');
      await eventually(() => byTestId('session-row'));
      if (reopen) {
        fireEvent.click(byTestId('open-settings'));
        fireEvent.click(byTestId('session-row').querySelector('.session-row-main')!);
        await eventually(() => byTestId('message-input'));
      }
      type('message-input', 'edited just before discarding');
      fireEvent.click(byTestId('row-menu'));
      fireEvent.click(await eventually(() => byTestId('row-discard-draft')));
      fireEvent.click(await eventually(() => byTestId('confirm-discard-draft')));
      await eventually(() => byTestId('nothing-open'));
      await settle(600); // Let the editor's pending save and unmount cleanup run.
      gone('session-row');
    } finally { dom.setViewport({ width: 412, height: 860 }); }
  });
}

await run('background work has a distinct row shape, explicit label and explanatory session note', async (t) => {
  await home(t);
  t.server.sessions.set('background-test', { id: 'background-test', title: 'Watching tests', status: 'background', config: { agent: 'fake' }, createdAt: 1, lastActivityAt: 1, lastSequence: 0 });
  t.server.announceChanged('sessions');
  const row = await eventually(() => byTestId('session-row'));
  assert.ok(row.querySelector('.shape-background'));
  assert.ok(row.textContent?.includes('Background work'));
  fireEvent.click(row.querySelector('.session-row-main')!);
  await eventually(() => byTestId('background-note'));
  assert.equal(byTestId('background-note').querySelectorAll('.waiting-dots.tone-background').length, 1);
  assert.ok(byTestId('session-subtitle').textContent?.includes('Waiting on background work'));
});

await run('background work the server can name is named in the row, subtitle and note, and follows changes', async (t) => {
  await home(t);
  const session = { id: 'named-test', title: 'Reviewing', status: 'background' as const, waitingFor: 'tests and 2 subagents', config: { agent: 'fake' }, createdAt: 1, lastActivityAt: 1, lastSequence: 0 };
  t.server.sessions.set(session.id, session);
  t.server.announceChanged('sessions');
  const row = await eventually(() => byTestId('session-row'));
  assert.equal(row.querySelector('.status-tag')?.textContent, 'Waiting for tests and 2 subagents');
  fireEvent.click(row.querySelector('.session-row-main')!);
  await eventually(() => byTestId('background-note'));
  assert.equal(byTestId('background-note').textContent, 'Waiting for tests and 2 subagents. The agent will continue when that finishes.');
  t.server.sessions.set(session.id, { ...session, waitingFor: 'a subagent' });
  t.server.announceChanged('sessions');
  await eventually(() => assert.ok(byTestId('session-subtitle').textContent?.includes('Waiting for a subagent')));
});

await run('session rows show bounded prompt and activity previews',async(t)=>{
 await home(t);t.server.sessions.set('preview',{id:'preview',title:'API work',status:'running',config:{agent:'fake'},createdAt:1,lastActivityAt:1,lastSequence:0,lastPrompt:'Build a health endpoint',activity:'Running tests'});t.server.announceChanged('sessions');
 const preview=await eventually(()=>byTestId('session-preview'));assert.ok(preview.textContent?.includes('Build a health endpoint'));assert.ok(preview.textContent?.includes('Running tests'));assert.equal(preview.children.length,2);
});

await run('a session row shows the question it waits on in place of the prompt and activity', async (t) => {
  await home(t);
  const session = { id: 'asking', title: 'API work', status: 'waiting' as const, config: { agent: 'fake' }, createdAt: 1, lastActivityAt: 1, lastSequence: 0, lastPrompt: 'Build a health endpoint', activity: 'Waiting for your answer' };
  t.server.sessions.set('asking', { ...session, question: 'Which checks should it run?' });
  t.server.announceChanged('sessions');
  await eventually(() => assert.equal(byTestId('session-preview').textContent, 'Which checks should it run?'));
  // Waiting for permission has no question.
  t.server.sessions.set('asking', session);
  t.server.announceChanged('sessions');
  await eventually(() => assert.equal(byTestId('session-preview').textContent, 'You: Build a health endpointWaiting for your answer'));
});

await run('search cards show query, mode, safe linked titles and Markdown summary outside the summary',async(t)=>{
 await startSession('search docs');await said('search docs');const id=[...t.server.sessions.keys()][0]!;
 t.server.emit(id,{type:'toolCall',itemId:'search',name:'WebSearch',title:'Preact hooks',searchMode:'Only example.com'});
 t.server.emit(id,{type:'toolResult',itemId:'search',output:'**Use hooks.**',searchResults:[{title:'Hooks guide',url:'https://example.com/guide/hooks/'},{title:'Unsafe',url:'javascript:alert(1)'}]});
 const card=await eventually(()=>byTestId('search-results').closest('details') as HTMLDetailsElement);card.open=true;const results=byTestId('search-results');
 const link=within(results).getByRole('link',{name:'Hooks guide'});assert.equal(link.getAttribute('href'),'https://example.com/guide/hooks/');assert.ok(!link.closest('summary'));assert.ok(results.textContent?.includes('Only example.com'));assert.ok(results.querySelector('strong'));assert.equal(within(results).queryAllByRole('link').length,1);
});

await run('pinning a session reorders it immediately offline, with no Undo',async(t)=>{
 await startSession('pin this older session');await said('pin this older session');back();
 await startSession('newer session');await said('newer session');back();
 await eventually(()=>assert.equal(screen.getAllByTestId('session-row').length,2));
 t.network.set(Network.offline);
 const row=screen.getAllByTestId('session-row').find(r=>r.textContent?.includes('pin this older'))!;
 fireEvent.click(within(row).getByTestId('row-menu'));fireEvent.click(await eventually(()=>byTestId('pin')));
 await eventually(()=>assert.ok(screen.getAllByTestId('session-row')[0]!.textContent?.includes('pin this older')));
 assert.equal(t.server.ran.filter(c=>c.op==='sessions.pin').length,0);
 gone('undo');
 t.network.set(Network.online);await eventually(()=>assert.equal(t.server.ran.filter(c=>c.op==='sessions.pin').length,1));
});


await run('a session that finished while away is unread until opened, and can be marked unread again', async (t) => {
  await startSession('read me later');
  await said('read me later');
  back();
  const id = [...t.server.sessions.keys()][0]!;
  await eventually(() => byTestId('session-row'));
  t.server.sessions.set(id, { ...t.server.sessions.get(id)!, unread: true });
  t.server.announceChanged('sessions');
  await eventually(() => byTestId('unread-dot'));
  assert.equal(byTestId('session-row').dataset.unread, 'true');

  fireEvent.click(byTestId('session-row').querySelector('.session-row-main')!);
  await said('read me later');
  await eventually(() => assert.equal(t.server.sessions.get(id)!.unread, false));
  back();
  await eventually(() => gone('unread-dot'));

  fireEvent.click(byTestId('row-menu'));
  fireEvent.click(await eventually(() => byTestId('mark-unread')));
  await eventually(() => byTestId('unread-dot'));
  await eventually(() => assert.equal(t.server.sessions.get(id)!.unread, true));
  gone('undo');

  fireEvent.click(byTestId('row-menu'));
  fireEvent.click(await eventually(() => byTestId('mark-read')));
  await eventually(() => assert.equal(t.server.sessions.get(id)!.unread, false));
  await eventually(() => gone('unread-dot'));
  gone('undo');
});

for (const wide of [false, true]) {
  await run(`marking a session unread from its own menu closes it and keeps it unread (${wide ? 'wide' : 'narrow'})`, async (t) => {
    const dom = (window as unknown as { happyDOM: { setViewport(v: { width: number; height: number }): void } }).happyDOM;
    if (wide) dom.setViewport({ width: 1280, height: 800 });
    try {
      await startSession('come back to me');
      await said('come back to me');
      const id = [...t.server.sessions.keys()][0]!;

      fireEvent.click(byTestId('session-menu'));
      fireEvent.click(await eventually(() => byTestId('mark-unread')));
      await eventually(() => gone('session-menu'));
      await eventually(() => byTestId('unread-dot'));
      await eventually(() => assert.equal(t.server.ran.filter((c) => c.op === 'sessions.unread').length, 1));
      assert.equal(t.server.sessions.get(id)!.unread, true);
      gone('undo');

      fireEvent.click(byTestId('session-row').querySelector('.session-row-main')!);
      await said('come back to me');
      await eventually(() => assert.equal(t.server.sessions.get(id)!.unread, false));
    } finally { if (wide) dom.setViewport({ width: 412, height: 860 }); }
  });
}

await run('a settled session has no Mark as unread in its own menu', async (t) => {
  await settleOne(t, 'all done');
  fireEvent.click(byTestId('open-settled'));
  fireEvent.click((await eventually(() => byTestId('session-row'))).querySelector('.session-row-main')!);
  fireEvent.click(await eventually(() => byTestId('session-menu')));
  await eventually(() => byTestId('unsettle'));
  gone('mark-unread');
});

await run('a snoozed session leaves the Active list until it is unsnoozed', async (t) => {
  await startSession('snooze me');
  await said('snooze me');
  back();
  const id = [...t.server.sessions.keys()][0]!;
  await eventually(() => byTestId('session-row'));
  absent(screen.queryByTestId('open-snoozed'), 'Snoozed chip');
  fireEvent.click(byTestId('row-menu'));
  fireEvent.click(await eventually(() => byTestId('snooze')));
  fireEvent.click(await eventually(() => byTestId('snooze-tomorrow')));
  await eventually(() => assert.ok(t.server.sessions.get(id)!.snoozedUntil! > Date.now()));
  await eventually(() => gone('session-row'));
  assert.match(byTestId('open-snoozed').textContent ?? '', /Snoozed · 1/);

  fireEvent.click(byTestId('open-snoozed'));
  await eventually(() => assert.match(byTestId('session-row').textContent ?? '', /Snoozed until Tomorrow, 09:00/));
  fireEvent.click(byTestId('row-menu'));
  fireEvent.click(await eventually(() => byTestId('unsnooze')));
  await eventually(() => assert.equal(t.server.sessions.get(id)!.snoozedUntil, undefined));
  back();
  await eventually(() => byTestId('session-row'));
  absent(screen.queryByTestId('open-snoozed'), 'Snoozed chip');
});

await run('snoozing a session from its own menu closes it, and Unsnooze there brings it back', async (t) => {
  await startSession('snooze me here');
  await said('snooze me here');
  const id = [...t.server.sessions.keys()][0]!;
  fireEvent.click(byTestId('session-menu'));
  fireEvent.click(await eventually(() => byTestId('snooze')));
  fireEvent.click(await eventually(() => byTestId('snooze-tomorrow')));
  await eventually(() => gone('session-menu'));
  await eventually(() => assert.ok(t.server.sessions.get(id)!.snoozedUntil! > Date.now()));
  await eventually(() => gone('session-row'));

  fireEvent.click(await eventually(() => byTestId('open-snoozed')));
  fireEvent.click((await eventually(() => byTestId('session-row'))).querySelector('.session-row-main')!);
  fireEvent.click(await eventually(() => byTestId('session-menu')));
  fireEvent.click(await eventually(() => byTestId('unsnooze')));
  await eventually(() => assert.equal(t.server.sessions.get(id)!.snoozedUntil, undefined));
  byTestId('session-menu');
});

await run("a session's row and its own screen have the same menu", async (t) => {
  const labels = () => screen.getAllByRole('menuitem').map((i) => i.textContent);
  await startSession('same menu');
  await said('same menu');
  const id = [...t.server.sessions.keys()][0]!;
  fireEvent.click(byTestId('session-menu'));
  const own = await eventually(labels);
  assert.deepEqual(own, ['Pin', 'Mark as unread', 'Snooze…', 'Settle', 'Rename', 'New session', 'Terminal', 'Open in VS Code', 'Copy link', 'Delete']);
  fireEvent.click(byTestId('session-menu'));
  back();
  await eventually(() => gone('session-menu'));
  await eventually(() => assert.equal(!!t.server.sessions.get(id)!.unread, false));
  fireEvent.click(await eventually(() => byTestId('row-menu')));
  assert.deepEqual(await eventually(labels), own);

  fireEvent.click(byTestId('rename'));
  type('rename-input', 'Renamed from its row');
  // The text field keeps the browser's own menu.
  assert.equal(fireEvent.contextMenu(byTestId('rename-input')), true);
  gone('context-menu');
  fireEvent.keyDown(byTestId('rename-input'), { key: 'Enter' });
  await eventually(() => assert.equal(t.server.sessions.get(id)!.title, 'Renamed from its row'));
});

await run('native chat disclosures keep their open state as content streams', async (t) => {
  await startSession('disclosures');
  await said('disclosures');
  const id = [...t.server.sessions.keys()][0]!;
  t.server.emit(id, { type: 'reasoning', itemId: 'reason-1', text: 'Considering the files' });
  t.server.emit(id, { type: 'toolCall', itemId: 'tool-1', name: 'Bash', title: 'List files' });
  const tool = await eventually(() => byTestId('tool')) as HTMLDetailsElement;
  const reasoning = byTestId('reasoning') as HTMLDetailsElement;
  const activity = byTestId('activity') as HTMLDetailsElement;
  assert.equal(activity.tagName, 'DETAILS');
  assert.equal(activity.open, false);
  activity.open = true;
  assert.equal(tool.tagName, 'DETAILS');
  assert.equal(reasoning.tagName, 'DETAILS');
  assert.equal(tool.open, false);
  assert.equal(reasoning.open, false);
  // Set the browser-owned state; happy-dom does not implement native summary activation.
  tool.open = true;
  reasoning.open = true;
  t.server.emit(id, { type: 'reasoningDelta', itemId: 'reason-1', delta: ' carefully' });
  t.server.emit(id, { type: 'toolResult', itemId: 'tool-1', output: 'files listed', isError: true });
  await eventually(() => assert.equal(tool.querySelector('pre')?.textContent, 'files listed'));
  assert.equal(tool.open, true);
  assert.equal(reasoning.open, true);
  assert.match(reasoning.textContent ?? '', /Considering the files carefully/);
  assert.equal(tool.classList.contains('tool-error'), true);
  t.server.emit(id, { type: 'toolCall', itemId: 'tool-2', name: 'Read', title: 'a.ts' });
  await eventually(() => assert.equal(allTestIds('tool').length, 2));
  assert.equal(allTestIds('activity').length, 1);
  assert.equal(activity.isConnected && activity.open, true);
});

await run('activity between messages is one bubble that says what is running, then what was done', async (t) => {
  await startSession('group it');
  await said('group it');
  const id = [...t.server.sessions.keys()][0]!;
  const label = () => byTestId('activity-text').textContent;
  t.server.emit(id, { type: 'turnStarted', turnId: 't-group' });
  t.server.emit(id, { type: 'reasoning', itemId: 'r', text: 'Hmm' });
  await eventually(() => assert.equal(label(), 'Thinking…'));
  t.server.emit(id, { type: 'toolCall', itemId: 'a', name: 'Read', title: '/p/a.ts' });
  await eventually(() => assert.equal(label(), '/p/a.ts'));
  t.server.emit(id, { type: 'toolResult', itemId: 'a', output: 'text' });
  t.server.emit(id, { type: 'plan', entries: [{ text: 'One', status: 'completed' }, { text: 'Two', status: 'pending' }] });
  t.server.emit(id, { type: 'toolCall', itemId: 'b', name: 'Bash', title: 'Run tests' });
  t.server.emit(id, { type: 'toolResult', itemId: 'b', output: 'no', isError: true });
  t.server.emit(id, { type: 'message', itemId: 'done', text: 'All done' });
  await eventually(() => assert.equal(label(), 'Read 1 file, ran 1 command'));
  assert.match(byTestId('activity-plan').textContent ?? '', /1 of 2$/);
  assert.equal(byTestId('activity-failed').textContent, '1 failed');
  assert.equal(allTestIds('activity').length, 1);
  absent(byTestId('activity').querySelector('[data-testid="assistant-message"]'), 'agent message in the activity bubble');
});

await run('the activity line changes at most once every 2 seconds, skipping what came and went in between', async (t) => {
  await startSession('go fast');
  await said('go fast');
  const id = [...t.server.sessions.keys()][0]!;
  t.server.emit(id, { type: 'turnStarted', turnId: 't-fast' });
  t.server.emit(id, { type: 'reasoning', itemId: 'r', text: 'Hmm' });
  const line = await eventually(() => byTestId('activity-summary'));
  const label = () => byTestId('activity-text').textContent;
  assert.equal(label(), 'Thinking…');
  const changes: { text: string | null; at: number }[] = [{ text: label(), at: performance.now() }];
  const observer = new MutationObserver(() => {
    if (label() !== changes.at(-1)!.text) changes.push({ text: label(), at: performance.now() });
  });
  observer.observe(line, { childList: true, characterData: true, subtree: true });
  for (let i = 1; i <= 5; i++) {
    t.server.emit(id, { type: 'toolCall', itemId: `f${i}`, name: 'Read', title: `/p/${i}.ts` });
    await settle(30);
    if (i < 5) t.server.emit(id, { type: 'toolResult', itemId: `f${i}`, output: 'text' });
  }
  // The list inside keeps up while the line waits.
  await eventually(() => assert.equal(allTestIds('tool').length, 5), 1_000);
  assert.equal(label(), 'Thinking…');
  await eventually(() => assert.equal(label(), '/p/5.ts'));
  t.server.emit(id, { type: 'toolResult', itemId: 'f5', output: 'text' });
  t.server.emit(id, { type: 'message', itemId: 'done', text: 'All done' });
  await eventually(() => assert.equal(label(), 'Read 5 files'));
  observer.disconnect();
  assert.deepEqual(changes.map((c) => c.text), ['Thinking…', '/p/5.ts', 'Read 5 files']);
  // The first change is timed from when the test saw the line, a little after it appeared.
  assert.ok(changes[1]!.at - changes[0]!.at >= 1_800, 'first change came too soon');
  assert.ok(changes[2]!.at - changes[1]!.at >= 1_900, 'second change came too soon');
});

await run('a permission request is a waiting card on the agent side, outside the activity bubble', async (t) => {
  await startSession('ask me');
  await said('ask me');
  const id = [...t.server.sessions.keys()][0]!;
  t.server.emit(id, { type: 'toolCall', itemId: 'a', name: 'Bash', title: 'Clean up' });
  t.server.emit(id, { type: 'approvalRequested', requestId: 'q', kind: 'command', title: 'Run rm?', options: [{ id: 'allow', label: 'Allow', kind: 'allow' }] });
  const card = await eventually(() => byTestId('approval'));
  assert.deepEqual([...card.classList], ['approval', 'tone-waiting']);
  assert.equal(card.closest('.row')?.classList.contains('row-agent'), true);
  assert.equal(card.closest('.activity') === null, true);
});

await run('a failed turn shows as a centred error with a link',async (t) => {
  await startSession('break it');
  await said('break it');
  const id = [...t.server.sessions.keys()][0]!;
  t.server.emit(id, { type: 'turnStarted', turnId: 't-fail' });
  t.server.emit(id, { type: 'turnEnded', turnId: 't-fail', outcome: 'failed', error: 'See https://example.com/limit' });
  const link = await eventually(() => screen.getByText('https://example.com/limit'));
  const row = link.closest('.chat-status')!;
  assert.equal(row.classList.contains('error-text'), true);
  assert.equal(row.querySelector('[role="img"]')?.getAttribute('aria-label'), 'Error');
});

await run('enum settings use a labelled native select and save the chosen value', async (t) => {
  fireEvent.click(await eventually(() => byTestId('open-settings')));
  const select = await eventually(() => screen.getByRole('combobox', { name: 'Agent used for new sessions.' })) as HTMLSelectElement;
  assert.equal(select.value, 'claude');
  assert.deepEqual([...select.options].map((o) => o.value), ['claude', 'codex']);
  fireEvent.change(select, { target: { value: 'codex' } });
  await eventually(() => assert.equal(t.server.settings.get('server:defaults.agent'), 'codex'));
});

await run('ci work has a distinct row shape, explicit label and explanatory session note', async (t) => {
  await home(t);
  t.server.sessions.set('ci-test', { id: 'ci-test', title: 'Watching tests', status: 'ci', config: { agent: 'fake' }, createdAt: 1, lastActivityAt: 1, lastSequence: 0 });
  t.server.announceChanged('sessions');
  const row = await eventually(() => byTestId('session-row'));
  assert.ok(row.querySelector('.shape-ci'));
  assert.ok(row.textContent?.includes('Waiting for CI'));
  fireEvent.click(row.querySelector('.session-row-main')!);
  await eventually(() => byTestId('ci-note'));
  assert.equal(byTestId('ci-note').querySelectorAll('.waiting-dots.tone-ci').length, 1);
  assert.ok(byTestId('session-subtitle').textContent?.includes('Waiting for CI checks'));
  assert.ok(!byTestId('ci-note').textContent?.includes('/'));
  t.server.sessions.set('ci-test', { ...t.server.sessions.get('ci-test')!, ciChecks: { done: 12, total: 15 } });
  t.server.announceChanged('sessions');
  await eventually(() => assert.ok(byTestId('ci-note').textContent?.includes('Waiting for CI checks to complete (12/15).')));
  assert.ok(byTestId('session-subtitle').textContent?.includes('Waiting for CI checks · 12/15'));
});

await run('a turn keeps the note about what the session still waits for', async (t) => {
  await home(t);
  const session = { id: 'still-test', title: 'Watching tests', status: 'running' as const, config: { agent: 'fake' }, createdAt: 1, lastActivityAt: 1, lastSequence: 0 };
  t.server.sessions.set(session.id, { ...session, stillWaitingOn: 'ci', ciChecks: { done: 3, total: 15 } });
  t.server.announceChanged('sessions');
  const row = await eventually(() => byTestId('session-row'));
  fireEvent.click(row.querySelector('.session-row-main')!);
  await eventually(() => byTestId('ci-note'));
  assert.equal(byTestId('ci-note').textContent, 'Still waiting for CI checks to complete (3/15).');
  assert.equal(byTestId('ci-note').querySelectorAll('.waiting-dots.tone-ci').length, 1);
  t.server.sessions.set(session.id, { ...session, stillWaitingOn: 'background', waitingFor: 'tests' });
  t.server.announceChanged('sessions');
  await eventually(() => assert.equal(byTestId('background-note').textContent, 'Still waiting for tests.'));
  t.server.sessions.set(session.id, session);
  t.server.announceChanged('sessions');
  await eventually(() => gone('background-note'));
});

await run('ci work shows the GitHub icon only when the checks are known to run on GitHub', async (t) => {
  await home(t);
  const ci = (ciChecks?: { done: number; total: number; provider?: string }) => {
    t.server.sessions.set('ci-icon', { id: 'ci-icon', title: 'Watching tests', status: 'ci', config: { agent: 'fake' }, createdAt: 1, lastActivityAt: 1, lastSequence: 0, ...(ciChecks ? { ciChecks } : {}) });
    t.server.announceChanged('sessions');
  };
  const icon = (testid: string) => byTestId(testid).querySelector('path')?.getAttribute('d');
  ci();
  await eventually(() => byTestId('session-row'));
  const generic = icon('session-status');
  ci({ done: 1, total: 3, provider: 'github' });
  await eventually(() => assert.notEqual(icon('session-status'), generic));
  const github = icon('session-status');
  fireEvent.click(byTestId('session-row').querySelector('.session-row-main')!);
  await eventually(() => assert.equal(icon('session-subtitle'), github));
  ci({ done: 1, total: 3, provider: 'another' });
  await eventually(() => assert.equal(icon('session-subtitle'), generic));
});
