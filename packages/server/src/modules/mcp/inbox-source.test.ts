/**
 * `team.read_inbox` — generic `source` block (connectors v2 §4.4, step 4).
 * Pre-v2 only Discord messages carried an origin: a Slack `thread_ts` pushed by
 * a plugin was LOST for the lead. Now every connector kind is projected, with
 * the connection id the lead copies into `connector.send`.
 */

import { describe, it, expect } from 'vitest';
import { projectInboxSource } from './tools.js';

describe('projectInboxSource', () => {
  it('projects a Slack message with its thread and connection', () => {
    const src = projectInboxSource(
      {
        sourceKind: 'slack',
        sourceMessageId: '1712.0002',
        threadId: '1712.0001',
        connectorId: 'cn_slackops1',
        authorId: 'U1',
        authorName: 'alice',
      },
      (id) => (id === 'cn_slackops1' ? 'Slack #ops' : undefined),
    );
    expect(src).toEqual({
      kind: 'slack',
      connector_id: 'cn_slackops1',
      connector_label: 'Slack #ops',
      message_id: '1712.0002',
      thread_id: '1712.0001',
      author_id: 'U1',
      author: 'alice',
    });
    expect(src.discord_message_id).toBeUndefined();
  });

  it('keeps the discord_message_id alias for Discord', () => {
    const src = projectInboxSource({
      sourceKind: 'discord',
      sourceMessageId: '123',
      threadId: '456',
      threadName: 'fil',
    });
    expect(src).toMatchObject({
      kind: 'discord',
      message_id: '123',
      discord_message_id: '123',
      thread_id: '456',
      thread_name: 'fil',
    });
  });
});
