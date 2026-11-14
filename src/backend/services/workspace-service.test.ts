// @vitest-environment node

import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { runCommandMock } = vi.hoisted(() => ({
  runCommandMock: vi.fn(),
}));

vi.mock('../utils/process.js', () => ({
  runCommand: runCommandMock,
}));

import { WorkspaceService } from './workspace-service.js';

describe('WorkspaceService', () => {
  let tempDir = '';

  beforeEach(() => {
    runCommandMock.mockReset();
  });

  afterEach(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = '';
    }
  });

  it('clones repositories using git clone command', async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'pi-mobile-workspace-'));

    runCommandMock
      .mockResolvedValueOnce({ stdout: '', stderr: '' })
      .mockResolvedValueOnce({ stdout: `${path.join(tempDir, 'repo-clone')}\n`, stderr: '' });

    const service = new WorkspaceService(tempDir);

    const repo = await service.cloneRepo('git@github.com:example/repo.git', 'repo-clone');

    expect(repo.name).toBe('repo-clone');
    expect(runCommandMock).toHaveBeenNthCalledWith(1, 'git', [
      'clone',
      'git@github.com:example/repo.git',
      path.join(tempDir, 'repo-clone'),
    ]);
  });

  it('activates selections one at a time in order and skips re-selecting the active repo', async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'pi-mobile-workspace-'));
    await mkdir(path.join(tempDir, 'a'));
    await mkdir(path.join(tempDir, 'b'));
    runCommandMock.mockImplementation(async (_git, args: string[]) => ({
      stdout: `${args[1]}\n`,
      stderr: '',
    }));
    const log: string[] = [];
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const service = new WorkspaceService(tempDir, undefined, async (repo) => {
      log.push(`start ${repo.name}`);
      if (repo.name === 'a' && log.length === 1) await firstBlocked;
      log.push(`end ${repo.name}`);
    });

    const first = service.selectRepo('a');
    const second = service.selectRepo('b');
    await vi.waitFor(() => expect(log).toEqual(['start a']));
    // HTTP routes see the newest pick immediately, while activation stays ordered.
    expect(service.getCurrentRepo()?.name).toBe('b');
    releaseFirst();
    await Promise.all([first, second]);
    await service.selectRepo('b');

    expect(log).toEqual(['start a', 'end a', 'start b', 'end b']);
  });

  it('retries activation after it failed', async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'pi-mobile-workspace-'));
    await mkdir(path.join(tempDir, 'a'));
    runCommandMock.mockImplementation(async (_git, args: string[]) => ({
      stdout: `${args[1]}\n`,
      stderr: '',
    }));
    const activate = vi.fn().mockRejectedValueOnce(new Error('watch failed'));
    const service = new WorkspaceService(tempDir, undefined, activate);

    await expect(service.selectRepo('a')).rejects.toThrow('watch failed');
    await service.selectRepo('a');

    expect(activate).toHaveBeenCalledTimes(2);
  });
});
