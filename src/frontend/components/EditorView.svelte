<script lang="ts">
  import { untrack, type Component } from 'svelte';

  import { api, run, type RunOptions } from '../lib/api.js';
  import { editorPrefs, type EditorFontSize } from '../lib/editor-prefs.svelte.js';
  import { editorState } from '../lib/editor-state.svelte.js';
  import {
    FILE_ACTIONS,
    performFileAction,
    type FileActionMode,
    type FileActionRequest,
  } from '../lib/file-actions.js';
  import { fileName, parentPath } from '../lib/paths.js';
  import { toast } from '../lib/toast.svelte.js';
  import type { WorkspaceChange } from '../lib/workspace-change.js';
  import ChoiceGroup from './ChoiceGroup.svelte';
  import Sheet from './Sheet.svelte';

  interface Props {
    active?: boolean;
    workspaceChange?: WorkspaceChange;
    onworkspacechange?: (path?: string) => void;
  }

  const {
    active = false,
    workspaceChange = { path: '', version: 0 },
    onworkspacechange = () => {},
  }: Props = $props();

  const COLLAPSIBLE_MAX_WIDTH = 859;
  const MODES = Object.keys(FILE_ACTIONS) as FileActionMode[];

  let actionsOpen = $state(false);
  /** Selected action in the sheet; null shows the action menu. */
  let actionMode = $state<FileActionMode | null>(null);
  let actionInput = $state('');
  let newFileContent = $state('');
  let browserCollapsed = $state(false);
  let canCollapseBrowser = $state(false);
  let lastAutoCollapsedFilePath = $state('');
  let fileInputElement = $state<HTMLInputElement | null>(null);
  let busy = $state<string | null>(null);

  let CodeEditorComponent = $state<Component<{
    value?: string;
    filePath?: string;
    readOnly?: boolean;
    lineNumbers?: boolean;
    fontSizePx?: number;
    onchange?: (value: string) => void;
  }> | null>(null);
  let codeEditorPromise = $state<Promise<void> | null>(null);
  let codeEditorError = $state('');

  const LINE_NUMBER_OPTIONS = [
    { value: true, label: 'Line numbers' },
    { value: false, label: 'No line numbers' },
  ];
  const FONT_SIZE_OPTIONS: Array<{ value: EditorFontSize; label: string }> = [
    { value: 'small', label: 'Small' },
    { value: 'medium', label: 'Medium' },
    { value: 'large', label: 'Large' },
  ];

  /** On narrow screens an open file takes the whole view; the browser returns via "Files". */
  const browserHidden = $derived(
    canCollapseBrowser && browserCollapsed && editorState.selectedFilePath !== '',
  );

  const action = $derived(actionMode ? FILE_ACTIONS[actionMode] : null);
  const actionContext = $derived({
    currentPath: editorState.currentPath,
    selectedPath: editorState.selectedFilePath,
  });
  const actionTarget = $derived(action?.target(actionInput, actionContext) ?? null);
  const folderLabel = $derived(
    editorState.currentPath === '.' ? 'the repo root' : editorState.currentPath,
  );

  function openActions() {
    actionsOpen = !actionsOpen;
    actionMode = null;
  }

  function closeActions() {
    actionsOpen = false;
    actionMode = null;
  }

  function selectAction(mode: FileActionMode) {
    actionMode = mode;
    actionInput = FILE_ACTIONS[mode].input?.initial(actionContext) ?? '';
    newFileContent = '';
  }

  function runAction<T>(key: string, task: () => Promise<T>, okText?: RunOptions<T>['okText']) {
    return run(task, { okText, busy: (isBusy) => (busy = isBusy ? key : null) });
  }

  async function perform(mode: FileActionMode, request: FileActionRequest) {
    await runAction(
      'action',
      async () => {
        await performFileAction(mode, request);
        onworkspacechange(request.target);
      },
      FILE_ACTIONS[mode].okText,
    );
    closeActions();
  }

  async function submitAction(event?: Event) {
    event?.preventDefault();
    const mode = actionMode;
    const target = actionTarget;
    if (busy !== null || !mode || target === null) return;

    if (mode === 'upload-file') {
      fileInputElement?.click();
    } else if (mode === 'download-file') {
      downloadFile(target);
      closeActions();
    } else if (mode !== 'delete-file' || window.confirm(`Delete ${target}?`)) {
      await perform(mode, {
        target,
        source: editorState.selectedFilePath,
        content: newFileContent,
      });
    }
  }

  function downloadFile(filePath: string) {
    const link = document.createElement('a');
    link.href = `/api/files/raw?path=${encodeURIComponent(filePath)}&download=1`;
    link.download = fileName(filePath);
    document.body.appendChild(link);
    link.click();
    link.remove();
    toast.show('File downloaded.', 'success');
  }

  async function handleFileSelected(event: Event) {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    const target = actionTarget;
    if (file && target !== null) {
      await perform('upload-file', { target, source: '', file });
    }
    input.value = '';
  }

  async function saveFile() {
    if (!editorState.selectedFilePath || !editorState.dirty || busy !== null) {
      return;
    }

    const savedPath = editorState.selectedFilePath;
    const savedContent = editorState.draftContent;
    await runAction(
      'save',
      async () => {
        await api.call('POST /api/files/write', {
          path: savedPath,
          content: savedContent,
        });
        editorState.markSaved(savedPath, savedContent);
        onworkspacechange(savedPath);
      },
      'File saved.',
    );
  }

  $effect(() => {
    if (!active) return;
    untrack(() => {
      if (editorState.loadedPath === null && !editorState.loading) {
        void editorState.browse(editorState.currentPath);
      }
    });
  });

  $effect(() => {
    const { path: changePath, version } = workspaceChange;
    if (version === 0) return;

    const selectedPath = untrack(() => editorState.selectedFilePath);
    const isDirty = untrack(() => editorState.dirty);
    if (!selectedPath || isDirty) return;

    if (!changePath || changePath === selectedPath) {
      void editorState.openFile(selectedPath);
    }
  });

  $effect(() => {
    if (editorState.selectedFilePath && editorState.fileKind === 'text') {
      void ensureCodeEditorLoaded();
    }
  });

  $effect(() => {
    if (
      editorState.selectedFilePath &&
      editorState.selectedFilePath !== lastAutoCollapsedFilePath
    ) {
      browserCollapsed = canCollapseBrowser;
      lastAutoCollapsedFilePath = editorState.selectedFilePath;
    }
  });

  function syncCollapseCapability() {
    if (typeof window === 'undefined') {
      return;
    }

    canCollapseBrowser = window.innerWidth <= COLLAPSIBLE_MAX_WIDTH;

    if (!canCollapseBrowser && browserCollapsed) {
      browserCollapsed = false;
    }
  }

  $effect(() => {
    syncCollapseCapability();
    window.addEventListener('resize', syncCollapseCapability, { passive: true });

    return () => {
      window.removeEventListener('resize', syncCollapseCapability);
    };
  });

  async function ensureCodeEditorLoaded() {
    if (CodeEditorComponent || codeEditorPromise) {
      return codeEditorPromise;
    }

    codeEditorError = '';
    codeEditorPromise = import('./CodeEditor.svelte')
      .then((module) => {
        CodeEditorComponent = module.default;
      })
      .catch((error) => {
        codeEditorError = error instanceof Error ? error.message : 'Unexpected editor load error.';
      })
      .finally(() => {
        codeEditorPromise = null;
      });

    return codeEditorPromise;
  }
