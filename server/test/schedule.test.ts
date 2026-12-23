// Scheduled and repeating prompts: the next-run maths, and the scheduler with a fake clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Recurrence } from '../src/generated/protocol.ts';
import { nextRun } from '../src/recurrence.ts';
import { newId } from '../src/util.ts';
import { FakeClock, startServer, turnEnded, waitForEvent, waitUntil } from './helpers.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const utc = (s: string) => Date.parse(s);

test('a daily run keeps its local time through a daylight saving change', () => {
  const r: Recurrence = { every: 1, unit: 'day', timeZone: 'Europe/London' };
  const anchor = utc('2026-03-28T09:00:00Z'); // 09:00 GMT
  assert.equal(nextRun(r, anchor, anchor), utc('2026-03-29T08:00:00Z')); // 09:00 BST
  assert.equal(nextRun(r, anchor, utc('2026-10-25T12:00:00Z')), utc('2026-10-26T09:00:00Z'));
});

test('a monthly run on the 31st runs on the last day of shorter months', () => {
  const r: Recurrence = { every: 1, unit: 'month', timeZone: 'UTC' };
  const anchor = utc('2026-01-31T07:30:00Z');
  assert.equal(nextRun(r, anchor, anchor), utc('2026-02-28T07:30:00Z'));
  assert.equal(nextRun(r, anchor, utc('2026-02-28T07:30:00Z')), utc('2026-03-31T07:30:00Z'));
  assert.equal(nextRun(r, anchor, utc('2028-02-01T00:00:00Z')), utc('2028-02-29T07:30:00Z'));
});

test('a weekly run on chosen days skips the weeks in between', () => {
  // 2026-01-07 is a Wednesday. Every 2 weeks on Monday and Friday.
  const r: Recurrence = { every: 2, unit: 'week', weekdays: [1, 5], timeZone: 'America/New_York' };
  const anchor = utc('2026-01-07T14:00:00Z'); // 09:00 in New York
  const runs: number[] = [];
  let t = anchor;
  for (let i = 0; i < 4; i++) runs.push((t = nextRun(r, anchor, t)));
  assert.deepEqual(
    runs.map((x) => new Date(x).toISOString()),
    ['2026-01-09T14:00:00.000Z', '2026-01-19T14:00:00.000Z', '2026-01-23T14:00:00.000Z', '2026-02-02T14:00:00.000Z'],
  );
});

test('minute and hour repeats step from the first run, and missed runs are skipped', () => {
  const anchor = utc('2026-05-01T10:00:00Z');
  assert.equal(nextRun({ every: 15, unit: 'minute', timeZone: 'UTC' }, anchor, anchor + 20 * 60_000), anchor + 30 * 60_000);
  assert.equal(nextRun({ every: 6, unit: 'hour', timeZone: 'UTC' }, anchor, anchor + 100 * HOUR), anchor + 102 * HOUR);
  assert.equal(nextRun({ every: 1, unit: 'day', timeZone: 'UTC' }, anchor, anchor + 400 * DAY + 1), anchor + 401 * DAY);
  assert.equal(nextRun({ every: 1, unit: 'day', timeZone: 'UTC' }, anchor + DAY, anchor), anchor + DAY);
});

async function withServer(fn: (s: Awaited<ReturnType<typeof startServer>>, clock: FakeClock) => Promise<void>) {
  const clock = new FakeClock();
  const s = await startServer({ clock });
  try {
    await fn(s, clock);
  } finally {
    await s.close();
  }
}

