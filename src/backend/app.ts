import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import cookieParser from 'cookie-parser';
import express, { type NextFunction, type Request, type Response } from 'express';

import type { ApiRoute } from '../shared/api.js';
import type { ApiErrorResponse, BackendLogLevel } from '../shared/contracts.js';

import type { AppConfig } from './config.js';
import { parseRouteInput, registerApiRoute, type ApiHandler } from './http/api-route.js';
import { AuthService } from './services/auth-service.js';
import { FileService, MAX_FILE_BYTES } from './services/file-service.js';
import { GitService } from './services/git-service.js';
import { LogService } from './services/log-service.js';
import { PiAgentService } from './services/pi-agent-service.js';
import { PiAuthService, PiAuthServiceError } from './services/pi-auth-service.js';
import { ResourceHealthService } from './services/resource-health-service.js';
import { WorkspaceService } from './services/workspace-service.js';
import { resolveWithin } from './utils/path-utils.js';
import { HttpError, isHttpError } from './utils/http-error.js';

type AppServices = {
  config: AppConfig;
  authService: AuthService;
  logService: LogService;
  workspaceService: WorkspaceService;
  fileService: FileService;
  gitService: GitService;
  resourceHealthService: ResourceHealthService;
  piAgentService: PiAgentService;
  piAuthService: PiAuthService;
  serverStartedAt: Date;
  shutdownSignal?: AbortSignal;
};

