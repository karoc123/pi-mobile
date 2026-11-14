import path from 'node:path';

import type { AppConfig } from '../config.js';

/** Synthetic password shared by backend tests; never a real credential. */
export const TEST_PASSWORD = 'test-password';

/**
 * AppConfig for tests: everything the app writes (logs, usage, agent and session dirs)
 * lives under `root`, so tests stay isolated from the developer's real pi setup.
 */
export function testConfig(root: string, overrides: Partial<AppConfig> = {}): AppConfig {
  const state = path.join(root, '.pi-mobile');
  return {
    nodeEnv: 'test',
    host: '127.0.0.1',
    port: 3000,
    appPassword: TEST_PASSWORD,
    workspaceRoot: root,
    modelUsagePath: path.join(state, 'model-usage.json'),
    logsDirPath: path.join(state, 'logs'),
    logLevel: 'debug',
    sessionCookieName: 'pi_mobile_session',
    sessionCookieSecure: false,
    piAgentDir: path.join(state, 'agent'),
    piSessionDir: path.join(state, 'sessions'),
    ...overrides,
  };
}