test('a scheduled session starts at its time', () =>
  withServer(async (s, clock) => {
    const phone = await s.device();
    const sessionId = newId('s-');
    await phone.run('sessions.create', { sessionId, prompt: 'Good morning', schedule: { runAt: clock.now() + HOUR } });
    clock.advance(HOUR - 1000);
    assert.equal(s.app.store.getSession(sessionId)!.status, 'scheduled');
    await assert.rejects(phone.run('sessions.send', { sessionId, messageId: newId('m-'), text: 'early' }), /hasn't started/);
    clock.advance(1000);
    await waitForEvent(s.app, sessionId, turnEnded);
    const after = s.app.store.getSession(sessionId)!;
    assert.equal(after.schedule, undefined);
    assert.notEqual(after.status, 'scheduled');
    assert.ok(s.app.events.read(sessionId, 0).some((e) => e.body.type === 'userMessage' && e.body.text === 'Good morning'));
  }));

test('a repeat that starts a new session each time leaves the next one waiting', () =>
  withServer(async (s, clock) => {
    const phone = await s.device();
    const project = (await phone.run('projects.add', { path: s.dir })).project;
    const sessionId = newId('s-');
    const first = clock.now() + HOUR;
    await phone.run('sessions.create', { sessionId, projectId: project.id, prompt: 'Daily report', schedule: { runAt: first, recurrence: { every: 1, unit: 'day', timeZone: 'UTC' } } });
    clock.advance(HOUR);
    await waitForEvent(s.app, sessionId, turnEnded);
    assert.equal(s.app.store.getSession(sessionId)!.schedule, undefined);
    const next = s.app.store.scheduledSessions();
    assert.equal(next.length, 1);
    assert.notEqual(next[0].id, sessionId);
    assert.equal(next[0].status, 'scheduled');
    assert.equal(next[0].projectId, project.id);
    assert.equal(next[0].schedule!.runAt, first + DAY);
    assert.equal(next[0].schedule!.lastRunAt, first);
    clock.advance(DAY);
    await waitForEvent(s.app, next[0].id, turnEnded);
    assert.equal(s.app.store.scheduledSessions()[0].schedule!.runAt, first + 2 * DAY);
  }));

test('a repeat in the same session sends the prompt again', () =>
  withServer(async (s, clock) => {
    const phone = await s.device();
    const sessionId = newId('s-');
    await phone.run('sessions.create', { sessionId, prompt: 'Ping', schedule: { runAt: clock.now() + HOUR, recurrence: { every: 2, unit: 'hour', timeZone: 'UTC' }, repeat: 'sameSession' } });
    clock.advance(HOUR);
    await waitForEvent(s.app, sessionId, turnEnded);
    clock.advance(2 * HOUR);
    await waitUntil(() => s.app.events.read(sessionId, 0).filter(turnEndedEvent).length === 2);
    assert.equal(s.app.events.read(sessionId, 0).filter((e) => e.body.type === 'userMessage').length, 2);
    assert.equal(s.app.store.scheduledSessions().length, 1);
    await phone.run('sessions.schedule', { sessionId });
    clock.advance(4 * HOUR);
    assert.equal(s.app.events.read(sessionId, 0).filter((e) => e.body.type === 'userMessage').length, 2);
  }));

const turnEndedEvent = (e: { body: Parameters<typeof turnEnded>[0] }) => turnEnded(e.body);

test('a scheduled session in the trash waits until it is restored', () =>
  withServer(async (s, clock) => {
    const phone = await s.device();
    const sessionId = newId('s-');
    await phone.run('sessions.create', { sessionId, prompt: 'Later', schedule: { runAt: clock.now() + HOUR } });
    await phone.run('sessions.delete', { sessionId });
    clock.advance(2 * HOUR);
    assert.equal(s.app.store.getSession(sessionId)!.status, 'scheduled');
    assert.equal(s.app.events.read(sessionId, 0).length, 0);
    await phone.run('sessions.restore', { sessionId });
    clock.advance(0);
    await waitForEvent(s.app, sessionId, turnEnded);
  }));

/** Starts a session in `projectId` and waits for its first turn to end. */
async function started(s: Awaited<ReturnType<typeof startServer>>, phone: Awaited<ReturnType<Awaited<ReturnType<typeof startServer>>['device']>>, projectId?: string) {
  const sessionId = newId('s-');
  await phone.run('sessions.create', { sessionId, prompt: 'First', ...(projectId ? { projectId } : {}) });
  await waitForEvent(s.app, sessionId, turnEnded);
  return sessionId;
}

test('a snoozed session comes back unread at its time, and a message or settling ends a snooze early', () =>
  withServer(async (s, clock) => {
    const phone = await s.device();
    const sessionId = await started(s, phone);
    await waitUntil(() => s.app.store.getSession(sessionId)?.unread === true);
    await phone.run('sessions.unread', { sessionId, unread: false });
    await phone.run('sessions.snooze', { sessionId, until: clock.now() + HOUR });
    const active = () => s.app.store.listSessions({ view: 'active' }).some((x) => x.id === sessionId);
    assert.equal(active(), false);
    clock.advance(HOUR - 1000);
    assert.ok(s.app.store.getSession(sessionId)!.snoozedUntil);
    clock.advance(1000);
    const woken = s.app.store.getSession(sessionId)!;
    assert.equal(woken.snoozedUntil, undefined);
    assert.equal(woken.unread, true);
    assert.equal(active(), true);

    await phone.run('sessions.snooze', { sessionId, until: clock.now() + HOUR });
    await phone.run('sessions.send', { sessionId, messageId: newId('m-'), text: 'more' });
    assert.equal(s.app.store.getSession(sessionId)!.snoozedUntil, undefined);
    await waitUntil(() => s.app.store.getSession(sessionId)?.status === 'idle');
    await phone.run('sessions.snooze', { sessionId, until: clock.now() + HOUR });
    await phone.run('sessions.settle', { sessionId });
    assert.equal(s.app.store.getSession(sessionId)!.snoozedUntil, undefined);
    await assert.rejects(phone.run('sessions.snooze', { sessionId, until: clock.now() + HOUR }), /unsettled/);
  }));

const userMessages = (s: Awaited<ReturnType<typeof startServer>>, sessionId: string) => s.app.events.read(sessionId, 0).filter((e) => e.body.type === 'userMessage').length;

test('a session that waits for another to be settled starts when it is, and reopening that one changes nothing', () =>
  withServer(async (s, clock) => {
    const phone = await s.device();
    const project = (await phone.run('projects.add', { path: s.dir })).project;
    const first = await started(s, phone, project.id);
    const sessionId = newId('s-');
    await phone.run('sessions.create', { sessionId, projectId: project.id, prompt: 'Review it', schedule: { afterSettled: first } });
    clock.advance(30 * DAY);
    assert.equal(s.app.store.getSession(sessionId)!.status, 'scheduled');
    assert.equal(s.app.events.read(sessionId, 0).length, 0);
    const settle = await phone.command('sessions.settle', { sessionId: first });
    await waitForEvent(s.app, sessionId, turnEnded);
    assert.equal(s.app.store.getSession(sessionId)!.schedule, undefined);
    assert.ok(s.app.events.read(sessionId, 0).some((e) => e.body.type === 'userMessage' && e.body.text === 'Review it'));
    await phone.run('undo.run', { undoId: settle.undo!.undoId });
    await phone.run('sessions.settle', { sessionId: first });
    assert.equal(userMessages(s, sessionId), 1);
  }));

test('a session that waits for one already settled starts straight away', () =>
  withServer(async (s) => {
    const phone = await s.device();
    const first = await started(s, phone);
    await phone.run('sessions.settle', { sessionId: first });
    const sessionId = newId('s-');
    const out = await phone.run('sessions.create', { sessionId, prompt: 'Next', schedule: { afterSettled: first } });
    assert.notEqual(out.session.status, 'scheduled');
    await waitForEvent(s.app, sessionId, turnEnded);
  }));

test('a message in a started session can wait for another session to be settled', () =>
  withServer(async (s) => {
    const phone = await s.device();
    const first = await started(s, phone);
    const second = await started(s, phone);
    const out = await phone.run('sessions.schedule', { sessionId: second, prompt: 'Now the docs', schedule: { afterSettled: first } });
    assert.equal(out.session.status, 'idle');
    // Undoing a stop puts the same kind of schedule back.
    const cleared = await phone.command('sessions.schedule', { sessionId: second });
    await phone.run('undo.run', { undoId: cleared.undo!.undoId });
    assert.equal(s.app.store.getSession(second)!.schedule?.afterSettled, first);
    await phone.run('sessions.settle', { sessionId: first });
    await waitUntil(() => userMessages(s, second) === 2);
    assert.equal(s.app.store.getSession(second)!.schedule, undefined);
  }));

test('a waiting session keeps waiting while the other is in the trash or deleted', () =>
  withServer(async (s, clock) => {
    const phone = await s.device();
    const first = await started(s, phone);
    const sessionId = newId('s-');
    await phone.run('sessions.create', { sessionId, prompt: 'After', schedule: { afterSettled: first } });
    // Moving a session to the trash settles it, which doesn't count.
    await phone.run('sessions.delete', { sessionId: first });
    await phone.run('sessions.restore', { sessionId: first });
    clock.advance(HOUR);
    assert.equal(s.app.store.getSession(sessionId)!.status, 'scheduled');
    await phone.run('sessions.reopen', { sessionId: first });
    await phone.run('sessions.settle', { sessionId: first });
    await waitForEvent(s.app, sessionId, turnEnded);

    const third = await started(s, phone);
    const waiting = newId('s-');
    await phone.run('sessions.create', { sessionId: waiting, prompt: 'After', schedule: { afterSettled: third } });
    await phone.run('sessions.delete', { sessionId: third });
    await phone.run('sessions.purge', { sessionId: third });
    clock.advance(HOUR);
    assert.equal(s.app.store.getSession(waiting)!.status, 'scheduled');
    assert.equal(s.app.store.getSession(waiting)!.schedule?.afterSettled, third);
  }));

test('a waiting session in the trash is not started when the other is settled', () =>
  withServer(async (s) => {
    const phone = await s.device();
    const first = await started(s, phone);
    const sessionId = newId('s-');
    await phone.run('sessions.create', { sessionId, prompt: 'After', schedule: { afterSettled: first } });
    await phone.run('sessions.delete', { sessionId });
    await phone.run('sessions.settle', { sessionId: first });
    assert.equal(s.app.store.getSession(sessionId)!.status, 'scheduled');
    assert.equal(s.app.events.read(sessionId, 0).length, 0);
  }));

test('a session to wait for must be another one in the same project, outside the trash, not waiting in a loop', () =>
  withServer(async (s) => {
    const phone = await s.device();
    const project = (await phone.run('projects.add', { path: s.dir })).project;
    const home = await started(s, phone);
    const inProject = await started(s, phone, project.id);
    const create = (schedule: object, projectId?: string) => phone.run('sessions.create', { sessionId: newId('s-'), prompt: 'x', schedule, ...(projectId ? { projectId } : {}) });
    await assert.rejects(create({ afterSettled: home }, project.id), /same project/);
    await assert.rejects(create({ afterSettled: 's-missing' }), /no session/);
    await assert.rejects(create({ afterSettled: home, runAt: Date.now() }), /runs once/);
    await assert.rejects(phone.run('sessions.schedule', { sessionId: home, prompt: 'x', schedule: { afterSettled: home } }), /itself/);

    const a = newId('s-');
    await phone.run('sessions.create', { sessionId: a, projectId: project.id, prompt: 'A', schedule: { afterSettled: inProject } });
    const b = newId('s-');
    await phone.run('sessions.create', { sessionId: b, projectId: project.id, prompt: 'B', schedule: { afterSettled: a } });
    await assert.rejects(phone.run('sessions.schedule', { sessionId: a, schedule: { afterSettled: b } }), /already waiting/);

    await phone.run('sessions.delete', { sessionId: inProject });
    await assert.rejects(create({ afterSettled: inProject }, project.id), /in the trash/);
  }));

test('runs missed while the server was off run once when it starts', async () => {
  const clock = new FakeClock();
  const first = await startServer({ clock });
  const phone = await first.device();
  const sessionId = newId('s-');
  const runAt = clock.now() + HOUR;
  await phone.run('sessions.create', { sessionId, prompt: 'Tick', schedule: { runAt, recurrence: { every: 1, unit: 'hour', timeZone: 'UTC' }, repeat: 'sameSession' } });
  await first.stopForRestart();
  clock.t += 5 * HOUR + 1000;
  const second = await startServer({ clock, dir: first.dir });
  try {
    clock.advance(0);
    await waitForEvent(second.app, sessionId, turnEnded);
    assert.equal(second.app.events.read(sessionId, 0).filter((e) => e.body.type === 'userMessage').length, 1);
    // Due runs at +0h to +4h after runAt: one runs now, and the next is the first still to come.
    assert.equal(second.app.store.getSession(sessionId)!.schedule!.runAt, runAt + 5 * HOUR);
  } finally {
    await second.close();
  }
});

test('usage-reset schedules resolve the selected agent once and run at the saved boundary', async () => {
  const clock = new FakeClock();
  const calls: unknown[] = [];
  const at = clock.now() + HOUR;
  const s = await startServer({ clock, usageReset: async (...args) => { calls.push(args); return at; } });
  try {
    const phone = await s.device();
    const sessionId = newId('s-');
    await phone.run('sessions.create', { sessionId, prompt: 'After reset', schedule: { afterUsageReset: 'weekly' } });
    assert.deepEqual(calls, [['fake', 'weekly', clock.now()]]);
    assert.equal(s.app.store.getSession(sessionId)!.schedule!.runAt, at);
    clock.advance(HOUR - 1);
    assert.equal(s.app.store.getSession(sessionId)!.status, 'scheduled');
    clock.advance(1);
    await waitForEvent(s.app, sessionId, turnEnded);
    assert.equal(s.app.store.getSession(sessionId)!.schedule, undefined);
    assert.equal(calls.length, 1);
  } finally { await s.close(); }
});

test('usage reset lookup failure leaves no session and incompatible timing is rejected', async () => {
  const s = await startServer({ usageReset: async () => { throw new Error('Reset unavailable'); } });
  try {
    const phone = await s.device();
    const sessionId = newId('s-');
    await assert.rejects(phone.run('sessions.create', { sessionId, prompt: 'Later', schedule: { afterUsageReset: 'periodic' } }), /Reset unavailable/);
    assert.equal(s.app.store.getSession(sessionId), undefined);
    await assert.rejects(phone.run('sessions.create', { sessionId, prompt: 'Later', schedule: { afterUsageReset: 'periodic', runAt: Date.now() } }), /no other timing/);
  } finally { await s.close(); }
});
for (const repeat of ['sameSession', 'newSession'] as const) {
  test(`Run now adds an early run and preserves the next ${repeat} occurrence`, () => withServer(async (s, clock) => {
    const phone = await s.device();
    const sessionId = newId('s-');
    const due = clock.now() + HOUR;
    await phone.run('sessions.create', { sessionId, prompt: 'Extra report', schedule: { runAt: due, recurrence: { every: 1, unit: 'day', timeZone: 'UTC' }, repeat } });
    const commandId = newId('run-now-');
    const result = await phone.command('sessions.runNow', { sessionId }, commandId);
    assert.equal(result.ok, true);
    await waitForEvent(s.app, sessionId, turnEnded);
    const upcoming = s.app.store.scheduledSessions();
    assert.equal(upcoming.length, 1);
    assert.equal(upcoming[0]!.schedule!.runAt, due);
    assert.equal(upcoming[0]!.schedule!.repeat, repeat);
    assert.equal(upcoming[0]!.id === sessionId, repeat === 'sameSession');
    const duplicate = await phone.command('sessions.runNow', { sessionId }, commandId);
    assert.equal(duplicate.duplicate, true);
    assert.equal(s.app.events.read(sessionId, 0).filter(e => e.body.type === 'userMessage').length, 1);
    clock.advance(HOUR);
    await waitUntil(() => s.app.events.read(upcoming[0]!.id, 0).filter(e => e.body.type === 'userMessage').length === (repeat === 'sameSession' ? 2 : 1));
    assert.equal(s.app.store.scheduledSessions()[0]!.schedule!.runAt, due + DAY);
  }));
}

test('Run now consumes a one-off and sends its attachment bytes', () => withServer(async (s, clock) => {
  const phone = await s.device();
  const sessionId = newId('s-');
  await phone.run('sessions.create', { sessionId, prompt: 'Read this', attachments: [{ id: 'manual-file', name: 'note.txt', mimeType: 'text/plain', data: Buffer.from('remember this').toString('base64') }], schedule: { runAt: clock.now() + HOUR } });
  await phone.run('sessions.runNow', { sessionId });
  await waitForEvent(s.app, sessionId, turnEnded);
  assert.equal(s.app.store.getSession(sessionId)!.schedule, undefined);
  const event = s.app.events.read(sessionId, 0).find(e => e.body.type === 'userMessage')!;
  assert.ok(event.body.type === 'userMessage' && event.body.attachments?.some(a => a.name === 'note.txt'));
  clock.advance(HOUR);
  assert.equal(s.app.events.read(sessionId, 0).filter(e => e.body.type === 'userMessage').length, 1);
}));