</script>

<section class="view-shell editor-view">
  <div class="editor-bar">
    {#if canCollapseBrowser && editorState.selectedFilePath}
      <button
        class="ghost-button compact"
        type="button"
        onclick={() => (browserCollapsed = !browserCollapsed)}
        aria-expanded={!browserCollapsed}
      >
        Files
      </button>
    {/if}
    <h2 class="editor-bar-title" title={editorState.selectedFilePath}>
      {editorState.selectedFilePath ? fileName(editorState.selectedFilePath) : 'Select a file'}
    </h2>
    <button
      class="secondary-button compact"
      type="button"
      onclick={openActions}
      aria-expanded={actionsOpen}
    >
      Actions
    </button>
  </div>

  <Sheet
    open={actionsOpen}
    onclose={closeActions}
    eyebrow="Editor actions"
    title={action?.title ?? 'Choose action'}
    ariaLabel="Editor actions"
  >
    {#if !action}
      <div class="editor-action-menu">
        {#each MODES as mode (mode)}
          {const entry = $derived(FILE_ACTIONS[mode])}
          {#if !entry.needsFile || editorState.selectedFilePath}
            <button
              class={entry.danger ? 'danger-button' : 'secondary-button'}
              type="button"
              onclick={() => selectAction(mode)}
            >
              {entry.menuLabel}
            </button>
          {/if}
        {/each}
        {#if !editorState.selectedFilePath}
          <p class="empty-state small">
            Open a file to unlock download, duplicate, rename, move and delete actions.
          </p>
        {/if}
        <div class="editor-display-options">
          <p class="eyebrow">Display</p>
          <ChoiceGroup
            label="Line numbers"
            options={LINE_NUMBER_OPTIONS}
            value={editorPrefs.lineNumbers}
            onchange={(value) => editorPrefs.setLineNumbers(value)}
            columns={2}
          />
          <ChoiceGroup
            label="Font size"
            options={FONT_SIZE_OPTIONS}
            value={editorPrefs.fontSize}
            onchange={(value) => editorPrefs.setFontSize(value)}
            columns={3}
          />
        </div>
      </div>
    {:else}
      <form class="editor-actions-form" onsubmit={submitAction}>
        {#if action.needsFile && action.input}
          <p class="empty-state small">
            Current file: <strong>{editorState.selectedFilePath}</strong>
          </p>
        {/if}
        {#if action.input}
          <label class="field-label" for="file-action-path">{action.input.label}</label>
          <input
            id="file-action-path"
            class="text-input"
            bind:value={actionInput}
            placeholder={action.input.placeholder}
            autocomplete="off"
          />
        {/if}

        {#if actionMode === 'create-file'}
          <label class="field-label" for="new-file-content">Initial content</label>
          <textarea
            id="new-file-content"
            class="text-input editor-actions-textarea"
            bind:value={newFileContent}
            placeholder="Optional starter content"></textarea>
          <p class="empty-state small">Creates the file inside {folderLabel}.</p>
        {:else if actionMode === 'create-directory'}
          <p class="empty-state small">Creates the folder inside {folderLabel}.</p>
        {:else if actionMode === 'upload-file'}
          <p class="empty-state small">
            Select a file from your device to upload into {folderLabel}.
          </p>
        {:else if actionMode === 'download-file'}
          <p class="empty-state small">
            Download <strong>{editorState.selectedFilePath}</strong> to your device.
          </p>
        {:else if actionMode === 'delete-file'}
          <p class="empty-state small">
            The file <strong>{editorState.selectedFilePath}</strong> will be permanently deleted from
            the repository working tree.
          </p>
        {/if}

        <div class="editor-actions-footer">
          <button class="ghost-button" type="button" onclick={() => (actionMode = null)}>
            Back
          </button>
          <button
            class={action.danger ? 'danger-button' : 'primary-button'}
            type="submit"
            disabled={actionTarget === null || busy !== null}
          >
            {busy ? 'Working...' : action.submitLabel}
          </button>
        </div>
      </form>
    {/if}
  </Sheet>

  <div class="editor-layout">
    {#if !browserHidden}
      <aside class="file-browser card-panel">
        <div class="browser-toolbar">
          <strong>{editorState.currentPath === '.' ? 'Repo root' : editorState.currentPath}</strong>
          {#if editorState.currentPath !== '.'}
            <button
              class="ghost-button compact"
              type="button"
              onclick={() => editorState.browse(parentPath(editorState.currentPath))}
            >
              ↑
            </button>
          {/if}
        </div>

        {#if editorState.loading}
          <p class="empty-state small">Loading files...</p>
        {:else if editorState.entries.length === 0}
          <p class="empty-state small">No files in this directory.</p>
        {:else}
          <div class="browser-list">
            {#each editorState.entries as entry (entry.relativePath)}
              <button
                class={[
                  'browser-entry',
                  {
                    selected:
                      entry.kind === 'file' && entry.relativePath === editorState.selectedFilePath,
                  },
                ]}
                type="button"
                onclick={() => {
                  if (entry.kind === 'directory') {
                    void editorState.browse(entry.relativePath);
                  } else {
                    browserCollapsed = canCollapseBrowser;
                    void editorState.openFile(entry.relativePath);
                  }
                }}
              >
                <strong>{entry.name}</strong>
                <span>{entry.kind === 'directory' ? 'Open folder' : entry.relativePath}</span>
              </button>
            {/each}
          </div>
        {/if}
      </aside>
    {/if}

    <div class="editor-panel card-panel">
      {#if editorState.selectedFilePath}
        {#if editorState.fileKind === 'image'}
          <div class="editor-image-preview">
            <img
              src={`/api/files/raw?path=${encodeURIComponent(editorState.selectedFilePath)}`}
              alt={editorState.selectedFilePath}
              loading="lazy"
            />
          </div>
        {:else if editorState.fileKind === 'binary'}
          <div class="empty-state-card compact">
            <h3>Binary file</h3>
            <p>This file is binary and cannot be edited in the browser.</p>
            <button
              class="secondary-button"
              type="button"
              onclick={() => downloadFile(editorState.selectedFilePath)}
            >
              Download file
            </button>
          </div>
        {:else}
          {#if CodeEditorComponent}
            {#key editorState.selectedFilePath}
              <CodeEditorComponent
                value={editorState.draftContent}
                filePath={editorState.selectedFilePath}
                lineNumbers={editorPrefs.lineNumbers}
                fontSizePx={editorPrefs.fontSizePx}
                onchange={(content: string) => editorState.updateDraft(content)}
              />
            {/key}
          {:else if codeEditorPromise}
            <div class="empty-state-card compact">
              <h3>Loading editor engine...</h3>
              <p>CodeMirror is loading only when a file is opened.</p>
            </div>
          {:else}
            <div class="empty-state-card compact">
              <h3>Could not load editor engine</h3>
              <p>{codeEditorError || 'Unexpected editor load error.'}</p>
            </div>
          {/if}
        {/if}
      {:else}
        <div class="empty-state-card compact">
          <h3>No file selected</h3>
          <p>Pick a file from the browser to edit it directly inside the mobile UI.</p>
        </div>
      {/if}

      {#if editorState.dirty || busy === 'save'}
        <div class="editor-save-bar">
          <button class="primary-button" type="button" onclick={saveFile} disabled={busy !== null}>
            {busy === 'save' ? 'Saving...' : 'Save changes'}
          </button>
        </div>
      {/if}
    </div>
  </div>

  <input
    type="file"
    bind:this={fileInputElement}
    onchange={handleFileSelected}
    style="display: none"
    aria-hidden="true"
  />
</section>

<style>
  .editor-view {
    gap: 0.75rem;
  }

  .editor-bar {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .editor-bar-title {
    flex: 1;
    min-width: 0;
    margin: 0;
    font-size: 1rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .editor-layout {
    display: grid;
    gap: 1rem;
  }

  .file-browser {
    display: grid;
    gap: 0.75rem;
    align-content: start;
  }

  .browser-toolbar {
    display: flex;
    justify-content: space-between;
    gap: 0.75rem;
    align-items: center;
    min-width: 0;
  }

  .browser-toolbar strong {
    overflow-wrap: anywhere;
  }

  .browser-list {
    display: grid;
    gap: 0.75rem;
  }

  .browser-entry {
    width: 100%;
    text-align: left;
    display: flex;
    flex-direction: column;
    gap: 0.18rem;
    background: var(--surface-strong);
    border: 1px solid var(--line);
    border-radius: 0.4rem;
    padding: 0.75rem 0.95rem;
    transition:
      transform 120ms ease,
      background 120ms ease;
  }

  .browser-entry span {
    color: var(--muted);
    font-size: 0.85rem;
    overflow-wrap: anywhere;
  }

  .browser-entry.selected {
    background: color-mix(in srgb, var(--accent) 16%, var(--surface-strong));
    border-color: var(--accent);
  }

  .editor-panel {
    display: grid;
    gap: 0.85rem;
    align-content: start;
    min-width: 0;
  }

  /* Sits above the bottom navigation so the nav never covers the save action. */
  .editor-save-bar {
    position: sticky;
    bottom: 5rem;
    z-index: 19;
    display: flex;
    justify-content: flex-end;
  }

  .editor-save-bar .primary-button {
    box-shadow: 0 0.25rem 0.9rem var(--overlay);
  }

  .editor-display-options {
    display: grid;
    gap: 0.5rem;
    padding-top: 0.75rem;
    margin-top: 0.25rem;
    border-top: 1px solid var(--line);
  }

  .editor-action-menu {
    display: grid;
    gap: 0.6rem;
  }

  .editor-actions-form {
    display: grid;
    gap: 0.75rem;
  }

  .editor-actions-textarea {
    min-height: 7rem;
    resize: vertical;
  }

  .editor-actions-footer {
    display: flex;
    justify-content: space-between;
    gap: 0.75rem;
    align-items: center;
    margin-top: 0.5rem;
  }

  .editor-image-preview {
    min-height: 56vh;
    border-radius: 0.5rem;
    border: 1px solid var(--line);
    background: var(--surface-strong);
    padding: 0.65rem;
    display: grid;
    place-items: center;
    overflow: auto;
  }

  .editor-image-preview img {
    display: block;
    width: auto;
    height: auto;
    max-width: 100%;
    max-height: min(78vh, 56rem);
    object-fit: contain;
  }

  @media (max-width: 859px) {
    .editor-view,
    .editor-layout {
      gap: 0;
    }

    /* Right padding keeps the title and actions clear of the fixed status/menu buttons. */
    .editor-bar {
      position: sticky;
      top: 0;
      z-index: 2;
      min-height: 2.95rem;
      padding: 0.3rem 7.75rem 0.3rem 0.5rem;
      background: var(--bg);
      border-bottom: 1px solid var(--line);
    }

    .file-browser {
      border-width: 0 0 1px;
      border-radius: 0;
      padding: 0.75rem;
    }

    .editor-panel {
      border: none;
      border-radius: 0;
      padding: 0;
      background: transparent;
    }

    .editor-panel :global(.empty-state-card) {
      margin: 0.75rem;
    }

    .editor-image-preview {
      border: none;
      border-radius: 0;
    }

    .editor-save-bar {
      position: fixed;
      left: 0.5rem;
      right: 0.5rem;
      bottom: 3.75rem;
    }

    .editor-save-bar .primary-button {
      flex: 1;
      padding: 0.6rem 0.95rem;
    }
  }

  @media (min-width: 860px) {
    .editor-layout {
      grid-template-columns: 20rem minmax(0, 1fr);
    }

    .file-browser,
    .editor-panel {
      min-height: 18rem;
    }
  }
</style>
