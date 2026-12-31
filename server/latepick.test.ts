// A click on a card that is answered or closed already (#6942): an outbox resend after a reconnect, or a window that
// still shows the card. Every card type refuses it by the one check (staleClick in asks.ts).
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

test('a click on an answered or closed card is refused and adds nothing to the chat, for every card type', async () => {
  const options = [{ label: 'Go', reply: 'go' }], commands = [{ label: 'Run', command: 'true' }];
  const kinds: [string, object, string, object][] = [
    ['a question', { options }, 'reply', { text: 'go' }],
    ['a remind option', { options: [{ label: 'Later', kind: 'remind', at: '+1h' }] }, 'remind', { option: 0 }],
    ['a command', { commands }, 'command', { index: 0 }],
    ['a command on the phones', { commands }, 'card-command', { index: 0 }],
    ['a tickbox', { tick: { label: 'Report', on: true } }, 'card-tick', { on: false }],
    ['a GitHub report', { report: 'r1', options: [{ label: 'Not now', reply: 'report-no' }] }, 'reply', { text: 'report-no' }],
    ['a suggestion', { options, proposal: { kind: 'split', title: 'x', brief: 'y' } }, 'reply', { text: 'go' }],
    ["a teammate's message", { options, proposal: { kind: 'teammate', from: 'bob', to: 'ann', request: { action: 'reply', body: {} } } }, 'reply', { text: 'go' }],
    ['a next step', { kind: 'done', summary: 'Done', nextSteps: [{ label: 'Go', kind: 'here' }] }, 'next', { index: 0 }],
  ];
  for (const [name, extra, action, body] of kinds) {
    for (const state of [action === 'next' ? { chosen: 0 } : { answered: true }, { closed: 'Replaced by a newer card.' }]) {
      const t = store.createTask({ prompt: 'x', cwd: dir, model: 'opus' });
      const card = store.addEvent(t.id, { kind: 'ask', question: 'Now?', options: [], links: [], commands: [], ...extra, ...state } as never);
      const before = JSON.stringify(store.getEvents(t.id));
      const r = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/${action}`, { askId: card.id, ...body });
      assert.equal(r.status, 409, `${name}: ${JSON.stringify(state)}`);
      assert.equal(JSON.stringify(store.getEvents(t.id)), before, name);
    }
  }
});
