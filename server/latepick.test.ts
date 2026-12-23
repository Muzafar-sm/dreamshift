// A pick for a question card that is answered or closed already (#6942): an outbox resend after a reconnect, or a window
// that still shows the card. It is refused, so the agent never hears it after the newer answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-latepick-'));
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');

const store = await import('./store.ts');
const { callApi } = await import('./tools.ts');
const { LOCAL_CTX } = await import('./ctx.ts');

type Ask = Extract<ReturnType<typeof store.getEvents>[number], { kind: 'ask' }>;
const YES = 'Yes, deploy to production.', NO = 'No, do not deploy.';
const card = (extra: object = {}) => {
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'opus' });
  store.updateTask(t.id, { status: 'input', pending: 'ask' });
  const a = store.addEvent(t.id, { kind: 'ask', question: 'Deploy now?', options: [{ label: 'Yes', reply: YES }, { label: 'No', reply: NO }], links: [], commands: [], ...extra } as never);
  return { id: t.id, ask: a.id };
};
/** The card answered with `text`, as the store has it after a restart (nothing in memory). */
const answeredWith = (c: { id: string; ask: string }, text: string) => {
  store.addEvent(c.id, { kind: 'user', text, by: 'person', mode: 'continue' });
  store.patchEvent(c.id, c.ask, { answered: true });
};
const pick = (c: { id: string; ask: string }, text: string, more: object = {}, ctx: Parameters<typeof callApi>[0] = LOCAL_CTX) =>
  callApi(ctx, 'POST', `/api/tasks/${c.id}/reply`, { text, mode: 'continue', askId: c.ask, ...more });
const said = (id: string) => store.getEvents(id).filter((e) => e.kind === 'user' && e.by === 'person').map((e) => (e as { text: string }).text);
const askOf = (c: { id: string; ask: string }) => store.getEvents(c.id).find((e): e is Ask => e.id === c.ask)!;
const errorOf = (r: { body: unknown }) => (r.body as { error?: string }).error;

test('a different pick after the answer is refused and changes nothing: the chat stays in Archive, its reminder too', async () => {
  const c = card();
  answeredWith(c, NO);
  store.updateTask(c.id, { status: 'archived', pending: null, remindAt: Date.now() + 3_600_000 });
  const before = JSON.stringify(store.getTask(c.id));
  const r = await pick(c, YES);
  assert.equal(r.status, 409);
  assert.equal(errorOf(r), 'This card was already answered.');
  assert.deepEqual(said(c.id), [NO]);
  assert.equal(JSON.stringify(store.getTask(c.id)), before);
});

test('every form a client sends a pick in is refused', async () => {
  const several = `I pick several of the options:\n- ${YES}\n- ${NO}`;
  const more = [{ question: 'Which region?', options: [{ label: 'EU' }] }];
  const fields = [{ label: 'Version' }];
  for (const [name, extra, text, body] of [
    ['option + note', {}, YES, { note: 'but only the API' }],
    ['several', { multi: true }, several, {}],
    ['a card with pages', { more }, '1. Deploy now?\n→ Yes\n\n2. Which region?\n→ EU', {}],
    ['Skip', {}, '(skipped)', {}],
    ['Skip + note', {}, '(skipped)', { note: 'later' }],
    ['option on a form', { fields }, `Version: 1.2\n${YES}`, {}],
    ['option + note on a form (Android)', { fields }, `Version: 1.2\n${YES}\n\nonly the API`, {}],
  ] as const) {
    const c = card(extra);
    answeredWith(c, NO);
    assert.equal((await pick(c, text, body)).status, 409, name);
    assert.deepEqual(said(c.id), [NO], name);
  }
});

test('a pick on a card the agent closed is refused', async () => {
  const c = card();
  store.patchEvent(c.id, c.ask, { answered: true, closed: 'Replaced by a newer card.' });
  const r = await pick(c, YES);
  assert.equal(r.status, 409);
  assert.equal(errorOf(r), 'This card is closed.');
  assert.deepEqual(said(c.id), []);
});

test('the same pick again is fine and sends nothing, also after a restart', async () => {
  const c = card();
  answeredWith(c, `${YES}\n\nbut only the API`);
  assert.equal((await pick(c, YES, { note: 'but only the API' })).status, 200);
  assert.equal(said(c.id).length, 1);
  // The same option with another note is another answer.
  assert.equal((await pick(c, YES)).status, 409);
  assert.equal(said(c.id).length, 1);
  // Not the same pick: a later card of the chat was answered with these words, this one with others.
  const d = card();
  answeredWith(d, NO);
  const newer = store.addEvent(d.id, { kind: 'ask', question: 'And staging?', options: [{ label: 'Yes', reply: YES }], links: [], commands: [] } as never);
  answeredWith({ id: d.id, ask: newer.id }, YES);
  assert.equal((await pick(d, YES)).status, 409);
});

