// @vitest-environment node

import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import { describe, expect, it } from 'vitest';

import type { ChatMessage } from '../../shared/contracts.js';

import {
  parseInteractivePromptArgs,
  translateSessionEvent,
  type SessionEffect,
} from './pi-agent-events.js';

const event = (value: Record<string, unknown>) => value as unknown as AgentSessionEvent;

const message = (overrides: Partial<ChatMessage>): ChatMessage => ({
  id: 'm1',
  role: 'assistant',
  text: '',
  status: 'streaming',
  timestamp: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

const published = (effects: SessionEffect[]) =>
  effects.flatMap((effect) => (effect.type === 'publish' ? [effect.envelope] : []));

describe('translateSessionEvent', () => {
  it('adds a streaming assistant message on assistant message_start', () => {
    const effects = translateSessionEvent(
      event({ type: 'message_start', message: { role: 'assistant' } }),
      [],
    );

    expect(effects.map((effect) => effect.type)).toEqual(['publish', 'status']);
    expect(published(effects)[0]).toMatchObject({
      type: 'chat_message_added',
      payload: { message: { role: 'assistant', text: '', status: 'streaming' } },
    });
  });

  it('ignores user message_start', () => {
    expect(
      translateSessionEvent(event({ type: 'message_start', message: { role: 'user' } }), []),
    ).toEqual([]);
  });

  it('appends text deltas to the streaming assistant message, even after a steering prompt', () => {
    const messages = [
      message({ id: 'a1', text: 'Hel' }),
      message({ id: 'u1', role: 'user', text: 'steer', status: 'complete' }),
    ];

    const effects = translateSessionEvent(
      event({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta: 'lo' },
      }),
      messages,
    );

    expect(effects).toEqual([
      {
        type: 'publish',
        envelope: {
          type: 'chat_message_updated',
          payload: { messageId: 'a1', text: 'Hello', status: 'streaming' },
        },
      },
    ]);
  });

  it('drops deltas when no assistant message is streaming', () => {
    const effects = translateSessionEvent(
      event({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta: 'x' },
      }),
      [message({ status: 'complete' })],
    );

    expect(effects).toEqual([]);
  });

  it('completes the message on message_end and falls back to the final message text', () => {
    const effects = translateSessionEvent(
      event({
        type: 'message_end',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Final' }] },
      }),
      [message({ id: 'a1' })],
    );

    expect(published(effects)).toEqual([
      {
        type: 'chat_message_updated',
        payload: { messageId: 'a1', text: 'Final', status: 'complete' },
      },
    ]);
    expect(effects.at(-1)).toEqual({ type: 'status' });
  });

  it('reports provider errors on message_end before completing the message', () => {
    const effects = translateSessionEvent(
      event({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'error', errorMessage: 'rate limited' },
      }),
      [message({ id: 'a1', text: 'partial' })],
    );

    expect(effects[0]).toEqual({ type: 'error', message: 'rate limited' });
    expect(published(effects)[0]).toMatchObject({
      payload: { messageId: 'a1', text: 'partial', status: 'complete' },
    });
  });

  it('tracks tool lifecycle on the last assistant message', () => {
    const start = translateSessionEvent(
      event({
        type: 'tool_execution_start',
        toolCallId: 't1',
        toolName: 'read',
        args: { path: 'a' },
      }),
      [message({ id: 'a1' })],
    );
    const tools = published(start)[0];
    expect(tools).toMatchObject({
      type: 'chat_message_updated',
      payload: { messageId: 'a1', tools: [{ id: 't1', name: 'read', status: 'running' }] },
    });

    const withTool = message({
      id: 'a1',
      tools: [{ id: 't1', name: 'read', status: 'running', detail: 'args' }],
    });
    const end = translateSessionEvent(
      event({
        type: 'tool_execution_end',
        toolCallId: 't1',
        toolName: 'read',
        isError: true,
        result: { content: [{ type: 'text', text: 'boom' }] },
      }),
      [withTool],
    );

    expect(published(end)[0]).toMatchObject({
      payload: { tools: [{ id: 't1', status: 'error', detail: 'boom' }] },
    });
  });

  it('turns a valid ask_user call into an interactive prompt', () => {
    const effects = translateSessionEvent(
      event({
        type: 'tool_execution_start',
        toolCallId: 't1',
        toolName: 'ask_user',
        args: { title: 'Pick', questions: [{ id: 'q', label: 'Which?', options: ['A'] }] },
      }),
      [message({ id: 'a1' })],
    );

    expect(published(effects)[0]).toMatchObject({
      type: 'interactive_prompt',
      payload: { title: 'Pick' },
    });
  });

  it('flags invalid ask_user arguments instead of prompting', () => {
    const effects = translateSessionEvent(
      event({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'ask_user', args: {} }),
      [message({ id: 'a1' })],
    );

    expect(effects[0]).toEqual({ type: 'invalid_ask_user', args: {} });
  });

  it('resyncs on agent_settled and successful compaction', () => {
    expect(translateSessionEvent(event({ type: 'agent_settled' }), [])).toEqual([
      { type: 'resync' },
      { type: 'status' },
    ]);
    expect(translateSessionEvent(event({ type: 'compaction_end', result: {} }), [])).toEqual([
      { type: 'resync' },
      { type: 'status' },
    ]);
    expect(translateSessionEvent(event({ type: 'compaction_end' }), [])).toEqual([
      { type: 'status' },
    ]);
  });

  it('reports the final auto-retry error', () => {
    expect(
      translateSessionEvent(event({ type: 'auto_retry_end', finalError: 'gave up' }), []),
    ).toEqual([{ type: 'error', message: 'gave up' }, { type: 'status' }]);
  });
});

