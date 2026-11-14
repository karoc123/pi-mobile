// @vitest-environment node

import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { applyAgentEnvelope, emptyAgentSnapshot } from '../../shared/agent-state.js';

import { LogService } from './log-service.js';
import { ModelUsageStore } from './model-usage-store.js';
import { PiAgentService } from './pi-agent-service.js';
import { testConfig } from '../test-support/config.js';

describe('PiAgentService', () => {
  let tempDir = '';
  const services: PiAgentService[] = [];
  const logs: LogService[] = [];

  afterEach(async () => {
    await Promise.all(services.splice(0).map((service) => service.dispose()));
    await Promise.all(logs.splice(0).map((log) => log.flush()));
    vi.unstubAllEnvs();
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = '';
    }
  });

  it('wires prompt and command-state using test provider and snapshot push', async () => {
    vi.stubEnv('PI_TEST_PROVIDER', '1');
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'pi-mobile-agent-wiring-'));
    await mkdir(path.join(tempDir, 'repo-b'), { recursive: true });

    const logService = new LogService({
      logDirPath: path.join(tempDir, '.pi-mobile', 'logs'),
      minLevel: 'debug',
    });

    const events: string[] = [];
    let clientState = emptyAgentSnapshot;
    const service = new PiAgentService(
      testConfig(tempDir),
      (event) => {
        events.push(event.type);
        clientState = applyAgentEnvelope(clientState, event);
      },
      new ModelUsageStore(path.join(tempDir, '.pi-mobile', 'model-usage.json')),
      logService.child({ source: 'agent' }),
    );

    services.push(service);
    logs.push(logService);
    await service.selectRepo({
      name: 'repo-b',
      relativePath: 'repo-b',
      absolutePath: path.join(tempDir, 'repo-b'),
    });

    await service.prompt('single word done');

    const stateAfterPrompt = await service.getCommandState();
    const snapshotAfterPrompt = service.getSnapshot();

    expect(stateAfterPrompt.session?.totalMessages).toBe(3);
    expect(snapshotAfterPrompt.messages.at(-1)?.text).toBe('DONE');
    expect(snapshotAfterPrompt.messages.at(-1)?.status).toBe('complete');
    expect(events.filter((type) => type === 'chat_message_added').length).toBe(2);
    expect(events.includes('chat_message_updated')).toBe(true);
    expect(events.includes('snapshot')).toBe(true);
    expect(clientState.messages).toEqual(snapshotAfterPrompt.messages);
    expect(clientState.repo).toEqual(snapshotAfterPrompt.repo);
    expect(clientState.lastError).toBe(snapshotAfterPrompt.lastError);

    await service.executeCommand({ command: 'new-session' });

    const stateAfterReset = await service.getCommandState();
    expect(stateAfterReset.session?.totalMessages).toBe(0);
    expect(clientState.messages).toEqual([]);
  });

  it('emits agent_settled and ensures last agent_status has isStreaming: false and runtimePhase: idle', async () => {
    vi.stubEnv('PI_TEST_PROVIDER', '1');
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'pi-mobile-agent-settled-'));
    await mkdir(path.join(tempDir, 'repo-settled'), { recursive: true });

    const logService = new LogService({
      logDirPath: path.join(tempDir, '.pi-mobile', 'logs'),
      minLevel: 'debug',
    });

    const statusPayloads: Array<{ isStreaming: boolean; runtimePhase: string }> = [];
    const service = new PiAgentService(
      testConfig(tempDir),
      (event) => {
        if (event.type === 'agent_status') {
          statusPayloads.push({
            isStreaming: event.payload.isStreaming,
            runtimePhase: event.payload.runtimePhase,
          });
        }
      },
      new ModelUsageStore(path.join(tempDir, '.pi-mobile', 'model-usage.json')),
      logService.child({ source: 'agent' }),
    );

    services.push(service);
    logs.push(logService);
    await service.selectRepo({
      name: 'repo-settled',
      relativePath: 'repo-settled',
      absolutePath: path.join(tempDir, 'repo-settled'),
    });

    statusPayloads.length = 0;

    await service.prompt('single word done');

    // Wait for agent run to settle
    const startTime = Date.now();
    while (Date.now() - startTime < 3000) {
      if (statusPayloads.length > 0 && statusPayloads.at(-1)?.isStreaming === false) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    expect(statusPayloads.length).toBeGreaterThan(0);
    const lastStatus = statusPayloads.at(-1);
    expect(lastStatus).toBeDefined();
    expect(lastStatus?.isStreaming).toBe(false);
    expect(lastStatus?.runtimePhase).toBe('idle');
  });
});
