import type { AgentSnapshot, SelectedRepo, WebsocketEnvelope } from '../../shared/contracts.js';
import { applyAgentEnvelope, emptyAgentSnapshot } from '../../shared/agent-state.js';
import { api } from './api.js';

export type SocketStatus = 'connecting' | 'connected' | 'reconnecting' | 'offline';

export interface LiveConnectionOptions {
  onWorkspaceChange?: (path: string) => void;
  onRepoSelected?: (repo: SelectedRepo) => void;
  onUnauthorized?: () => void;
}

export class LiveConnection {
  status = $state<SocketStatus>('offline');
  reconnectAttempt = $state(0);
  agentSnapshot = $state<AgentSnapshot>(emptyAgentSnapshot);

  private socket: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private manualClose = false;
  private dismissedPromptId: string | null = null;
  private options: LiveConnectionOptions;

  private hiddenSince: number | null = null;

  private onVisibilityChange = () => {
    if (document.visibilityState !== 'visible') {
      this.hiddenSince = Date.now();
      return;
    }
    const stale = this.hiddenSince !== null && Date.now() - this.hiddenSince > 10_000;
    this.hiddenSince = null;
    if (stale || this.status !== 'connected') this.reconnectNow();
  };

  private onOnline = () => this.reconnectNow();

  constructor(options: LiveConnectionOptions = {}) {
    this.options = options;

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.onOnline);
    }
  }

  connect(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (typeof WebSocket === 'undefined') {
      return;
    }

    this.manualClose = true;
    this.socket?.close();
    this.manualClose = false;

    const protocol =
      typeof window !== 'undefined' && window.location.protocol === 'https:' ? 'wss' : 'ws';
    const host = typeof window !== 'undefined' ? window.location.host : 'localhost';
    const nextSocket = new WebSocket(`${protocol}://${host}/ws`);
    this.socket = nextSocket;
    this.status = this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting';

    nextSocket.onopen = () => {
      if (this.socket !== nextSocket) {
        return;
      }
      this.status = 'connected';
      this.reconnectAttempt = 0;
    };

    nextSocket.onmessage = (event) => {
      if (this.socket !== nextSocket) return;
      try {
        const envelope = JSON.parse(event.data as string) as WebsocketEnvelope;
        this.handleMessage(envelope);
      } catch {
        // ignore malformed payloads
      }
    };

    nextSocket.onerror = () => {
      if (this.socket !== nextSocket) {
        return;
      }
      if (this.status !== 'connected') {
        this.status = 'reconnecting';
      }
    };

    nextSocket.onclose = () => {
      if (this.socket !== nextSocket) {
        return;
      }
      this.socket = null;

      if (this.manualClose) {
        this.status = 'offline';
        return;
      }

      this.status = 'reconnecting';
      this.reconnectAttempt += 1;
      const retryDelay = Math.min(10_000, 1_200 * Math.max(1, this.reconnectAttempt));

      this.reconnectTimer = window.setTimeout(() => {
        this.connect();
      }, retryDelay);

      void this.checkSessionValid();
    };
  }

  reconnectNow(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.connect();
  }

  disconnect(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (this.socket) {
      this.manualClose = true;
      this.socket.close();
      this.manualClose = false;
      this.socket = null;
    }

    this.status = 'offline';
  }

  destroy(): void {
    this.disconnect();
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.onOnline);
    }
  }

  dismissPrompt(): void {
    this.dismissedPromptId = this.agentSnapshot.interactivePrompt?.promptId ?? null;
    this.agentSnapshot = {
      ...this.agentSnapshot,
      interactivePrompt: null,
    };
  }

  private async checkSessionValid(): Promise<void> {
    try {
      const session = await api.call('GET /api/auth/session');
      if (!session.authenticated) {
        this.options.onUnauthorized?.();
      }
    } catch {
      // transient network failure; backoff will retry
    }
  }

  private handleMessage(envelope: WebsocketEnvelope): void {
    const previousRepo = this.agentSnapshot.repo;
    if (envelope.type === 'interactive_prompt') this.dismissedPromptId = null;

    const next = applyAgentEnvelope(this.agentSnapshot, envelope);
    const dismissed = next.interactivePrompt?.promptId === this.dismissedPromptId;
    this.agentSnapshot = dismissed ? { ...next, interactivePrompt: null } : next;

    const repo = this.agentSnapshot.repo;
    if (repo && repo.absolutePath !== previousRepo?.absolutePath) {
      this.options.onRepoSelected?.(repo);
    }
    if (envelope.type === 'snapshot') {
      this.status = 'connected';
    } else if (envelope.type === 'workspace_changed') {
      this.options.onWorkspaceChange?.(envelope.payload.path);
    }
  }
}