describe('parseInteractivePromptArgs', () => {
  it('returns null for non-object input', () => {
    expect(parseInteractivePromptArgs(null)).toBeNull();
    expect(parseInteractivePromptArgs(undefined)).toBeNull();
    expect(parseInteractivePromptArgs('string')).toBeNull();
    expect(parseInteractivePromptArgs(42)).toBeNull();
    expect(parseInteractivePromptArgs([])).toBeNull();
  });

  it('returns null when title is missing or empty', () => {
    expect(
      parseInteractivePromptArgs({ questions: [{ id: 'q', label: 'L', options: ['A'] }] }),
    ).toBeNull();
    expect(
      parseInteractivePromptArgs({
        title: '',
        questions: [{ id: 'q', label: 'L', options: ['A'] }],
      }),
    ).toBeNull();
    expect(
      parseInteractivePromptArgs({
        title: '   ',
        questions: [{ id: 'q', label: 'L', options: ['A'] }],
      }),
    ).toBeNull();
  });

  it('returns null when questions is missing, empty, or not an array', () => {
    expect(parseInteractivePromptArgs({ title: 'T' })).toBeNull();
    expect(parseInteractivePromptArgs({ title: 'T', questions: [] })).toBeNull();
    expect(parseInteractivePromptArgs({ title: 'T', questions: 'not-array' })).toBeNull();
  });

  it('returns null when a question is missing required fields', () => {
    expect(parseInteractivePromptArgs({ title: 'T', questions: [{}] })).toBeNull();
    expect(
      parseInteractivePromptArgs({
        title: 'T',
        questions: [{ id: '', label: 'L', options: ['A'] }],
      }),
    ).toBeNull();
    expect(
      parseInteractivePromptArgs({
        title: 'T',
        questions: [{ id: 'q', label: '', options: ['A'] }],
      }),
    ).toBeNull();
    expect(
      parseInteractivePromptArgs({ title: 'T', questions: [{ id: 'q', label: 'L' }] }),
    ).toBeNull();
    expect(
      parseInteractivePromptArgs({ title: 'T', questions: [{ id: 'q', label: 'L', options: [] }] }),
    ).toBeNull();
    expect(
      parseInteractivePromptArgs({
        title: 'T',
        questions: [{ id: 'q', label: 'L', options: ['A', 1] }],
      }),
    ).toBeNull();
  });

  it('parses a minimal valid prompt', () => {
    const result = parseInteractivePromptArgs({
      title: 'Setup',
      questions: [{ id: 'q1', label: 'Framework?', options: ['React', 'Svelte'] }],
    });

    expect(result).not.toBeNull();
    expect(result!.title).toBe('Setup');
    expect(result!.questions).toHaveLength(1);
    expect(result!.questions[0].id).toBe('q1');
    expect(result!.questions[0].label).toBe('Framework?');
    expect(result!.questions[0].options).toEqual(['React', 'Svelte']);
    expect(result!.questions[0].allowFreeText).toBe(false);
    expect(result!.questions[0].multiple).toBe(false);
    expect(result!.questions[0].placeholder).toBeUndefined();
    expect(result!.promptId).toBeTruthy();
  });

  it('parses allowFreeText, multiple, and placeholder options', () => {
    const result = parseInteractivePromptArgs({
      title: 'Setup',
      questions: [
        {
          id: 'q1',
          label: 'Framework?',
          options: ['React'],
          allowFreeText: true,
          multiple: true,
          placeholder: 'Custom...',
        },
      ],
    });

    expect(result).not.toBeNull();
    expect(result!.questions[0].allowFreeText).toBe(true);
    expect(result!.questions[0].multiple).toBe(true);
    expect(result!.questions[0].placeholder).toBe('Custom...');
  });

  it('trims whitespace from strings', () => {
    const result = parseInteractivePromptArgs({
      title: '  Setup  ',
      questions: [{ id: '  q1  ', label: '  Q?  ', options: ['  A  '] }],
    });

    expect(result).not.toBeNull();
    expect(result!.title).toBe('Setup');
    expect(result!.questions[0].id).toBe('q1');
    expect(result!.questions[0].label).toBe('Q?');
    expect(result!.questions[0].options[0]).toBe('  A  ');
  });

  it('filters out empty placeholder strings', () => {
    const result = parseInteractivePromptArgs({
      title: 'T',
      questions: [{ id: 'q', label: 'L', options: ['A'], placeholder: '' }],
    });

    expect(result).not.toBeNull();
    expect(result!.questions[0].placeholder).toBeUndefined();
  });

  it('parses multiple questions', () => {
    const result = parseInteractivePromptArgs({
      title: 'Setup',
      questions: [
        { id: 'q1', label: 'Q1', options: ['A'] },
        { id: 'q2', label: 'Q2', options: ['B'], multiple: true },
      ],
    });

    expect(result).not.toBeNull();
    expect(result!.questions).toHaveLength(2);
    expect(result!.questions[0].multiple).toBe(false);
    expect(result!.questions[1].multiple).toBe(true);
  });
});
