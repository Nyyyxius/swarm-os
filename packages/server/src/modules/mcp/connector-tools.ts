/**
 * Generic channel tools — `connector.list / send / react / create_thread`
 * (connectors v2 §4.5, decision 5).
 *
 * ONE gesture for the LLM whatever the platform: the lead answers « au bon
 * endroit » by copying `source.connector_id` (and `message_id` / `thread_id`)
 * from `team.read_inbox` into `connector.send`. Every call targets a
 * connection WIRED for the calling team (`Spawner.wiredConnection`). The
 * `thread_id` / `reply_to` / `message_id` an agent passes are checked by the
 * PROVIDER against the connection's channel (contract obligation; the built-in
 * Discord refuses a thread that is not a thread of its channel, the channel id
 * itself included — security M3), so a session cannot post into another
 * channel the bot can see.
 *
 * Target resolution without `connector_id`: the single connection able to do
 * the job is used implicitly; several → `AMBIGUOUS_CONNECTOR` with the ids
 * (never a silent « first found »); none → `NO_CONNECTOR`.
 *
 * Long text is split BY THE HOST at the type's `maxMessageLength`
 * (`chunkMessage`) — the lead no longer chunks by hand.
 *
 * Permissions mirror the Discord tools they generalise: `send` is the lead's,
 * or a worker's inside a thread (`requireLeadOrThread`); `react` is open to any
 * session but the emoji is allow-listed (approval emojis reserved);
 * `create_thread` is lead-only; `list` is read-only and open.
 */

import { z } from 'zod';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Connector } from '../roles/index.js';
import { isConnectorEnabled, connectorString } from '../roles/index.js';
import {
  V1ProviderAdapter,
  DEFAULT_MAX_MESSAGE_LENGTH,
} from '../plugins/connector-registry.js';
import type {
  ChannelConnectorProviderV2,
  ConnectorCapabilities,
} from '../plugins/api-types.js';
import {
  ok,
  logCall,
  requireLead,
  requireLeadOrThread,
  assertAllowedReactionEmoji,
  DEFAULT_REACTION_EMOJI,
  type ToolContext,
} from './tools.js';

/** Upper bound on one `connector.send` text — a runaway lead cannot flood a channel. */
export const CONNECTOR_SEND_MAX_CHARS = 20_000;

/**
 * Split `text` into chunks of at most `max` characters, preferring a paragraph
 * break, then a line break, then a space, and never leaving a ``` code fence
 * open across chunks (it is closed at the end of one chunk and reopened at the
 * start of the next). Never returns an empty chunk. Pure.
 */
