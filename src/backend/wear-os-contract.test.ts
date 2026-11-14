// @vitest-environment node

import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';

import request from 'supertest';
import { Type, type TSchema } from 'typebox';
import { Value } from 'typebox/value';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentMinimalState } from '../shared/contracts.js';
import { createApp } from './app.js';
import { AuthService } from './services/auth-service.js';
import { GitService } from './services/git-service.js';
import { LogService } from './services/log-service.js';
import { WorkspaceService } from './services/workspace-service.js';
import { TEST_PASSWORD, testConfig } from './test-support/config.js';
import { runCommand } from './utils/process.js';

/*
 * Replays the requests of the Wear OS client (pi-mobile-wear-app, ApiClient.kt) and checks
 * the responses against its Moshi models (Models.kt). Moshi's Kotlin adapter rejects a
 * missing or null value for a non-null property, so the schemas below mirror the Kotlin
 * nullability exactly; extra fields are ignored by the watch and allowed here.
 */
const Nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);
const RepoInfo = Nullable(
  Type.Object({ name: Nullable(Type.String()), relativePath: Nullable(Type.String()) }),
);
const WorkspaceRepo = Type.Object({
  name: Type.String(),
  relativePath: Type.String(),
  absolutePath: Nullable(Type.String()),
});
const wear = {
  login: Type.Object({ authenticated: Type.Boolean(), repo: RepoInfo }),
  session: Type.Object({ authenticated: Type.Boolean(), repo: RepoInfo }),
  minimalState: Type.Object({
    repoName: Nullable(Type.String()),
    runtimePhase: Type.String(),
    pendingMessageCount: Type.Integer(),
    lastError: Nullable(Type.String()),
    lastMessagePreview: Nullable(Type.String()),
    lastMessageFull: Nullable(Type.String()),
    usage: Type.Object({
      totalCost: Type.Number(),
      totalTokens: Type.Integer(),
      modelId: Nullable(Type.String()),
    }),
  }),
  browse: Type.Object({
    currentPath: Type.String(),
    entries: Type.Array(
      Type.Object({
        name: Type.String(),
        relativePath: Type.String(),
        kind: Type.String(),
        isGitRepo: Type.Boolean(),
      }),
    ),
    currentRepo: Nullable(WorkspaceRepo),
  }),
  select: Type.Object({ repo: WorkspaceRepo }),
  commit: Type.Object({ commitSha: Type.String() }),
  error: Type.Object({
    ok: Type.Boolean(),
    error: Type.Object({
      code: Type.String(),
      message: Type.String(),
      requestId: Type.String(),
      retriable: Type.Boolean(),
    }),
  }),
};

function expectWearShape(schema: TSchema, body: unknown) {
  expect([...Value.Errors(schema, body)]).toEqual([]);
}

const minimalState: AgentMinimalState = {
  repoName: 'demo',
  runtimePhase: 'idle',
  pendingMessageCount: 0,
  lastError: null,
  lastMessagePreview: 'Done.',
  lastMessageFull: 'Done.',
  usage: { totalCost: 0.25, totalTokens: 1200, modelId: null },
};

