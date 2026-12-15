import path from 'node:path';

import {
  ModelRuntime,
  SessionManager,
  createAgentSession,
  type AgentSession,
  type AgentSessionEvent,
} from '@earendil-works/pi-coding-agent';

import { askUserTool } from './ask-user-tool.js';

import type {
  AgentCommandState,
  AgentResumeSession,
  AgentRuntimePhase,
  AgentSlashCommand,
  AgentThinkingLevel,
  AgentTreeEntry,
  AgentUsage,
  SelectedRepo,
} from '../../shared/contracts.js';

import type { AppConfig } from '../config.js';
import { flattenMessageText, summarizeText } from './pi-agent-hydrator.js';
import type { LogChannel } from './log-service.js';
import { setupTestProvider, getTestModel } from './test-provider.js';

export type SessionOpenOptions = {
  preferredModel?: { provider: string; modelId: string } | null;
  preferredThinkingLevel?: AgentThinkingLevel;
  useConfiguredDefaults?: boolean;
};

export class PiAgentSessionAdapter {
  private session: AgentSession | null = null;
  private lifecycle: Promise<unknown> = Promise.resolve();
  private sessionRepo: string | null = null;
  private unsubscribe: (() => void) | null = null;

  constructor(
    private readonly config: AppConfig,
    private readonly logger: LogChannel,
    private readonly onSessionEvent: (event: AgentSessionEvent) => void,
  ) {}

  getSession() {
    return this.session;
  }

  private serialize<T>(action: () => Promise<T>): Promise<T> {
    const pending = this.lifecycle.then(action);
    this.lifecycle = pending.catch(() => {});
    return pending;
  }

  async reset() {
    await this.serialize(async () => {
      this.unsubscribe?.();
      this.unsubscribe = null;
      await this.session?.abort();
      this.session?.dispose();
      this.session = null;
      this.sessionRepo = null;
    });
  }

  async ensureSession(repo: SelectedRepo) {
    return this.serialize(async () => {
      if (this.session && this.sessionRepo === repo.absolutePath) return this.session;
      return this.openSessionManager(
        repo,
        SessionManager.continueRecent(repo.absolutePath, this.resolveSessionDirectory(repo)),
        { useConfiguredDefaults: true },
      );
    });
  }

  async createSession(
    repo: SelectedRepo,
    continueRecent: boolean,
    options: SessionOpenOptions = { useConfiguredDefaults: true },
  ) {
    return this.serialize(async () => {
      const sessionDirectory = this.resolveSessionDirectory(repo);
      const manager = continueRecent
        ? SessionManager.continueRecent(repo.absolutePath, sessionDirectory)
        : SessionManager.create(repo.absolutePath, sessionDirectory);
      return this.openSessionManager(repo, manager, options);
    });
  }

  async openSessionPath(
    repo: SelectedRepo,
    sessionPath: string,
    options: SessionOpenOptions = { useConfiguredDefaults: false },
  ) {
    return this.serialize(() =>
      this.openSessionManager(
        repo,
        SessionManager.open(sessionPath, path.dirname(sessionPath)),
        options,
      ),
    );
  }

  getRuntimeState() {
    const isStreaming = this.session?.isStreaming || false;
    const isCompacting = this.session?.isCompacting || false;
    const isRetrying = this.session?.isRetrying || false;
    const isBashRunning = this.session?.isBashRunning || false;
    const pendingMessageCount = this.session?.pendingMessageCount || 0;

    return {
      isStreaming,
      runtimePhase: deriveRuntimePhase({
        isStreaming,
        isCompacting,
        isRetrying,
        isBashRunning,
        pendingMessageCount,
      }),
      pendingMessageCount,
      isCompacting,
      isRetrying,
      isBashRunning,
    } satisfies {
      isStreaming: boolean;
      runtimePhase: AgentRuntimePhase;
      pendingMessageCount: number;
      isCompacting: boolean;
      isRetrying: boolean;
      isBashRunning: boolean;
    };
  }