export function createApp(services: AppServices) {
  const {
    config,
    authService,
    logService,
    workspaceService,
    fileService,
    gitService,
    piAgentService,
    piAuthService,
  } = services;
  const app = express();
  const on = <R extends ApiRoute>(route: R, handler: ApiHandler<R>) =>
    registerApiRoute(app, route, handler);
  const sessionToken = (request: Request) =>
    request.cookies?.[config.sessionCookieName] as string | undefined;
  const repo = () => workspaceService.requireCurrentRepo();

  app.use((request, response, next) => {
    if (request.path === '/api/files/raw' && request.method === 'PUT') {
      return next();
    }
    express.json({ limit: '2mb' })(request, response, next);
  });
  app.use(cookieParser());

  app.use('/api', (_request, response, next) => {
    response.setHeader('Cache-Control', 'no-store, max-age=0');
    response.setHeader('Pragma', 'no-cache');
    response.setHeader('Expires', '0');
    next();
  });

  app.use((request, response, next) => {
    const requestId = request.header('x-request-id')?.trim() || randomUUID();
    response.locals.requestId = requestId;
    response.setHeader('x-request-id', requestId);

    if (request.method === 'DELETE' && request.path === '/api/logs') {
      return next();
    }

    const startedAt = Date.now();
    const details = { method: request.method, path: request.path };
    logService.info('Request started.', {
      source: 'http',
      event: 'request_start',
      requestId,
      details,
    });
    response.on('finish', () => {
      const level: BackendLogLevel =
        response.statusCode >= 500 ? 'error' : response.statusCode >= 400 ? 'warn' : 'info';
      logService[level]('Request completed.', {
        source: 'http',
        event: 'request_finish',
        requestId,
        details: {
          ...details,
          statusCode: response.statusCode,
          durationMs: Date.now() - startedAt,
        },
      });
    });
    next();
  });

  // Public routes.

  on('GET /api/health', async () => {
    const resources = await services.resourceHealthService.check();
    return {
      ok: true,
      status: resources.allRequiredAccessible ? 'healthy' : 'degraded',
      serverTime: new Date().toISOString(),
      startedAt: services.serverStartedAt.toISOString(),
      uptimeSeconds: Math.floor(process.uptime()),
      resources,
    };
  });

  on('GET /api/auth/session', (_input, request) => {
    const authenticated = authService.isValid(sessionToken(request));
    return { authenticated, repo: authenticated ? workspaceService.getCurrentRepo() : null };
  });

  on('POST /api/auth/login', ({ password }, _request, response) => {
    const token = authService.login(password);
    if (!token) {
      // Answered directly so a mistyped password is not logged as a server failure.
      sendApiError(response, new HttpError(401, 'unauthorized', 'Invalid password.'));
      return;
    }
    response.cookie(config.sessionCookieName, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: config.sessionCookieSecure,
      path: '/',
    });
    return { authenticated: true, repo: workspaceService.getCurrentRepo() };
  });

  app.use('/api', (request, response, next) => {
    if (!authService.isValid(sessionToken(request))) {
      sendApiError(response, new HttpError(401, 'unauthorized', 'Unauthorized.'));
      return;
    }
    next();
  });

  // Authenticated routes: the gate above guarantees a session token from here on.
  const owner = (request: Request) => sessionToken(request)!;

  on('POST /api/auth/logout', async (_input, request, response) => {
    authService.logout(owner(request));
    response.clearCookie(config.sessionCookieName, { path: '/' });
    await piAuthService.cancelLogin(owner(request));
    return { authenticated: false };
  });

  on('GET /api/pi/auth/status', () => piAuthService.getStatus());
  on('GET /api/pi/auth/oauth', (_input, request) => ({
    login: piAuthService.getLogin(owner(request))?.state ?? null,
  }));
  on('POST /api/pi/auth/oauth', ({ provider, method }, request) =>
    piAuthService.startLogin(owner(request), provider.trim(), method ?? 'device_code'),
  );
  on('POST /api/pi/auth/oauth/respond', ({ id, promptId, answer }, request) => {
    piAuthService.respondLogin(owner(request), id, promptId, answer);
  });
  on('POST /api/pi/auth/oauth/cancel', async ({ id }, request) => {
    const flow = piAuthService.requireLogin(owner(request), id);
    await piAuthService.cancelLogin(owner(request));
    return flow.state;
  });
  on('POST /api/pi/auth/login-token', ({ provider, token }) =>
    piAuthService.loginToken(provider.trim(), token.trim()),
  );
  on('POST /api/pi/auth/logout', ({ provider }) => piAuthService.logout(provider.trim()));

  app.get('/api/pi/auth/oauth/stream', (request, response) => {
    const sessionOwner = owner(request);
    const flow = piAuthService.requireLogin(sessionOwner, request.query.id);
    openEventStream(response, services.shutdownSignal, () => authService.isValid(sessionOwner));
    const unsubscribe = flow.subscribe((state) => {
      response.write(`data: ${JSON.stringify(state)}\n\n`);
    });
    response.on('close', unsubscribe);
  });

  on('GET /api/workspaces/browse', async ({ path: currentPath = '.' }) => ({
    currentPath,
    entries: await workspaceService.browse(currentPath),
    currentRepo: workspaceService.getCurrentRepo(),
  }));

  on('POST /api/workspaces/select', async ({ path: repoPath }) => ({
    repo: await workspaceService.selectRepo(repoPath),
  }));

  on('POST /api/workspaces/clone', async ({ remoteUrl, destinationPath }) => {
    try {
      const repo = await workspaceService.cloneRepo(
        remoteUrl.trim(),
        destinationPath?.trim() || undefined,
      );
      return { ok: true, repo };
    } catch (error) {
      if (error instanceof Error && error.message.toLowerCase().includes('already exists')) {
        throw new HttpError(409, 'conflict', 'Destination path already exists.');
      }
      throw error;
    }
  });

  on('GET /api/files/browse', async ({ path: currentPath = '.' }) => ({
    currentPath,
    entries: await fileService.browse(repo(), currentPath),
  }));
  on('GET /api/files/content', ({ path: filePath }) => fileService.readFile(repo(), filePath));
  on('POST /api/files/write', async ({ path: filePath, content }) => {
    await fileService.writeFile(repo(), entryPath(filePath), content);
  });
  on('POST /api/files/create', async ({ path: rawPath, content = '' }) => {
    const filePath = entryPath(rawPath);
    await fileService.createFile(repo(), filePath, content);
    return { ok: true, path: filePath };
  });
  on('POST /api/files/create-directory', async ({ path: rawPath }) => {
    const directoryPath = entryPath(rawPath);
    await fileService.createDirectory(repo(), directoryPath);
    return { ok: true, path: directoryPath };
  });
  on('POST /api/files/duplicate', async ({ sourcePath, targetPath }) => {
    const target = entryPath(targetPath);
    await fileService.duplicateFile(repo(), entryPath(sourcePath), target);
    return { ok: true, path: target };
  });
  for (const route of ['POST /api/files/move', 'POST /api/files/rename'] as const) {
    on(route, async (input) => {
      const fromPath = entryPath(input.fromPath);
      const toPath = entryPath(input.toPath);
      await fileService.movePath(repo(), fromPath, toPath);
      return { ok: true, fromPath, toPath };
    });
  }
  on('POST /api/files/delete', async ({ path: rawPath }) => {
    const filePath = entryPath(rawPath);
    await fileService.deletePath(repo(), filePath);
    return { ok: true, path: filePath };
  });

  app.get('/api/files/raw', async (request, response) => {
    const filePath = entryPath(String(request.query.path ?? ''));
    const absolutePath = resolveWithin(repo().absolutePath, filePath);
    const inline =
      request.query.download !== '1' &&
      /\.(png|jpe?g|gif|webp|bmp|avif|ico|tiff?)$/i.test(filePath);
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', 'sandbox');
    await new Promise<void>((resolve, reject) => {
      const done = (error?: Error) => (error ? reject(error) : resolve());
      if (inline) {
        response.sendFile(absolutePath, { dotfiles: 'allow' }, done);
      } else {
        response.download(absolutePath, path.basename(absolutePath), { dotfiles: 'allow' }, done);
      }
    });
  });

  app.put('/api/files/raw', async (request, response) => {
    const filePath = entryPath(String(request.query.path ?? ''));
    if (Number(request.headers['content-length']) > MAX_FILE_BYTES) {
      response.setHeader('Connection', 'close');
      throw new HttpError(413, 'payload_too_large', 'File size exceeds 50MB limit.');
    }
    try {
      await fileService.writeStream(repo(), filePath, request);
    } catch (error) {
      if (isHttpError(error) && error.statusCode === 413) {
        response.setHeader('Connection', 'close');
      }
      if (request.aborted) throw new HttpError(400, 'bad_request', 'Upload aborted.');
      throw error;
    }
    response.json({ ok: true, path: filePath });
  });

  on('GET /api/git/diff', async () => {
    const [files, sync] = await Promise.all([
      gitService.getDiff(repo()),
      gitService.getRemoteSyncStatus(repo()),
    ]);
    return { files, sync };
  });
  on('POST /api/git/commit', async ({ message }) => ({
    commitSha: await gitService.commit(repo(), message),
  }));
  on('POST /api/git/pull', async () => ({ summary: await gitService.pull(repo()) }));
  on('POST /api/git/push', async () => ({ summary: await gitService.push(repo()) }));
  on('GET /api/git/branches', async () => {
    const [branches, current] = await Promise.all([
      gitService.getBranches(repo()),
      gitService.getCurrentBranch(repo()),
    ]);
    return { branches, current };
  });
  on('POST /api/git/branch/switch', async ({ name }) => {
    await gitService.switchBranch(repo(), name);
  });
  on('POST /api/git/branch/create', async ({ name }) => {
    await gitService.createBranch(repo(), name);
  });
  on('POST /api/git/hunk', async ({ diff, action }) => {
    await gitService.applyHunk(repo(), diff, action);
  });
  on('POST /api/git/stage-all', async () => {
    await gitService.stageAll(repo());
  });
  on('POST /api/git/unstage-all', async () => {
    await gitService.unstageAll(repo());
  });

  on('GET /api/logs', (query) => logService.queryLogs(query));
  on('DELETE /api/logs', async (_input, _request, response) => {
    await logService.clear();
    response.status(204).end();
  });

  app.get('/api/logs/stream', (request, response) => {
    const query = parseRouteInput('GET /api/logs', request);
    openEventStream(response, services.shutdownSignal);
    const writeEvent = (event: string, payload: unknown) => {
      response.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    };
    response.write('retry: 3000\n\n');
    writeEvent('ready', { ok: true });

    const unsubscribe = logService.subscribe((entry) => writeEvent('log', entry), query);
    response.on('close', unsubscribe);
  });

  // Outside the API table: Wear OS reads both shapes from this one route.
  app.get('/api/agent/state', (request, response) => {
    response.json(
      request.query.minimal === 'true'
        ? piAgentService.getMinimalSnapshot()
        : piAgentService.getSnapshot(),
    );
  });
  on('GET /api/agent/command-state', () => piAgentService.getCommandState());
  on('POST /api/agent/command', (command) => piAgentService.executeCommand(command));
  on('POST /api/agent/prompt', async ({ prompt }, _request, response) => {
    await piAgentService.prompt(prompt);
    response.status(202);
    return { accepted: true };
  });
  on('POST /api/agent/abort', async () => {
    await piAgentService.abort();
  });
  // Wear OS expects `{ ok: true }` here rather than the command response.
  on('POST /api/agent/new-session', async () => {
    await piAgentService.executeCommand({ command: 'new-session' });
  });

  const publicDir = path.resolve(process.cwd(), 'dist/public');
  const indexFile = path.join(publicDir, 'index.html');

  if (config.nodeEnv === 'production' && existsSync(indexFile)) {
    app.use(express.static(publicDir));
    app.get(/^(?!\/api).*/, (_request, response) => {
      response.sendFile(indexFile);
    });
  } else if (config.nodeEnv === 'development') {
    app.get(/^(?!\/api|\/ws).*/, (request, response) => {
      response.redirect(307, `http://${request.hostname}:5173${request.originalUrl}`);
    });
  }

  app.use((error: unknown, request: Request, response: Response, _next: NextFunction) => {
    const { statusCode, payload } = toApiError(toHttpError(error, request), response);

    logService.error('Request failed.', {
      source: 'http',
      event: 'request_failed',
      requestId: payload.error.requestId,
      details: {
        code: payload.error.code,
        statusCode,
        message: payload.error.message,
        error:
          error instanceof Error
            ? { name: error.name, message: error.message, stack: error.stack }
            : { value: String(error) },
      },
    });

    response.status(statusCode).json(payload);
  });

  return app;
}

