// Interaction events: the classic Chat app envelope and the Workspace add-on
// envelope normalize to one shape; anything unexpected is ignored.

import { describe, it, expect } from 'vitest';
import { decodePubSubData, parseChatEvent } from '../lib/events.js';
import { ALICE, SPACE_1, clickEvent, messageEvent } from './fakes.js';

describe('parseChatEvent', () => {
  it('classic MESSAGE: author = sender, text without the app mention', () => {
    const ev = parseChatEvent(messageEvent({ text: '@swarm fais X', argumentText: ' fais X', threadReply: true }));
    expect(ev).toMatchObject({ kind: 'message', space: SPACE_1, text: 'fais X', threadReply: true, isDm: false });
    expect(ev.user).toMatchObject({ id: ALICE.id, resource: `users/${ALICE.id}`, displayName: 'Alice', isBot: false });
    expect(ev.messageName).toMatch(/^spaces\/AAAAspace1\/messages\//);
    expect(ev.threadName).toMatch(/^spaces\/AAAAspace1\/threads\//);
  });

  it('an empty argumentText falls back to the text; a DM is recognised', () => {
    const ev = parseChatEvent(messageEvent({ text: 'salut', argumentText: '  ', spaceType: 'DIRECT_MESSAGE' }));
    expect(ev.text).toBe('salut');
    expect(ev.isDm).toBe(true);
  });

  it('a bot sender is flagged', () => {
    expect(parseChatEvent(messageEvent({ bot: true })).user?.isBot).toBe(true);
  });

  it('classic CARD_CLICKED: function and parameters, the clicker as user', () => {
    const ev = parseChatEvent(clickEvent(`${SPACE_1}/messages/card1`, 'deny'));
    expect(ev.kind).toBe('click');
    expect(ev.action).toEqual({ fn: 'swarm_approval', params: { approvalId: 'ap_1', decision: 'deny' } });
    expect(ev.messageName).toBe(`${SPACE_1}/messages/card1`);
    expect(ev.user?.id).toBe(ALICE.id);
  });

  it('classic CARD_CLICKED with only action.parameters (older payload)', () => {
    const raw = clickEvent(`${SPACE_1}/messages/card1`, 'approve');
    delete raw.common;
    expect(parseChatEvent(raw).action).toEqual({ fn: 'swarm_approval', params: { approvalId: 'ap_1', decision: 'approve' } });
  });

  it('Workspace add-on envelopes: message and button click', () => {
    const user = { name: `users/${ALICE.id}`, displayName: 'Alice', type: 'HUMAN' };
    const msg = parseChatEvent({
      commonEventObject: { hostApp: 'CHAT' },
      chat: {
        user,
        eventTime: '2026-12-14T10:00:00Z',
        messagePayload: {
          space: { name: SPACE_1, spaceType: 'SPACE' },
          message: { name: `${SPACE_1}/messages/a1`, sender: user, text: '@app hi', argumentText: 'hi', thread: { name: `${SPACE_1}/threads/a1` } },
        },
      },
    });
    expect(msg).toMatchObject({ kind: 'message', text: 'hi', space: SPACE_1 });
    const click = parseChatEvent({
      commonEventObject: { invokedFunction: 'swarm_approval', parameters: { approvalId: 'ap_9', decision: 'approve_always' } },
      chat: { user, buttonClickedPayload: { space: { name: SPACE_1 }, message: { name: `${SPACE_1}/messages/c9` } } },
    });
    expect(click).toMatchObject({ kind: 'click', action: { fn: 'swarm_approval', params: { approvalId: 'ap_9', decision: 'approve_always' } } });
  });

  it('ADDED_TO_SPACE / REMOVED_FROM_SPACE', () => {
    expect(parseChatEvent({ type: 'ADDED_TO_SPACE', space: { name: SPACE_1, spaceType: 'SPACE' }, user: { name: `users/${ALICE.id}` } }).kind).toBe('added');
    expect(parseChatEvent({ type: 'REMOVED_FROM_SPACE', space: { name: SPACE_1 } }).kind).toBe('removed');
  });

  it('unknown types, missing or forged space names are ignored', () => {
    expect(parseChatEvent({ type: 'WIDGET_UPDATED', space: { name: SPACE_1 } }).kind).toBe('ignored');
    expect(parseChatEvent({ type: 'MESSAGE', space: { name: 'spaces/../x' } }).kind).toBe('ignored');
    expect(parseChatEvent(null).kind).toBe('ignored');
    expect(parseChatEvent({ type: 'MESSAGE' }).kind).toBe('ignored');
  });
});

describe('decodePubSubData', () => {
  it('JSON objects only', () => {
    expect(decodePubSubData(Buffer.from('{"a":1}'))).toEqual({ a: 1 });
    expect(decodePubSubData(Buffer.from('not json'))).toBeNull();
    expect(decodePubSubData(Buffer.from('[1]'))).toBeNull();
    expect(decodePubSubData(undefined)).toBeNull();
  });
});
