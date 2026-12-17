import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clickNeedsYes, isDangerousName, keyNeedsYes, type Element } from './desktop-guard.ts';

const el = (name: string, type = 'Button', window = 'Notes'): Element => ({ name, type, window });

test('send, pay, delete and install buttons ask, in both languages', () => {
  for (const name of ['Send', 'Pay now', 'Delete file', 'Install', 'Pošalji', 'Plati karticom', 'Obriši sve', 'Инсталирај', 'Empty Recycle Bin', 'Submit order']) {
    assert.ok(clickNeedsYes(el(name)), name);
  }
  for (const name of ['Open', 'Otkaži', 'Next', 'Sender', 'Postavke', 'Display']) assert.equal(isDangerousName(name), false, name);
});

test('what cannot be read asks; an ordinary pane does not', () => {
  assert.ok(clickNeedsYes(null));
  assert.ok(clickNeedsYes(el('', 'Button')));
  assert.equal(clickNeedsYes(el('', 'Pane')), null);
});

test('keys: Ctrl+Enter, Shift+Delete, Enter in a chat, Delete on a list; typing keys stay free', () => {
  assert.ok(keyNeedsYes('ctrl+enter', el('', 'Edit')));
  assert.ok(keyNeedsYes('shift+delete', el('', 'Edit')));
  assert.ok(keyNeedsYes('enter', el('Message', 'Edit', 'WhatsApp')));
  assert.ok(keyNeedsYes('delete', el('report.docx', 'ListItem')));
  assert.ok(keyNeedsYes('space', el('Send')));
  assert.ok(keyNeedsYes('enter', null));
  assert.equal(keyNeedsYes('enter', el('Search', 'Edit', 'Explorer')), null);
  assert.equal(keyNeedsYes('delete', el('', 'Edit')), null);
  assert.equal(keyNeedsYes('space', el('', 'Edit')), null);
  assert.equal(keyNeedsYes('ctrl+s', null), null);
  assert.ok(keyNeedsYes('alt+s', el('', 'Edit', 'RE: ponuda - Outlook')));
  assert.equal(keyNeedsYes('alt+s', el('', 'Edit', 'Notes')), null);
});
