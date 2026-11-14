import { randomUUID } from 'node:crypto';

import { type AgentSession, type AgentSessionEvent } from '@earendil-works/pi-coding-agent';

import type { AgentCommandRequest } from '../../shared/api.js';
import type {
  AgentCommandResponse,
  AgentCommandState,
  AgentMinimalState,
  AgentSnapshot,
  AgentThinkingLevel,
  ChatMessage,
  SelectedRepo,
  WebsocketEnvelope,
} from '../../shared/contracts.js';
import {
  applyAgentEnvelope,
  emptyAgentSnapshot,
  emptyAgentUsage,
  findLastAssistantMessage,
} from '../../shared/agent-state.js';

import type { AppConfig } from '../config.js';
import { translateSessionEvent } from './pi-agent-events.js';
import { hydrateMessagesFromSession } from './pi-agent-hydrator.js';
import { PiAgentSessionAdapter } from './pi-agent-session-adapter.js';
import type { LogChannel } from './log-service.js';
import type { ModelUsageStore } from './model-usage-store.js';

type Broadcast = (event: WebsocketEnvelope) => void;

export class PiAgentService {
  private repoSelection: Promise<void> = Promise.resolve();
  /**
   * Transcript-side state. Runtime fields and usage are always read live from the
   * session; everything else changes only by folding published envelopes.
   */
  private state: AgentSnapshot = emptyAgentSnapshot;
  private readonly sessionAdapter: PiAgentSessionAdapter;

  constructor(
    private readonly config: AppConfig,
    private readonly broadcast: Broadcast,
    private readonly modelUsage: ModelUsageStore,
    private readonly logger: LogChannel,
  ) {
    this.sessionAdapter = new PiAgentSessionAdapter(this.config, this.logger, (event) => {
      this.handleSessionEvent(event);
    });
  }

  async refreshAuth() {
    if (this.session) {
      await this.session.modelRuntime.refresh({ allowNetwork: false });
    }
    this.publishSnapshot();
  }

  private get session() {
    return this.sessionAdapter.getSession();
  }

  getCurrentRepo(): SelectedRepo | null {
    return this.state.repo;
  }

  getSnapshot(): AgentSnapshot {
    return {
      ...this.state,
      ...this.sessionAdapter.getRuntimeState(),
      usage: this.sessionAdapter.getUsageSummary() ?? emptyAgentUsage,
    };
  }

  getMinimalSnapshot(): AgentMinimalState {
    const snapshot = this.getSnapshot();
    const lastMessageFull = findLastAssistantMessage(snapshot.messages)?.text ?? null;
    const lastMessagePreview =
      lastMessageFull !== null && lastMessageFull.length > 120
        ? `${lastMessageFull.slice(0, 120)}…`
        : lastMessageFull;

    return {
      repoName: snapshot.repo?.name ?? null,
      runtimePhase: snapshot.runtimePhase,
      pendingMessageCount: snapshot.pendingMessageCount,
      lastError: snapshot.lastError,
      lastMessagePreview,
      lastMessageFull,
      usage: {
        totalCost: snapshot.usage.totalCost,
        totalTokens: snapshot.usage.totalTokens,
        modelId: snapshot.usage.modelId,
      },
    };
  }

  async getCommandState(): Promise<AgentCommandState> {
    if (!this.state.repo) {
      return createEmptyCommandState();
    }

    const baseState = await this.sessionAdapter.getCommandState(this.state.repo);

    return {
      ...baseState,
      models: this.modelUsage.rank(baseState.models),
    };
  }