  getUsageSummary(): AgentUsage | null {
    if (!this.session) {
      return null;
    }

    const sessionStats = this.session.getSessionStats();
    const contextUsage = this.session.getContextUsage();
    const model = this.session.model;

    return {
      inputTokens: sessionStats.tokens.input,
      outputTokens: sessionStats.tokens.output,
      cacheReadTokens: sessionStats.tokens.cacheRead,
      cacheWriteTokens: sessionStats.tokens.cacheWrite,
      totalTokens: sessionStats.tokens.total,
      totalCost: resolveSessionTotalCost(sessionStats.cost, this.session.messages),
      contextTokens: contextUsage?.tokens ?? null,
      contextWindow: contextUsage?.contextWindow ?? model?.contextWindow ?? null,
      contextPercent: contextUsage?.percent ?? null,
      modelId: model?.id ?? null,
      usingSubscription: model
        ? this.session.modelRuntime.isUsingSubscription(model.provider) ||
          this.session.modelRuntime.isUsingOAuth(model.provider)
        : false,
      autoCompactEnabled: this.session.autoCompactionEnabled,
    };
  }

  async getCommandState(repo: SelectedRepo): Promise<AgentCommandState> {
    const session = await this.ensureSession(repo);

    // Login/logout happens through a separate service instance.
    // Reload auth + models so command palette availability reflects changes immediately.
    await session.modelRuntime.refresh({ allowNetwork: false });
    await setupTestProvider(session.modelRuntime);

    const sessionStats = session.getSessionStats();
    const currentModel = session.model;
    const currentSessionFile = session.sessionFile;
    const sessionDirectory = this.resolveSessionDirectory(repo);
    const resumeSessions = await SessionManager.list(repo.absolutePath, sessionDirectory);
    const availableCommands = this.getAvailableSlashCommands(session, repo.absolutePath);

    return {
      session: {
        sessionFile: sessionStats.sessionFile ?? null,
        sessionId: sessionStats.sessionId,
        sessionName: session.sessionName ?? null,
        userMessages: sessionStats.userMessages,
        assistantMessages: sessionStats.assistantMessages,
        toolCalls: sessionStats.toolCalls,
        toolResults: sessionStats.toolResults,
        totalMessages: sessionStats.totalMessages,
      },
      models: session.modelRuntime
        .getModels()
        .map((model) => ({
          provider: model.provider,
          modelId: model.id,
          name: model.name,
          available: isModelReadyForSelection(session.modelRuntime, model.provider),
          isCurrent: Boolean(
            currentModel &&
            currentModel.provider === model.provider &&
            currentModel.id === model.id,
          ),
          usingSubscription:
            session.modelRuntime.isUsingSubscription(model.provider) ||
            session.modelRuntime.isUsingOAuth(model.provider),
        }))
        .filter((model) => model.available || model.isCurrent)
        .sort((left, right) => {
          if (left.isCurrent !== right.isCurrent) {
            return left.isCurrent ? -1 : 1;
          }

          if (left.available !== right.available) {
            return left.available ? -1 : 1;
          }

          return `${left.provider}/${left.modelId}`.localeCompare(
            `${right.provider}/${right.modelId}`,
          );
        }),
      thinkingLevels: session.getAvailableThinkingLevels().map((level) => ({
        value: level as AgentThinkingLevel,
        isCurrent: session.thinkingLevel === level,
      })),
      steeringMode: session.steeringMode,
      followUpMode: session.followUpMode,
      autoCompactEnabled: session.autoCompactionEnabled,
      autoRetryEnabled: session.autoRetryEnabled,
      isRetrying: session.isRetrying,
      isCompacting: session.isCompacting,
      isBashRunning: session.isBashRunning,
      pendingMessageCount: session.pendingMessageCount,
      availableCommands,
      resumeSessions: resumeSessions
        .sort((left, right) => right.modified.getTime() - left.modified.getTime())
        .map((entry) => toResumeSession(entry, currentSessionFile)),
      treeEntries: flattenTreeEntries(
        session.sessionManager.getTree(),
        session.sessionManager.getLeafId(),
      ),
      forkEntries: session.getUserMessagesForForking().map((entry) => ({
        entryId: entry.entryId,
        preview: summarizeText(entry.text),
      })),
    };
  }