describe('Wear OS client contract', () => {
  let root = '';
  let logService: LogService;
  let agent: { [key: string]: ReturnType<typeof vi.fn> };
  let app: ReturnType<typeof createApp>;

  // The watch sends these headers on every request, including bodiless GETs.
  const watch = (method: 'get' | 'post', url: string, cookie?: string[]) => {
    const pending = request(app)
      [method](url)
      .set('Accept', 'application/json')
      .set('Content-Type', 'application/json');
    return cookie ? pending.set('Cookie', cookie) : pending;
  };
  const login = async () => {
    const response = await watch('post', '/api/auth/login').send(
      JSON.stringify({ password: TEST_PASSWORD }),
    );
    return { response, cookie: [response.get('Set-Cookie')![0]!.split(';')[0]!] };
  };

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'pi-mobile-wear-'));
    const repoPath = path.join(root, 'demo');
    await mkdir(repoPath);
    await runCommand('git', ['init'], { cwd: repoPath });
    await runCommand('git', ['config', 'user.email', 'test@example.com'], { cwd: repoPath });
    await runCommand('git', ['config', 'user.name', 'Wear Test'], { cwd: repoPath });

    const config = testConfig(root);
    logService = new LogService({ logDirPath: config.logsDirPath, minLevel: 'error' });
    agent = {
      getMinimalSnapshot: vi.fn(() => minimalState),
      prompt: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined),
      executeCommand: vi.fn(async () => ({ message: 'Started a new session.', prompt: null })),
    };
    app = createApp({
      config,
      authService: new AuthService(config.appPassword),
      logService,
      workspaceService: new WorkspaceService(root),
      gitService: new GitService(),
      piAgentService: agent,
      serverStartedAt: new Date(),
    } as never);
  });

  afterEach(async () => {
    await logService.flush();
    await rm(root, { recursive: true, force: true });
  });

  it('logs in, checks the session and reports a wrong password in the error shape', async () => {
    const rejected = await watch('post', '/api/auth/login').send('{"password":"wrong"}');
    expect(rejected.status).toBe(401);
    expectWearShape(wear.error, rejected.body);

    const { response, cookie } = await login();
    expect(response.status).toBe(200);
    expectWearShape(wear.login, response.body);

    const session = await watch('get', '/api/auth/session', cookie);
    expect(session.status).toBe(200);
    expectWearShape(wear.session, session.body);
    expect(session.body.authenticated).toBe(true);
  });

  it('browses and selects a workspace, then reads the minimal agent state', async () => {
    const { cookie } = await login();

    const browse = await watch('get', '/api/workspaces/browse', cookie);
    expect(browse.status).toBe(200);
    expectWearShape(wear.browse, browse.body);
    expect(browse.body.entries).toContainEqual(expect.objectContaining({ isGitRepo: true }));

    const select = await watch('post', '/api/workspaces/select', cookie).send('{"path":"demo"}');
    expect(select.status).toBe(200);
    expectWearShape(wear.select, select.body);

    const session = await watch('get', '/api/auth/session', cookie);
    expect(session.body.repo).toMatchObject({ name: 'demo', relativePath: 'demo' });

    const state = await watch('get', '/api/agent/state?minimal=true', cookie);
    expect(state.status).toBe(200);
    expectWearShape(wear.minimalState, state.body);
  });

  it('accepts prompt, abort and new-session with the payloads the watch sends', async () => {
    const { cookie } = await login();

    const prompt = await watch('post', '/api/agent/prompt', cookie).send(
      JSON.stringify({ prompt: 'Summarise "notes"\nplease' }),
    );
    expect(prompt.status).toBe(202);
    expect(agent.prompt).toHaveBeenCalledWith('Summarise "notes"\nplease');

    for (const url of ['/api/agent/abort', '/api/agent/new-session']) {
      const response = await watch('post', url, cookie).send('{}');
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ ok: true });
    }
    expect(agent.abort).toHaveBeenCalledOnce();
    expect(agent.executeCommand).toHaveBeenCalledWith({ command: 'new-session' });
  });

  it('commits staged changes and rejects a blank message as a client error', async () => {
    const { cookie } = await login();
    await watch('post', '/api/workspaces/select', cookie).send('{"path":"demo"}');
    await writeFile(path.join(root, 'demo', 'notes.md'), 'synthetic notes\n', 'utf8');
    await runCommand('git', ['add', 'notes.md'], { cwd: path.join(root, 'demo') });

    const blank = await watch('post', '/api/git/commit', cookie).send('{"message":"  "}');
    expect(blank.status).toBe(400);
    expectWearShape(wear.error, blank.body);
    expect(blank.body.error.retriable).toBe(false);

    const commit = await watch('post', '/api/git/commit', cookie).send(
      '{"message":"Add notes from watch"}',
    );
    expect(commit.status).toBe(200);
    expectWearShape(wear.commit, commit.body);
    expect(commit.body.commitSha).toMatch(/^[0-9a-f]{40}$/);
  });

  it('answers every watch route with the error shape while logged out', async () => {
    for (const [method, url] of [
      ['get', '/api/agent/state?minimal=true'],
      ['post', '/api/agent/prompt'],
      ['post', '/api/agent/abort'],
      ['post', '/api/agent/new-session'],
      ['get', '/api/workspaces/browse'],
      ['post', '/api/workspaces/select'],
      ['post', '/api/git/commit'],
    ] as const) {
      const response = await watch(method, url).send(method === 'post' ? '{}' : undefined);
      expect(response.status, url).toBe(401);
      expectWearShape(wear.error, response.body);
    }
  });
});
