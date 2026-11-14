// @vitest-environment node

import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

import { isHttpError } from '../utils/http-error.js';
import { registerApiRoute } from './api-route.js';

function createTestApp() {
  const app = express();
  app.use(express.json());
  const commit = vi.fn();
  const logs = vi.fn((query: unknown) => ({
    entries: [],
    hasMore: false,
    nextBeforeSeq: null,
    query,
  }));
  registerApiRoute(app, 'POST /api/git/commit', async ({ message }) => {
    commit(message);
    return { commitSha: 'abc' };
  });
  registerApiRoute(app, 'POST /api/git/stage-all', () => {});
  registerApiRoute(app, 'GET /api/logs', (query) => logs(query));
  registerApiRoute(app, 'POST /api/agent/command', () => ({ message: 'ok', prompt: null }));
  app.use(
    (error: unknown, _request: express.Request, response: express.Response, _next: unknown) => {
      response
        .status(isHttpError(error) ? error.statusCode : 500)
        .json({ message: (error as Error).message });
    },
  );
  return { app, commit, logs };
}

describe('registerApiRoute', () => {
  it('passes the validated body and answers with the handler result', async () => {
    const { app, commit } = createTestApp();

    const response = await request(app).post('/api/git/commit').send({ message: 'msg' });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ commitSha: 'abc' });
    expect(commit).toHaveBeenCalledWith('msg');
  });

  it('rejects invalid bodies with 400 before the handler runs', async () => {
    const { app, commit } = createTestApp();

    const missing = await request(app).post('/api/git/commit').send({});
    const wrongType = await request(app).post('/api/git/commit').send({ message: 1 });
    const badCommand = await request(app).post('/api/agent/command').send({ command: 'run-bash' });

    expect([missing.status, wrongType.status, badCommand.status]).toEqual([400, 400, 400]);
    expect(wrongType.body.message).toContain('/message');
    expect(commit).not.toHaveBeenCalled();
  });

  it('answers { ok: true } when the handler returns nothing', async () => {
    const { app } = createTestApp();

    const response = await request(app).post('/api/git/stage-all');

    expect(response.body).toEqual({ ok: true });
  });

  it('converts and validates query parameters', async () => {
    const { app, logs } = createTestApp();

    const valid = await request(app).get('/api/logs?limit=5&level=warn');
    const invalidLimit = await request(app).get('/api/logs?limit=0');
    const invalidLevel = await request(app).get('/api/logs?level=loud');

    expect(valid.status).toBe(200);
    expect(logs).toHaveBeenCalledWith({ limit: 5, level: 'warn' });
    expect(invalidLimit.status).toBe(400);
    expect(invalidLevel.status).toBe(400);
  });
});
