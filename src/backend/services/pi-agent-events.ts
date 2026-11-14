import { randomUUID } from 'node:crypto';

import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import { Value } from 'typebox/value';

import type {
  ChatMessage,
  ChatToolCall,
  InteractivePrompt,
  WebsocketEnvelope,
} from '../../shared/contracts.js';
import {
  findLastAssistantMessage,
  findStreamingAssistantMessage,
} from '../../shared/agent-state.js';

import { askUserParameters } from './ask-user-tool.js';
import { flattenMessageText, summarizePayload } from './pi-agent-hydrator.js';

/**
 * What PiAgentService must do in reaction to one SDK session event. Effects are
 * computed purely from the event and the current transcript and run in order.
 */
export type SessionEffect =
  | { type: 'publish'; envelope: WebsocketEnvelope }
  | { type: 'error'; message: string }
  | { type: 'invalid_ask_user'; args: unknown }
  | { type: 'resync' }
  | { type: 'status' };

const STATUS: SessionEffect = { type: 'status' };
const RESYNC: SessionEffect = { type: 'resync' };

const STATUS_ONLY_EVENTS = new Set<AgentSessionEvent['type']>([
  'agent_start',
  'turn_start',
  'agent_end',
  'turn_end',
  'queue_update',
  'compaction_start',
  'compaction_end',
  'auto_retry_start',
  'auto_retry_end',
]);

export function translateSessionEvent(
  event: AgentSessionEvent,
  messages: readonly ChatMessage[],
): SessionEffect[] {
  switch (event.type) {
    case 'message_start': {
      if (event.message.role !== 'assistant') return [];
      const message: ChatMessage = {
        id: randomUUID(),
        role: 'assistant',
        text: '',
        status: 'streaming',
        timestamp: new Date().toISOString(),
      };
      return [publish({ type: 'chat_message_added', payload: { message } }), STATUS];
    }

    case 'message_update': {
      const active = findStreamingAssistantMessage(messages);
      if (event.assistantMessageEvent.type !== 'text_delta' || !active) return [];
      return [
        publishText(active, `${active.text}${event.assistantMessageEvent.delta}`, 'streaming'),
      ];
    }

    case 'message_end': {
      if (event.message.role !== 'assistant') return [];
      const effects: SessionEffect[] = [];
      if (event.message.stopReason === 'error') {
        effects.push({
          type: 'error',
          message: event.message.errorMessage || 'Provider request failed.',
        });
      }
      const active = findStreamingAssistantMessage(messages);
      if (active) {
        effects.push(
          publishText(active, active.text || flattenMessageText(event.message), 'complete'),
          STATUS,
        );
      }
      return effects;
    }

    case 'tool_execution_start': {
      const effects: SessionEffect[] = [];
      let detail = summarizePayload(event.args);
      if (event.toolName === 'ask_user') {
        const prompt = parseInteractivePromptArgs(event.args);
        effects.push(
          prompt
            ? publish({ type: 'interactive_prompt', payload: prompt })
            : { type: 'invalid_ask_user', args: event.args },
        );
        detail = `ask_user: ${detail}`;
      }
      return [
        ...effects,
        ...upsertTool(messages, event.toolCallId, () => ({
          id: event.toolCallId,
          name: event.toolName,
          status: 'running',
          detail,
        })),
        STATUS,
      ];
    }

    case 'tool_execution_update':
      return [
        ...upsertTool(messages, event.toolCallId, (existing) => ({
          id: event.toolCallId,
          name: event.toolName,
          status: 'running',
          detail: summarizePayload(event.partialResult, 4096) || existing?.detail,
        })),
        STATUS,
      ];

    case 'tool_execution_end':
      return [
        ...upsertTool(messages, event.toolCallId, (existing) => ({
          id: event.toolCallId,
          name: event.toolName,
          status: event.isError ? 'error' : 'complete',
          detail: summarizePayload(extractToolResultText(event.result), 4096) || existing?.detail,
        })),
        STATUS,
      ];

    case 'compaction_end':
      return event.result ? [RESYNC, STATUS] : [STATUS];

    case 'auto_retry_end':
      return event.finalError ? [{ type: 'error', message: event.finalError }, STATUS] : [STATUS];

    case 'agent_settled':
      return [RESYNC, STATUS];

    default:
      return STATUS_ONLY_EVENTS.has(event.type) ? [STATUS] : [];
  }
}

/** Validates ask_user tool arguments against the tool's own parameter schema. */
export function parseInteractivePromptArgs(args: unknown): InteractivePrompt | null {
  if (!Value.Check(askUserParameters, args)) {
    return null;
  }

  return {
    promptId: randomUUID(),
    title: args.title.trim(),
    questions: args.questions.map((question) => ({
      id: question.id.trim(),
      label: question.label.trim(),
      options: question.options,
      allowFreeText: question.allowFreeText === true,
      multiple: question.multiple === true,
      placeholder: question.placeholder?.trim() || undefined,
    })),
  };
}

function publish(envelope: WebsocketEnvelope): SessionEffect {
  return { type: 'publish', envelope };
}

function publishText(
  message: ChatMessage,
  text: string,
  status: ChatMessage['status'],
): SessionEffect {
  return publish({
    type: 'chat_message_updated',
    payload: { messageId: message.id, text, status },
  });
}

function upsertTool(
  messages: readonly ChatMessage[],
  toolCallId: string,
  update: (existing?: ChatToolCall) => ChatToolCall,
): SessionEffect[] {
  const message = findLastAssistantMessage(messages);
  if (!message) return [];

  const tools = [...(message.tools ?? [])];
  const index = tools.findIndex((tool) => tool.id === toolCallId);
  const updated = update(index >= 0 ? tools[index] : undefined);
  if (index >= 0) tools[index] = updated;
  else tools.push(updated);

  return [
    publish({
      type: 'chat_message_updated',
      payload: { messageId: message.id, text: message.text, status: message.status, tools },
    }),
  ];
}

function extractToolResultText(result: unknown): string {
  if (result === null || result === undefined) return '';
  if (typeof result === 'string') return result;

  if (typeof result === 'object' && 'content' in result) {
    const content = (result as { content: unknown }).content;
    if (typeof content === 'string') return content.trim();
    if (Array.isArray(content)) {
      const text = content
        .map((item: unknown) => {
          if (typeof item === 'string') return item;
          if (item && typeof item === 'object' && 'text' in item) {
            return String((item as { text: unknown }).text ?? '');
          }
          return '';
        })
        .join('')
        .trim();
      if (text.length > 0) return text;
    }
  }

  return summarizePayload(result, null);
}