  async executeCommand(request: AgentCommandRequest): Promise<AgentCommandResponse> {
    const session = await this.ensureSession();

    switch (request.command) {
      case 'set-model': {
        const model = session.modelRuntime.getModel(request.provider, request.modelId);

        if (!model) {
          throw new Error(
            `Configured pi model ${request.provider}/${request.modelId} was not found.`,
          );
        }

        await session.setModel(model);
        return this.completeCommand(`Model switched to ${request.provider}/${request.modelId}.`);
      }

      case 'set-thinking':
        session.setThinkingLevel(request.level);
        return this.completeCommand(`Thinking set to ${session.thinkingLevel}.`);

      case 'set-auto-compact':
        session.setAutoCompactionEnabled(request.enabled);
        return this.completeCommand(
          request.enabled ? 'Auto compaction enabled.' : 'Auto compaction disabled.',
        );

      case 'set-steering-mode':
        session.setSteeringMode(request.mode);
        return this.completeCommand(`Steering mode set to ${request.mode}.`);

      case 'set-follow-up-mode':
        session.setFollowUpMode(request.mode);
        return this.completeCommand(`Follow-up mode set to ${request.mode}.`);

      case 'set-auto-retry':
        session.setAutoRetryEnabled(request.enabled);
        return this.completeCommand(
          request.enabled ? 'Auto retry enabled.' : 'Auto retry disabled.',
        );

      case 'abort-retry':
        session.abortRetry();
        return this.completeCommand('Retry aborted.');

      case 'compact': {
        await session.compact(trimToUndefined(request.customInstructions));
        this.resync(session);
        return this.completeCommand('Context compacted.');
      }

      case 'run-bash': {
        const commandText = request.commandText.trim();

        if (commandText.length === 0) {
          throw new Error('Bash command cannot be empty.');
        }

        const runPromise = session.executeBash(commandText, undefined, {
          excludeFromContext: request.excludeFromContext,
        });

        this.state = { ...this.state, lastError: null };
        this.emitStatus();

        const result = await runPromise;
        if (!session.isStreaming) {
          this.resync(session);
        }
        this.emitStatus();

        return {
          message: formatBashResultMessage(result.exitCode, result.cancelled, result.truncated),
          prompt: null,
        };
      }

      case 'abort-bash':
        session.abortBash();
        return this.completeCommand('Bash command aborted.');

      case 'set-session-name': {
        const nextName = request.name.trim();

        if (nextName.length === 0) {
          throw new Error('Session name cannot be empty.');
        }

        session.setSessionName(nextName);
        return this.completeCommand(`Session renamed to \"${nextName}\".`);
      }

      case 'export-session': {
        const outputPath = trimToUndefined(request.outputPath);
        const exportedPath =
          request.format === 'html'
            ? await session.exportToHtml(outputPath)
            : session.exportToJsonl(outputPath);

        return this.completeCommand(`Session exported to ${exportedPath}.`);
      }

      case 'new-session':
        await this.switchSession((repo) =>
          this.sessionAdapter.createSession(repo, false, {
            preferredModel: getModelReference(session),
            preferredThinkingLevel: session.thinkingLevel as AgentThinkingLevel,
            useConfiguredDefaults: true,
          }),
        );
        return { message: 'Started a new session.', prompt: null };

      case 'resume-session':
        await this.switchSession((repo) =>
          this.sessionAdapter.openSessionPath(repo, request.sessionPath),
        );
        return { message: 'Session resumed.', prompt: null };

      case 'navigate-tree': {
        this.state = { ...this.state, interactivePrompt: null };
        const result = await session.navigateTree(request.entryId);

        if (result.cancelled) {
          return { message: 'Tree navigation cancelled.', prompt: null };
        }

        this.resync(session);
        return this.completeCommand(
          'Moved to the selected session point.',
          result.editorText ?? null,
        );
      }

      case 'fork-session': {
        const userMessage = session
          .getUserMessagesForForking()
          .find((entry) => entry.entryId === request.entryId);
        const sessionPath = session.sessionManager.createBranchedSession(request.entryId);

        if (!userMessage || !sessionPath) {
          throw new Error('Could not fork the selected session entry.');
        }

        await this.switchSession((repo) => this.sessionAdapter.openSessionPath(repo, sessionPath));
        return {
          message: 'Forked a new session from the selected prompt.',
          prompt: userMessage.text,
        };
      }
    }
  }

  async selectRepo(repo: SelectedRepo) {
    const selection = this.repoSelection.then(() => this.activateRepo(repo));
    this.repoSelection = selection.catch(() => {});
    return selection;
  }

  private async activateRepo(repo: SelectedRepo) {
    if (this.state.repo?.absolutePath === repo.absolutePath) {
      return;
    }

    this.state = { ...emptyAgentSnapshot, repo };
    await this.sessionAdapter.reset();

    try {
      const session = await this.ensureSession();
      this.state = { ...this.state, messages: hydrateMessagesFromSession(session.messages) };
    } catch (error) {
      this.recordError(error);
    }

    this.emitStatus();
    this.publishSnapshot();
  }

  async prompt(promptText: string) {
    const session = await this.ensureSession();
    const accepted = await this.acceptPrompt(session, promptText);

    if (!accepted) {
      throw new Error('The prompt was rejected by the pi runtime.');
    }

    if (session.model) {
      this.modelUsage.record(session.model.provider, session.model.id);
    }

    const userMessage: ChatMessage = {
      id: randomUUID(),
      role: 'user',
      text: promptText,
      status: 'complete',
      timestamp: new Date().toISOString(),
    };

    // The user is answering any pending interactive prompt (or starting fresh).
    this.state = { ...this.state, interactivePrompt: null, lastError: null };
    this.publish({ type: 'chat_message_added', payload: { message: userMessage } });
    this.emitStatus();
  }

  async abort() {
    await this.session?.abort();

    // Also clear queued steering/follow-up prompts so UI can't remain stuck in `queued`.
    this.session?.clearQueue?.();

    this.emitStatus();
  }