test('what counts as the same pick', async () => {
  const again = async (setup: (c: { id: string; ask: string }) => void, body: object = {}) => {
    const c = card();
    setup(c);
    const before = said(c.id);
    const r = await pick(c, YES, body);
    assert.deepEqual(said(c.id), before, 'the agent never hears it');
    return r.status;
  };
  const person = (c: { id: string; ask: string }, text: string, more: object = {}) => {
    store.addEvent(c.id, { kind: 'user', text, by: 'person', mode: 'continue', ...more } as never);
    store.patchEvent(c.id, c.ask, { answered: true });
  };
  assert.equal(await again((c) => person(c, 'go ahead')), 409, 'answered in typed words');
  assert.equal(await again((c) => person(c, YES), { note: 'but only the API' }), 409, 'a new note is never dropped behind a 200');
  assert.equal(await again((c) => person(c, YES, { person: 'bob' })), 200, 'someone else picked the same');
  assert.equal(await again((c) => person(c, YES, { voice: { id: 'v', seconds: 1, state: 'done', text: YES } })), 200, 'a voice message with the same words');
  assert.equal(await again((c) => person(c, 'yes go', { voice: { id: 'v', seconds: 1, state: 'done', text: 'yes go' } })), 409, 'another voice message');
  // A reminder (or a command card's last result) answers the card with Dreamshift's own message.
  const reminder = (c: { id: string; ask: string }) => {
    store.addEvent(c.id, { kind: 'user', text: `[The reminder is due.]\n${YES}`, by: 'system', mode: 'continue' });
    store.patchEvent(c.id, c.ask, { answered: true });
  };
  assert.equal(await again(reminder), 409, 'a reminder answered it');
  assert.equal(await again((c) => {
    reminder(c);
    const newer = store.addEvent(c.id, { kind: 'ask', question: 'And staging?', options: [{ label: 'Yes', reply: YES }], links: [], commands: [] } as never);
    person({ id: c.id, ask: newer.id }, YES);
  }), 409, 'the same words answered a later card, not this one');
  assert.equal(await again((c) => store.patchEvent(c.id, c.ask, { answered: true })), 409, 'no answer found');
});

test('two picks at the same moment: the first one counts, only it reaches the agent', async () => {
  const c = card();
  const rs = await Promise.all([pick(c, NO), pick(c, YES), pick(c, NO)]);
  assert.deepEqual(rs.map((r) => r.status), [200, 409, 200]);
  assert.deepEqual(said(c.id), [NO]);
});

test('typed words that carry the card, and a note of another agent, still go through', async () => {
  for (const text of ['Yes, but only the API', `${YES}\n\nThe API first.`, 'What are the options again?']) {
    const c = card();
    answeredWith(c, NO);
    assert.equal((await pick(c, text)).status, 200, text);
    assert.deepEqual(said(c.id), [NO, text]);
  }
  // Cards Dreamshift answers itself (a suggestion, a sign-in) keep their own rules.
  for (const extra of [{ proposal: { kind: 'split' } }, { signIn: { github: { state: 'waiting' } } }, { report: 'r1' }]) {
    const own = card(extra);
    answeredWith(own, NO);
    assert.equal((await pick(own, '(skipped)')).status, 200, JSON.stringify(extra));
  }
  const c = card(), other = card();
  answeredWith(c, NO);
  assert.equal((await pick(c, YES, {}, { person: null, actor: { kind: 'system' }, via: other.id })).status, 200);
  assert.deepEqual(said(c.id), [NO]);
  assert.ok(store.getEvents(c.id).some((e) => e.kind === 'user' && e.by === 'system' && e.text.includes('A note from the agent')));
});

test('a pick on an open card answers it once', async () => {
  const c = card();
  assert.equal((await pick(c, YES)).status, 200);
  assert.deepEqual(said(c.id), [YES]);
  assert.equal(askOf(c).answered, true);
});

test('a pick that could not be sent leaves the card free for another one', async () => {
  const c = card();
  const off = store.onChange((m) => {
    const ev = m as { type?: string; taskId?: string; event?: { kind?: string } };
    if (ev.type !== 'event' || ev.taskId !== c.id || ev.event?.kind !== 'user') return;
    off();
    throw new Error('the send fails');
  });
  await pick(c, NO);
  await new Promise((r) => setImmediate(r));
  assert.ok(!askOf(c).answered, 'nothing answered the card');
  assert.equal((await pick(c, YES)).status, 200);
  assert.equal(askOf(c).answered, true);
});

test('an answer that waits for room on the server holds the card too', async () => {
  const c = card();
  store.addEvent(c.id, { kind: 'user', text: NO, by: 'person', mode: 'continue' });
  store.updateTask(c.id, { status: 'working', pending: null, placeWait: { since: Date.now(), reason: 'busy', text: NO, mode: 'continue', askId: c.ask } as never });
  assert.equal((await pick(c, YES)).status, 409);
  assert.equal((await pick(c, NO)).status, 200);
  assert.deepEqual(said(c.id), [NO]);
});
