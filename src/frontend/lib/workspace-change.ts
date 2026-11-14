/**
 * Bumped whenever files may have changed (watcher event, own edit, repo switch).
 * `path` names the changed file, or is empty when anything may have changed.
 */
export interface WorkspaceChange {
  path: string;
  version: number;
}