export function chunkMessage(text: string, max: number): string[] {
  const limit = Math.max(50, Math.floor(max));
  if (text.length <= limit) return text.length > 0 ? [text] : [];
  const FENCE_ROOM = 8; // "\n```" closing + "```\n" reopening
  const out: string[] = [];
  let rest = text;
  let reopen = '';
  while (rest.length > 0) {
    const body = reopen + rest;
    if (body.length <= limit) {
      if (body.trim().length > 0) out.push(body);
      break;
    }
    const budget = limit - FENCE_ROOM;
    let cut = -1;
    for (const sep of ['\n\n', '\n', ' ']) {
      const idx = body.lastIndexOf(sep, budget);
      if (idx > budget * 0.5) {
        cut = idx;
        break;
      }
    }
    if (cut <= reopen.length) cut = budget; // hard cut (no separator in reach)
    let chunk = body.slice(0, cut);
    // Skip the separator we cut on (one space / newline), keep indentation.
    rest = body.slice(cut).replace(/^(\n\n|\n| )/, '');
    const fences = (chunk.match(/```/g) ?? []).length;
    if (fences % 2 === 1) {
      chunk = `${chunk.replace(/\s+$/, '')}\n\`\`\``;
      reopen = '```\n';
    } else {
      reopen = '';
    }
    if (chunk.trim().length > 0) out.push(chunk);
  }
  return out;
}

interface ResolvedTarget {
  connector: Connector;
  provider: ChannelConnectorProviderV2;
  capabilities: ConnectorCapabilities;
}

type Need = 'send' | 'react' | 'thread';

/** Can this connection post at all? (webhook-only Discord / v1 without seam cannot). */
function canSend(c: Connector, provider: ChannelConnectorProviderV2): boolean {
  if (provider instanceof V1ProviderAdapter) return typeof provider.inner.sendToOrchChannel === 'function';
  if (c.type === 'discord') return !!(connectorString(c, 'botToken') && connectorString(c, 'channelId'));
  return true;
}

function able(t: ResolvedTarget, need: Need): boolean {
  if (!canSend(t.connector, t.provider)) return false;
  if (need === 'react') return t.capabilities.reactions === true && typeof t.provider.react === 'function';
  if (need === 'thread') return t.capabilities.threads === true && typeof t.provider.createThread === 'function';
  return true;
}

/** The connections wired for the calling team, with their provider. */
function wiredTargets(ctx: ToolContext): ResolvedTarget[] {
  const registry = ctx.spawner.connectorRegistry;
  if (!registry) return [];
  const out: ResolvedTarget[] = [];
  for (const c of ctx.spawner.wiredConnections(ctx.orchestrator.id)) {
    if (!isConnectorEnabled(c) || !registry.isBound(ctx.orchestrator.id, c.id)) continue;
    const provider = registry.get(c.type);
    const info = registry.info(c.type);
    if (!provider || !info) continue;
    out.push({ connector: c, provider, capabilities: info.capabilities });
  }
  return out;
}

/**
 * Resolve the connection a tool call targets. Exported for the deprecated
 * `discord.*` aliases, which resolve among Discord connections only.
 */
export function resolveConnectorTarget(
  ctx: ToolContext,
  toolName: string,
  connectorId: string | undefined,
  need: Need,
  opts: { type?: string } = {},
): ResolvedTarget {
  const all = wiredTargets(ctx).filter((t) => !opts.type || t.connector.type === opts.type);
  if (connectorId) {
    const t = all.find((x) => x.connector.id === connectorId);
    if (!t) {
      logCall(toolName, ctx, false, 'UNKNOWN_CONNECTOR');
      throw new McpError(
        ErrorCode.InvalidParams,
        `UNKNOWN_CONNECTOR: '${connectorId}' is not a live connection of this team (known: ${
          all.map((x) => x.connector.id).join(', ') || 'none'
        })`,
      );
    }
    if (!able(t, need)) {
      logCall(toolName, ctx, false, 'UNSUPPORTED_CAPABILITY');
      throw new McpError(
        ErrorCode.InvalidRequest,
        `UNSUPPORTED_CAPABILITY: connection '${connectorId}' (${t.connector.type}) cannot ${
          need === 'send' ? 'post messages' : need === 'react' ? 'add reactions' : 'create threads'
        }`,
      );
    }
    return t;
  }
  const capable = all.filter((t) => able(t, need));
  if (capable.length === 1) return capable[0]!;
  if (capable.length === 0) {
    const code = all.length > 0 && need !== 'send' ? 'UNSUPPORTED_CAPABILITY' : 'NO_CONNECTOR';
    logCall(toolName, ctx, false, code);
    throw new McpError(
      ErrorCode.InvalidRequest,
      code === 'NO_CONNECTOR'
        ? 'NO_CONNECTOR: this team has no live connection able to do this (see connector.list)'
        : `UNSUPPORTED_CAPABILITY: no live connection of this team supports this (see connector.list)`,
    );
  }
  logCall(toolName, ctx, false, 'AMBIGUOUS_CONNECTOR');
  throw new McpError(
    ErrorCode.InvalidParams,
    `AMBIGUOUS_CONNECTOR: this team has ${capable.length} connections — pass connector_id, one of: ${capable
      .map((t) => `${t.connector.id}${t.connector.label ? ` (${t.connector.label})` : ''}`)
      .join(', ')}`,
  );
}

/** Post `text` (chunked by the host) on one resolved connection. */
export async function sendOnConnection(
  t: ResolvedTarget,
  orchId: string,
  text: string,
  opts: { threadId?: string; replyTo?: string },
): Promise<{ messageIds: string[]; threadId?: string }> {
  const max = t.capabilities.maxMessageLength || DEFAULT_MAX_MESSAGE_LENGTH;
  const chunks = chunkMessage(text, max);
  const messageIds: string[] = [];
  let threadId = opts.threadId;
  for (let i = 0; i < chunks.length; i++) {
    let res: Awaited<ReturnType<typeof t.provider.send>>;
    try {
      res = await t.provider.send(orchId, t.connector.id, {
        text: chunks[i]!,
        ...(threadId ? { threadId } : {}),
        // Only the first chunk is a native reply; the rest follow it.
        ...(i === 0 && opts.replyTo ? { replyTo: opts.replyTo } : {}),
      });
    } catch (err) {
      if (messageIds.length === 0) throw err;
      // Some chunks are already in the channel: say which, and where the
      // unposted rest starts, so the agent resends only the rest.
      const rest = chunks[i]!.replace(/\s+/g, ' ').trim();
      throw new Error(
        `${messageIds.length}/${chunks.length} chunk(s) already posted (message ids: ${messageIds.join(', ')}) — ` +
          `do NOT resend them; resend only the rest, which starts with: «${rest.slice(0, 120)}${rest.length > 120 ? '…' : ''}». ` +
          `Cause: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!res || !res.messageId) {
      throw new Error(
        messageIds.length > 0
          ? `connection stopped accepting messages after ${messageIds.length}/${chunks.length} chunk(s)`
          : 'the connection could not post (not ready, or the provider failed)',
      );
    }
    messageIds.push(res.messageId);
    if (!threadId && res.threadId) threadId = res.threadId;
  }
  return { messageIds, ...(threadId ? { threadId } : {}) };
}

export function registerConnectorTools(server: McpServer, ctxResolver: () => ToolContext): void {
  // ---- connector.list ----------------------------------------------------
  server.registerTool(
    'connector.list',
    {
      title: "List this team's external channel connections",
      description:
        "Lists the connections (Discord, Slack, any connector) of this team's role: id, type, label, live status (connecting | ready | error | unbound), and capabilities (threads, reactions, max_message_length). Use the `id` as `connector_id` in connector.send / connector.react / connector.create_thread.",
      inputSchema: {},
      outputSchema: {
        connectors: z.array(
          z.object({
            id: z.string(),
            type: z.string(),
            label: z.string().optional(),
            status: z.string(),
            can_send: z.boolean(),
            inbound: z.boolean(),
            capabilities: z.object({
              threads: z.boolean(),
              reactions: z.boolean(),
              buttons: z.boolean(),
              max_message_length: z.number(),
            }),
          }),
        ),
      },
    },
    () => {
      const ctx = ctxResolver();
      const registry = ctx.spawner.connectorRegistry;
      const roleId = ctx.orchestrator.roleId;
      const role = roleId && ctx.spawner.roleStore ? ctx.spawner.roleStore.get(roleId) : null;
      const connectors = (role?.connectors ?? []).filter(isConnectorEnabled).map((c) => {
        const live = ctx.spawner.wiredConnection(ctx.orchestrator.id, c.id) ?? c;
        const info = registry?.info(c.type) ?? null;
        const provider = registry?.get(c.type) ?? null;
        const caps = info?.capabilities ?? { maxMessageLength: DEFAULT_MAX_MESSAGE_LENGTH };
        return {
          id: c.id,
          type: c.type,
          ...(live.label ? { label: live.label } : {}),
          status: registry ? registry.status(ctx.orchestrator.id, c.id, c.type) : 'unbound',
          can_send: provider ? canSend(live, provider) : false,
          inbound: live.inbound !== false,
          capabilities: {
            threads: caps.threads === true,
            reactions: caps.reactions === true,
            buttons: caps.buttons === true,
            max_message_length: caps.maxMessageLength,
          },
        };
      });
      logCall('connector.list', ctx, true);
      return ok({ connectors });
    },
  );

  // ---- connector.send ----------------------------------------------------
  server.registerTool(
    'connector.send',
    {
      title: 'Post a message on an external channel connection (lead, or worker in a thread)',
      description:
        "Posts `text` on one of this team's connections. `connector_id` comes from `team.read_inbox` (`source.connector_id`) or `connector.list`; it may be omitted when the team has a single connection able to post (otherwise AMBIGUOUS_CONNECTOR lists the ids). `thread_id` posts inside that thread (use `source.thread_id`); `reply_to` attaches a native reply to that message (use `source.message_id`). Text longer than the platform limit is split automatically; if a split send fails midway, the error lists the chunks already posted (ids) and where the unposted rest starts — resend ONLY the rest. The lead may post anywhere; a WORKER may post ONLY inside a thread. Errors: PERMISSION_DENIED, NO_CONNECTOR, UNKNOWN_CONNECTOR, AMBIGUOUS_CONNECTOR, UNSUPPORTED_CAPABILITY, CONNECTOR_SEND_FAILED.",
      inputSchema: {
        connector_id: z.string().optional(),
        text: z.string().min(1).max(CONNECTOR_SEND_MAX_CHARS),
        thread_id: z.string().optional(),
        reply_to: z.string().optional(),
      },
      outputSchema: {
        delivered: z.boolean(),
        connector_id: z.string(),
        message_id: z.string(),
        message_ids: z.array(z.string()),
        chunks: z.number(),
        thread_id: z.string().optional(),
      },
    },
    async (args) => {
      const ctx = ctxResolver();
      const a = args as { connector_id?: string; text: string; thread_id?: string; reply_to?: string };
      requireLeadOrThread(ctx, a.thread_id, 'connector.send');
      const t = resolveConnectorTarget(ctx, 'connector.send', a.connector_id, 'send');
      try {
        const sent = await sendOnConnection(t, ctx.orchestrator.id, a.text, {
          ...(a.thread_id ? { threadId: a.thread_id } : {}),
          ...(a.reply_to ? { replyTo: a.reply_to } : {}),
        });
        logCall('connector.send', ctx, true);
        return ok({
          delivered: true,
          connector_id: t.connector.id,
          message_id: sent.messageIds[0]!,
          message_ids: sent.messageIds,
          chunks: sent.messageIds.length,
          ...(sent.threadId ? { thread_id: sent.threadId } : {}),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logCall('connector.send', ctx, false, msg);
        throw new McpError(ErrorCode.InternalError, `CONNECTOR_SEND_FAILED: ${msg}`);
      }
    },
  );

  // ---- connector.react ---------------------------------------------------
  server.registerTool(
    'connector.react',
    {
      title: 'React to a message on an external channel with a status emoji (lead or worker)',
      description:
        "Adds a status reaction (default ⏳) to `message_id` on one of this team's connections (pass `thread_id` when the message lives in a thread). `emoji` is restricted to ⏳ 👀 🔄 🙏 🎉 — the approval emojis (✅ ♾️ ❌) are reserved. Only for connections whose type supports reactions. Errors: CONNECTOR_EMOJI_NOT_ALLOWED, NO_CONNECTOR, UNKNOWN_CONNECTOR, AMBIGUOUS_CONNECTOR, UNSUPPORTED_CAPABILITY, CONNECTOR_REACTION_FAILED.",
      inputSchema: {
        connector_id: z.string().optional(),
        message_id: z.string().min(1),
        emoji: z.string().optional(),
        thread_id: z.string().optional(),
      },
      outputSchema: {
        reacted: z.boolean(),
        connector_id: z.string(),
        message_id: z.string(),
        emoji: z.string(),
      },
    },
    async (args) => {
      const ctx = ctxResolver();
      const a = args as { connector_id?: string; message_id: string; emoji?: string; thread_id?: string };
      const emoji = a.emoji ?? DEFAULT_REACTION_EMOJI;
      assertAllowedReactionEmoji(emoji, 'connector.react');
      const t = resolveConnectorTarget(ctx, 'connector.react', a.connector_id, 'react');
      try {
        await t.provider.react!(ctx.orchestrator.id, t.connector.id, a.message_id, emoji, a.thread_id);
        logCall('connector.react', ctx, true);
        return ok({ reacted: true, connector_id: t.connector.id, message_id: a.message_id, emoji });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logCall('connector.react', ctx, false, msg);
        throw new McpError(ErrorCode.InternalError, `CONNECTOR_REACTION_FAILED: ${msg}`);
      }
    },
  );

  // ---- connector.create_thread (lead-only) ---------------------------------
  server.registerTool(
    'connector.create_thread',
    {
      title: 'Open a thread on an external channel connection (lead-only)',
      description:
        "Lead-only. Opens a new thread on one of this team's connections — anchored on `from_message_id` when given (use `source.message_id`), free-standing otherwise. Returns `thread_id`, which you pass back to connector.send({ thread_id }). Only for connections whose type supports threads. Errors: NO_CONNECTOR, UNKNOWN_CONNECTOR, AMBIGUOUS_CONNECTOR, UNSUPPORTED_CAPABILITY, CONNECTOR_THREAD_FAILED.",
      inputSchema: {
        connector_id: z.string().optional(),
        name: z.string().min(1).max(100),
        from_message_id: z.string().optional(),
        auto_archive_minutes: z.number().int().positive().optional(),
      },
      outputSchema: {
        connector_id: z.string(),
        thread_id: z.string(),
        thread_name: z.string().optional(),
      },
    },
    async (args) => {
      const ctx = ctxResolver();
      requireLead(ctx, 'connector.create_thread');
      const a = args as {
        connector_id?: string;
        name: string;
        from_message_id?: string;
        auto_archive_minutes?: number;
      };
      const t = resolveConnectorTarget(ctx, 'connector.create_thread', a.connector_id, 'thread');
      try {
        const r = await t.provider.createThread!(ctx.orchestrator.id, t.connector.id, {
          name: a.name,
          ...(a.from_message_id ? { fromMessageId: a.from_message_id } : {}),
          ...(a.auto_archive_minutes ? { autoArchiveMinutes: a.auto_archive_minutes } : {}),
        });
        if (!r || !r.threadId) throw new Error('the provider returned no thread');
        logCall('connector.create_thread', ctx, true);
        return ok({
          connector_id: t.connector.id,
          thread_id: r.threadId,
          ...(r.threadName ? { thread_name: r.threadName } : {}),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logCall('connector.create_thread', ctx, false, msg);
        throw new McpError(ErrorCode.InternalError, `CONNECTOR_THREAD_FAILED: ${msg}`);
      }
    },
  );
}
