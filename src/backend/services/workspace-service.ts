import { access, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

import type { SelectedRepo, WorkspaceEntry } from '../../shared/contracts.js';

import { relativeFrom, resolveWithin } from '../utils/path-utils.js';
import { runCommand } from '../utils/process.js';

type RepoActivation = (repo: SelectedRepo) => Promise<void>;

/**
 * Owns the selected repository. Every selection (default, pick, clone) runs the
 * activation hook (file watcher, agent session) one at a time, in the order the
 * selections resolve, so a slow activation can never overtake a newer pick.
 * Re-selecting the active repository skips the hook (no watcher restart on the Pi).
 */
export class WorkspaceService {
  private currentRepo: SelectedRepo | null = null;
  private activation: Promise<void> = Promise.resolve();
  private activePath: string | null = null;

  constructor(
    private readonly rootPath: string,
    private readonly defaultRepo?: string,
    private readonly activate: RepoActivation = async () => {},
  ) {}

  async initializeDefaultRepo() {
    if (this.defaultRepo) {
      return this.select(await this.resolveRepo(this.defaultRepo));
    }

    if (await isGitRepo(this.rootPath)) {
      return this.select(createSelectedRepo(this.rootPath, this.rootPath));
    }

    return null;
  }

  async browse(relativePath = '.') {
    const absolutePath = resolveWithin(this.rootPath, relativePath);
    const entries = await readdir(absolutePath, { withFileTypes: true });
    const directories = entries
      .filter(
        (entry) =>
          entry.isDirectory() &&
          entry.name !== '.git' &&
          entry.name !== 'node_modules' &&
          entry.name !== '.pi-mobile',
      )
      .sort((left, right) => left.name.localeCompare(right.name));

    return Promise.all(
      directories.map(async (entry): Promise<WorkspaceEntry> => {
        const entryPath = path.join(absolutePath, entry.name);
        return {
          name: entry.name,
          relativePath: relativeFrom(this.rootPath, entryPath),
          kind: 'directory',
          isGitRepo: await isGitRepo(entryPath),
        };
      }),
    );
  }

  getCurrentRepo() {
    return this.currentRepo;
  }

  async selectRepo(relativePath: string) {
    return this.select(await this.resolveRepo(relativePath));
  }

  async cloneRepo(remoteUrl: string, destinationPath?: string) {
    const normalizedRemoteUrl = remoteUrl.trim();

    if (!normalizedRemoteUrl) {
      throw new Error('Remote URL is required.');
    }

    const relativeDestinationPath = resolveCloneDestinationPath(
      normalizedRemoteUrl,
      destinationPath,
    );
    const absoluteDestinationPath = resolveWithin(this.rootPath, relativeDestinationPath);

    if (await pathExists(absoluteDestinationPath)) {
      throw new Error('Destination path already exists.');
    }

    await runCommand('git', ['clone', normalizedRemoteUrl, absoluteDestinationPath]);

    const repositoryRoot = await getGitRoot(absoluteDestinationPath);

    if (!repositoryRoot) {
      throw new Error('Cloned directory is not a Git repository.');
    }

    resolveWithin(this.rootPath, relativeFrom(this.rootPath, repositoryRoot));
    return this.select(createSelectedRepo(this.rootPath, repositoryRoot));
  }

  requireCurrentRepo() {
    if (!this.currentRepo) {
      throw new Error('No repository is currently selected.');
    }

    return this.currentRepo;
  }

  private async select(repo: SelectedRepo) {
    this.currentRepo = repo;
    const activation = this.activation.then(async () => {
      if (this.activePath !== repo.absolutePath) {
        await this.activate(repo);
        this.activePath = repo.absolutePath;
      }
    });
    this.activation = activation.catch(() => {});
    await activation;
    return repo;
  }

  private async resolveRepo(relativePath: string) {
    const absolutePath = resolveWithin(this.rootPath, relativePath);
    const entryStats = await stat(absolutePath);

    if (!entryStats.isDirectory()) {
      throw new Error('Selected path is not a directory.');
    }

    const repositoryRoot = await getGitRoot(absolutePath);

    if (!repositoryRoot) {
      throw new Error('Selected directory is not a Git repository.');
    }

    resolveWithin(this.rootPath, relativeFrom(this.rootPath, repositoryRoot));

    return createSelectedRepo(this.rootPath, repositoryRoot);
  }
}

function createSelectedRepo(rootPath: string, absolutePath: string): SelectedRepo {
  return {
    name: path.basename(absolutePath),
    relativePath: relativeFrom(rootPath, absolutePath),
    absolutePath,
  };
}

async function isGitRepo(candidatePath: string) {
  if (await pathExists(path.join(candidatePath, '.git'))) {
    return true;
  }

  return (await getGitRoot(candidatePath)) !== null;
}

async function getGitRoot(candidatePath: string): Promise<string | null> {
  try {
    const { stdout } = await runCommand('git', [
      '-C',
      candidatePath,
      'rev-parse',
      '--show-toplevel',
    ]);
    return stdout.trim();
  } catch {
    return null;
  }
}

async function pathExists(candidatePath: string) {
  try {
    await access(candidatePath);
    return true;
  } catch {
    return false;
  }
}

function resolveCloneDestinationPath(remoteUrl: string, destinationPath?: string) {
  const providedDestinationPath = destinationPath?.trim();

  if (providedDestinationPath && providedDestinationPath.length > 0) {
    if (providedDestinationPath === '.' || providedDestinationPath === '..') {
      throw new Error('Destination path must point to a subdirectory.');
    }

    return providedDestinationPath;
  }

  return deriveCloneDirectoryName(remoteUrl);
}

function deriveCloneDirectoryName(remoteUrl: string) {
  const normalized = remoteUrl.trim().replace(/[\\/]+$/, '');
  const separatorIndex = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf(':'));
  const rawName = (separatorIndex >= 0 ? normalized.slice(separatorIndex + 1) : normalized)
    .replace(/\.git$/i, '')
    .trim();
  const sanitized = rawName.replace(/[<>:"|?*\u0000]/g, '-').replace(/[\\/]/g, '-');

  if (sanitized.length === 0 || sanitized === '.' || sanitized === '..') {
    return 'cloned-repo';
  }

  return sanitized;
}
