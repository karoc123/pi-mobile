import { describe, expect, it } from 'vitest';

import { applyAgentEnvelope, emptyAgentSnapshot } from './agent-state.js';
import type { AgentSnapshot, ChatMessage } from './contracts.js';

const repo = { name: 'r', relativePath: 'r', absolutePath: '/w/r' };
const message: ChatMessage = {
  id: 'm1',
  role: 'assistant',
  text: 'Hi',
  status: 'streaming',
  timestamp: '2026-01-01T00:00:00.000Z',
  tools: [{ id: 't1', name: 'read', status: 'running' }],
};

describe('applyAgentEnvelope', () => {
  it('replaces the whole state on snapshot', () => {
    const snapshot: AgentSnapshot = { ...emptyAgentSnapshot, repo, messages: [message] };

    expect(
      applyAgentEnvelope(
        { ...emptyAgentSnapshot, lastError: 'old' },
        {
          type: 'snapshot',
          payload: snapshot,
        },
      ),
    ).toBe(snapshot);
  });

  it('merges status but keeps the known repo when status has none', () => {
    const { messages: _messages, ...status } = emptyAgentSnapshot;
    const next = applyAgentEnvelope(
      { ...emptyAgentSnapshot, repo, messages: [message] },
      { type: 'agent_status', payload: { ...status, isStreaming: true, lastError: 'x' } },
    );

    expect(next.repo).toBe(repo);
    expect(next.isStreaming).toBe(true);
    expect(next.lastError).toBe('x');
    expect(next.messages).toEqual([message]);
  });

  it('appends and updates messages, keeping tools when an update carries none', () => {
    const added = applyAgentEnvelope(emptyAgentSnapshot, {
      type: 'chat_message_added',
      payload: { message },
    });
    const updated = applyAgentEnvelope(added, {
      type: 'chat_message_updated',
      payload: { messageId: 'm1', text: 'Hi there', status: 'complete' },
    });

    expect(updated.messages).toEqual([{ ...message, text: 'Hi there', status: 'complete' }]);
  });

  it('records errors, prompts and the repo carried by a status update', () => {
    const prompt = { promptId: 'p', title: 'T', questions: [] };
    let state = applyAgentEnvelope(emptyAgentSnapshot, {
      type: 'agent_error',
      payload: { message: 'boom' },
    });
    state = applyAgentEnvelope(state, { type: 'interactive_prompt', payload: prompt });
    const { messages: _messages, ...status } = { ...state, repo };
    state = applyAgentEnvelope(state, { type: 'agent_status', payload: status });

    expect(state).toMatchObject({ lastError: 'boom', interactivePrompt: prompt, repo });
  });

  it('ignores workspace changes', () => {
    expect(
      applyAgentEnvelope(emptyAgentSnapshot, {
        type: 'workspace_changed',
        payload: { path: 'a', kind: 'change' },
      }),
    ).toBe(emptyAgentSnapshot);
  });
});