  private async openSessionManager(
    repo: SelectedRepo,
    sessionManager: SessionManager,
    options: SessionOpenOptions,
  ) {
    const authPath = this.config.piAgentDir
      ? path.join(this.config.piAgentDir, 'auth.json')
      : undefined;
    const modelsPath = this.config.piAgentDir
      ? path.join(this.config.piAgentDir, 'models.json')
      : undefined;
    const modelRuntime = await ModelRuntime.create({ authPath, modelsPath });
    await setupTestProvider(modelRuntime);
    const model = this.resolvePreferredModel(
      modelRuntime,
      options.preferredModel,
      options.useConfiguredDefaults ?? false,
    );
    const thinkingLevel =
      options.preferredThinkingLevel ??
      (options.useConfiguredDefaults ? this.config.piThinkingLevel : undefined);

    const { session } = await createAgentSession({
      cwd: repo.absolutePath,
      agentDir: this.config.piAgentDir,
      modelRuntime,
      sessionManager,
      model,
      thinkingLevel,
      customTools: [askUserTool],
    });

    this.unsubscribe?.();
    this.unsubscribe = null;
    await this.session?.abort();
    this.session?.dispose();

    this.sessionRepo = repo.absolutePath;
    this.session = session;
    this.unsubscribe = session.subscribe((event) => {
      this.onSessionEvent(event);
    });

    return session;
  }

  private resolvePreferredModel(
    modelRuntime: ModelRuntime,
    preferredModel: { provider: string; modelId: string } | null | undefined,
    useConfiguredDefaults: boolean,
  ) {
    const testModel = getTestModel(modelRuntime);
    if (testModel) return testModel;

    if (preferredModel) {
      const model = modelRuntime.getModel(preferredModel.provider, preferredModel.modelId);

      if (model) {
        return model;
      }
    }

    const configured = useConfiguredDefaults
      ? this.resolveConfiguredModel(modelRuntime)
      : undefined;
    if (configured) {
      return configured;
    }

    return undefined;
  }

  private resolveConfiguredModel(modelRuntime: ModelRuntime) {
    if (!this.config.piProvider || !this.config.piModel) {
      return undefined;
    }

    const model = modelRuntime.getModel(this.config.piProvider, this.config.piModel);

    if (!model) {
      throw new Error(
        `Configured pi model ${this.config.piProvider}/${this.config.piModel} was not found.`,
      );
    }

    return model;
  }

  private resolveSessionDirectory(repo: SelectedRepo) {
    if (!this.config.piSessionDir) {
      return undefined;
    }

    return path.join(this.config.piSessionDir, toSessionDirName(repo.absolutePath));
  }

  private getAvailableSlashCommands(session: AgentSession, repoPath: string): AgentSlashCommand[] {
    try {
      const extensionCommands: AgentSlashCommand[] = session.extensionRunner
        .getRegisteredCommands()
        .map((command) => ({
          name: command.invocationName,
          description: command.description ?? null,
          source: 'extension',
        }));

      const promptCommands: AgentSlashCommand[] = session.promptTemplates.map((template) => ({
        name: template.name,
        description: template.description ?? null,
        source: 'prompt',
      }));

      const skillCommands: AgentSlashCommand[] = session.resourceLoader
        .getSkills()
        .skills.map((skill) => ({
          name: `skill:${skill.name}`,
          description: skill.description ?? null,
          source: 'skill',
        }));

      return [...extensionCommands, ...promptCommands, ...skillCommands].sort((left, right) =>
        left.name.localeCompare(right.name),
      );
    } catch (error) {
      this.logger.warn('Could not resolve slash commands for command palette.', {
        event: 'slash_commands_unavailable',
        repo: repoPath,
        details: {
          message: error instanceof Error ? error.message : String(error),
        },
      });

      return [];
    }
  }
}