function openEventStream(
  response: Response,
  shutdownSignal: AbortSignal | undefined,
  isAlive: () => boolean = () => true,
) {
  response.setHeader('Content-Type', 'text/event-stream');
  response.setHeader('Cache-Control', 'no-store, no-transform');
  response.setHeader('X-Accel-Buffering', 'no');
  response.flushHeaders();

  const heartbeat = setInterval(() => {
    if (!isAlive()) {
      response.end();
      return;
    }
    response.write(': heartbeat\n\n');
  }, 15_000);
  const stop = () => response.end();
  shutdownSignal?.addEventListener('abort', stop, { once: true });
  response.on('close', () => {
    clearInterval(heartbeat);
    shutdownSignal?.removeEventListener('abort', stop);
  });
}

// path.posix.normalize also catches "foo/.." so no mutating file route can target the repository root.
function entryPath(value: string) {
  const trimmed = value.trim();

  if (trimmed.length === 0 || path.posix.normalize(trimmed) === '.') {
    throw new HttpError(400, 'bad_request', 'A path inside the repository is required.');
  }

  return trimmed;
}

/** Maps service and runtime errors to their HTTP meaning in one place. */
function toHttpError(error: unknown, request: Request): HttpError {
  if (isHttpError(error)) {
    return error;
  }

  if (error instanceof PiAuthServiceError) {
    switch (error.code) {
      case 'login_not_found':
        return new HttpError(404, 'not_found', error.message);
      case 'login_conflict':
        return new HttpError(409, 'validation_error', error.message);
      case 'invalid_response':
        return new HttpError(400, 'bad_request', error.message);
      default:
        return new HttpError(400, 'validation_error', error.message);
    }
  }

  if (error instanceof SyntaxError && 'body' in error) {
    return new HttpError(400, 'validation_error', 'Malformed JSON request body.');
  }

  if (request.path.startsWith('/api/files/')) {
    const { code, status, statusCode } = (error ?? {}) as {
      code?: string;
      status?: number;
      statusCode?: number;
    };
    if (code === 'EEXIST') {
      return new HttpError(409, 'conflict', 'Target path already exists.');
    }
    if (code === 'ENOENT' || (status ?? statusCode) === 404) {
      return new HttpError(404, 'not_found', 'Path does not exist.');
    }
  }

  return new HttpError(
    500,
    'internal_error',
    error instanceof Error ? error.message : 'Unexpected server error.',
  );
}

function sendApiError(response: Response, error: HttpError) {
  const { statusCode, payload } = toApiError(error, response);
  response.status(statusCode).json(payload);
}

function toApiError(
  error: HttpError,
  response: Response,
): { statusCode: number; payload: ApiErrorResponse } {
  return {
    statusCode: error.statusCode,
    payload: {
      ok: false,
      error: {
        code: error.code,
        message: error.message,
        requestId: String(response.locals.requestId ?? randomUUID()),
        retriable: error.retriable,
        details: error.details,
      },
    },
  };
}