  async dispose() {
    await this.sessionAdapter.reset();
  }

  private async ensureSession() {
    const repo = this.requireRepo();
    const session = await this.sessionAdapter.ensureSession(repo);
    if (this.state.repo?.absolutePath !== repo.absolutePath)
      throw new Error('Repository changed while opening the session.');
    return session;
  }

  private requireRepo() {
    if (!this.state.repo) {
      throw new Error('No repository selected for pi session.');
    }
    return this.state.repo;
  }

  /** Replaces the active session and pushes the new transcript to all clients. */
  private async switchSession(open: (repo: SelectedRepo) => Promise<AgentSession>) {
    const session = await open(this.requireRepo());
    this.state = { ...this.state, interactivePrompt: null, lastError: null };
    this.emitStatus();
    this.resync(session);
  }

  /** Re-reads the transcript from the session and pushes a full snapshot. */
  private resync(session: AgentSession) {
    this.state = { ...this.state, messages: hydrateMessagesFromSession(session.messages) };
    this.publishSnapshot();
  }

  private async acceptPrompt(session: AgentSession, promptText: string) {
    return new Promise<boolean>((resolve, reject) => {
      let preflightSettled = false;

      try {
        const runPromise = session.prompt(promptText, {
          streamingBehavior: session.isStreaming ? 'steer' : undefined,
          preflightResult: (disposition) => {
            if (preflightSettled) {
              return;
            }

            preflightSettled = true;
            resolve(Boolean(disposition));
          },
        });

        void runPromise.catch((error) => {
          if (!preflightSettled) {
            preflightSettled = true;
            reject(error);
            return;
          }

          this.recordError(error);
        });
      } catch (error) {
        reject(error);
      }
    });
  }

  private handleSessionEvent(event: AgentSessionEvent) {
    for (const effect of translateSessionEvent(event, this.state.messages)) {
      switch (effect.type) {
        case 'publish':
          this.publish(effect.envelope);
          break;
        case 'error':
          this.recordError(effect.message);
          break;
        case 'invalid_ask_user':
          this.logger.warn('Invalid ask_user tool arguments – skipping interactive prompt.', {
            event: 'ask_user_invalid',
            repo: this.state.repo?.absolutePath ?? null,
            details: { args: effect.args },
          });
          break;
        case 'resync':
          if (this.session) this.resync(this.session);
          break;
        case 'status':
          this.emitStatus();
          break;
      }
    }
  }

  private publish(envelope: WebsocketEnvelope) {
    this.state = applyAgentEnvelope(this.state, envelope);
    this.broadcast(envelope);
  }

  private publishSnapshot() {
    this.publish({ type: 'snapshot', payload: this.getSnapshot() });
  }

  private emitStatus() {
    const { messages: _messages, ...status } = this.getSnapshot();
    this.publish({ type: 'agent_status', payload: status });
  }

  private completeCommand(message: string, prompt: string | null = null): AgentCommandResponse {
    this.state = { ...this.state, lastError: null };
    this.emitStatus();
    return { message, prompt };
  }

  private recordError(error: unknown) {
    const message = toErrorMessage(error);
    this.logger.error('Pi agent runtime reported an error.', {
      event: 'pi_agent_error',
      repo: this.state.repo?.absolutePath ?? null,
      details: {
        message,
      },
    });
    this.publish({ type: 'agent_error', payload: { message } });
    this.emitStatus();
  }
}

function trimToUndefined(value: unknown) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function createEmptyCommandState(): AgentCommandState {
  return {
    session: null,
    models: [],
    thinkingLevels: [],
    steeringMode: 'all',
    followUpMode: 'one-at-a-time',
    autoCompactEnabled: false,
    autoRetryEnabled: false,
    isRetrying: false,
    isCompacting: false,
    isBashRunning: false,
    pendingMessageCount: 0,
    availableCommands: [],
    resumeSessions: [],
    treeEntries: [],
    forkEntries: [],
  };
}

function getModelReference(session: AgentSession) {
  if (!session.model) {
    return null;
  }

  return {
    provider: session.model.provider,
    modelId: session.model.id,
  };
}

function toErrorMessage(error: unknown) {
  return error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : 'Unknown pi runtime error.';
}

function formatBashResultMessage(
  exitCode: number | undefined,
  cancelled: boolean,
  truncated: boolean,
) {
  const exitLabel = typeof exitCode === 'number' ? String(exitCode) : 'n/a';
  const suffix = truncated ? ' Output was truncated.' : '';

  if (cancelled) {
    return `Bash run cancelled (exit ${exitLabel}).${suffix}`;
  }

  return `Bash run finished with exit ${exitLabel}.${suffix}`;
}