function toResumeSession(
  entry: Awaited<ReturnType<typeof SessionManager.list>>[number],
  currentSessionFile: string | undefined,
): AgentResumeSession {
  return {
    path: entry.path,
    id: entry.id,
    name: entry.name ?? null,
    modifiedAt: entry.modified.toISOString(),
    messageCount: entry.messageCount,
    preview: summarizeText(entry.name ?? entry.firstMessage),
    isCurrent: currentSessionFile === entry.path,
  };
}

function flattenTreeEntries(
  nodes: ReturnType<SessionManager['getTree']>,
  currentLeafId: string | null,
  depth = 0,
): AgentTreeEntry[] {
  return nodes.flatMap((node) => {
    const children = flattenTreeEntries(node.children, currentLeafId, depth + 1);

    if (node.entry.type !== 'message') {
      return children;
    }

    if (node.entry.message.role !== 'user' && node.entry.message.role !== 'assistant') {
      return children;
    }

    return [
      {
        entryId: node.entry.id,
        role: node.entry.message.role,
        depth,
        preview: summarizeText(flattenMessageText(node.entry.message)),
        isCurrent: node.entry.id === currentLeafId,
      },
      ...children,
    ];
  });
}

function isModelReadyForSelection(modelRuntime: ModelRuntime, provider: string) {
  const status = modelRuntime.getProviderAuthStatus(provider);

  return (
    status.configured &&
    (status.source === 'stored' ||
      status.source === 'runtime' ||
      status.source === 'environment' ||
      status.source === 'models_json_key' ||
      status.source === 'models_json_command' ||
      status.source === 'fallback')
  );
}

function deriveRuntimePhase(input: {
  isStreaming: boolean;
  isCompacting: boolean;
  isRetrying: boolean;
  isBashRunning: boolean;
  pendingMessageCount: number;
}): AgentRuntimePhase {
  if (input.isRetrying) {
    return 'retrying';
  }

  if (input.isCompacting) {
    return 'compacting';
  }

  if (input.isBashRunning) {
    return 'bash-running';
  }

  if (input.isStreaming) {
    return 'streaming';
  }

  if (input.pendingMessageCount > 0) {
    return 'queued';
  }

  return 'idle';
}

function resolveSessionTotalCost(sessionStatsCost: unknown, messages: readonly unknown[]) {
  const directCost = parseNonNegativeNumber(sessionStatsCost);

  if (directCost !== null && directCost > 0) {
    return directCost;
  }

  const aggregatedCost = aggregateAssistantMessageCost(messages);

  if (aggregatedCost !== null && aggregatedCost > 0) {
    return aggregatedCost;
  }

  return directCost ?? 0;
}

function aggregateAssistantMessageCost(messages: readonly unknown[]) {
  let total = 0;
  let hasCost = false;

  for (const message of messages) {
    const cost = readAssistantMessageCost(message);

    if (cost === null) {
      continue;
    }

    total += cost;
    hasCost = true;
  }

  if (!hasCost) {
    return null;
  }

  return Number(total.toFixed(10));
}

function readAssistantMessageCost(message: unknown) {
  if (!message || typeof message !== 'object') {
    return null;
  }

  const assistantMessage = message as {
    role?: unknown;
    usage?: {
      cost?: {
        total?: unknown;
      };
    };
  };

  if (assistantMessage.role !== 'assistant') {
    return null;
  }

  return parseNonNegativeNumber(assistantMessage.usage?.cost?.total);
}

function parseNonNegativeNumber(value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null;
  }

  return value;
}

function toSessionDirName(repoAbsolutePath: string) {
  return Buffer.from(repoAbsolutePath).toString('base64url');
}
