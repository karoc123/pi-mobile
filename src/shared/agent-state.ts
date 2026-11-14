import type { AgentSnapshot, AgentUsage, ChatMessage, WebsocketEnvelope } from './contracts.js';

export const emptyAgentUsage: AgentUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  totalTokens: 0,
  totalCost: 0,
  contextTokens: null,
  contextWindow: null,
  contextPercent: null,
  modelId: null,
  usingSubscription: false,
  autoCompactEnabled: false,
};

export const emptyAgentSnapshot: AgentSnapshot = {
  repo: null,
  isStreaming: false,
  runtimePhase: 'idle',
  pendingMessageCount: 0,
  isCompacting: false,
  isRetrying: false,
  isBashRunning: false,
  messages: [],
  lastError: null,
  usage: emptyAgentUsage,
  interactivePrompt: null,
};

/**
 * Single state transition for agent envelopes. The backend folds every envelope it
 * broadcasts through this function, and clients fold every envelope they receive,
 * so both sides converge on the same AgentSnapshot.
 */
export function applyAgentEnvelope(
  state: AgentSnapshot,
  envelope: WebsocketEnvelope,
): AgentSnapshot {
  switch (envelope.type) {
    case 'snapshot':
      return envelope.payload;
    case 'agent_status':
      return { ...state, ...envelope.payload, repo: envelope.payload.repo ?? state.repo };
    case 'agent_error':
      return { ...state, lastError: envelope.payload.message };
    case 'chat_message_added':
      return { ...state, messages: [...state.messages, envelope.payload.message] };
    case 'chat_message_updated': {
      const { messageId, text, status, tools } = envelope.payload;
      return {
        ...state,
        messages: state.messages.map((message) =>
          message.id === messageId
            ? { ...message, text, status, ...(tools ? { tools } : {}) }
            : message,
        ),
      };
    }
    case 'interactive_prompt':
      return { ...state, interactivePrompt: envelope.payload };
    case 'workspace_changed':
      return state;
  }
}

/** The assistant message currently receiving stream deltas, if any. */
export function findStreamingAssistantMessage(messages: readonly ChatMessage[]) {
  return findLast(
    messages,
    (message) => message.role === 'assistant' && message.status === 'streaming',
  );
}

export function findLastAssistantMessage(messages: readonly ChatMessage[]) {
  return findLast(messages, (message) => message.role === 'assistant');
}

function findLast<T>(items: readonly T[], predicate: (item: T) => boolean): T | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (predicate(items[index])) return items[index];
  }
  return undefined;
}
