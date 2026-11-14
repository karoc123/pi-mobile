import { api, apiFetch } from './api.js';
import { editorState } from './editor-state.svelte.js';
import { fileName, joinPath, parentPath, withCopySuffix } from './paths.js';

export type FileActionMode =
  | 'create-file'
  | 'create-directory'
  | 'upload-file'
  | 'download-file'
  | 'duplicate-file'
  | 'rename-file'
  | 'move-file'
  | 'delete-file';

/** Where the editor is: the browsed folder and the open file (empty when none). */
export interface FileActionContext {
  currentPath: string;
  selectedPath: string;
}

/** Everything a submitted action needs besides the resolved target path. */
export interface FileActionRequest {
  target: string;
  source: string;
  content?: string;
  file?: Blob;
}

interface FileAction {
  menuLabel: string;
  title: string;
  submitLabel: string;
  /** Only offered while a file is open. */
  needsFile: boolean;
  danger?: boolean;
  okText?: string;
  /** Path field of the sheet; actions without one act on the open file. */
  input?: { label: string; placeholder: string; initial: (context: FileActionContext) => string };
  /** Target path for the typed input, or null while the action cannot run. */
  target: (input: string, context: FileActionContext) => string | null;
  /** Server call; download runs in the browser instead. */
  submit?: (request: FileActionRequest) => Promise<unknown>;
}

const inFolder = (input: string, { currentPath }: FileActionContext) => {
  const name = input.trim();
  const path = joinPath(currentPath, name);
  return name && path !== '.' ? path : null;
};
const typedTarget = (input: string, { selectedPath }: FileActionContext) => {
  const path = input.trim();
  return selectedPath && path && path !== '.' ? path : null;
};
const openFile = (_input: string, { selectedPath }: FileActionContext) => selectedPath || null;
const targetField = {
  label: 'Target path',
  placeholder: 'src/new-name.ts',
  initial: ({ selectedPath }: FileActionContext) => selectedPath,
};
const moveTo = ({ source, target }: FileActionRequest) => ({ fromPath: source, toPath: target });

export const FILE_ACTIONS: Record<FileActionMode, FileAction> = {
  'create-file': {
    menuLabel: 'New file',
    title: 'Create file',
    submitLabel: 'Create file',
    needsFile: false,
    okText: 'File created.',
    input: { label: 'File path', placeholder: 'notes/new-file.md', initial: () => 'new-file.txt' },
    target: inFolder,
    submit: ({ target, content }) =>
      api.call('POST /api/files/create', { path: target, content: content ?? '' }),
  },
  'create-directory': {
    menuLabel: 'New folder',
    title: 'Create folder',
    submitLabel: 'Create folder',
    needsFile: false,
    okText: 'Folder created.',
    input: { label: 'Folder path', placeholder: 'notes/new-folder', initial: () => 'new-folder' },
    target: inFolder,
    submit: ({ target }) => api.call('POST /api/files/create-directory', { path: target }),
  },
  'upload-file': {
    menuLabel: 'Upload file',
    title: 'Upload file',
    submitLabel: 'Select file...',
    needsFile: false,
    okText: 'File uploaded.',
    input: {
      label: 'Upload as',
      placeholder: 'target/file.ext',
      initial: ({ selectedPath }) => (selectedPath ? fileName(selectedPath) : 'uploaded-file'),
    },
    target: inFolder,
    submit: ({ target, file }) =>
      apiFetch(`/api/files/raw?path=${encodeURIComponent(target)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: file,
      }),
  },
  'download-file': {
    menuLabel: 'Download file',
    title: 'Download file',
    submitLabel: 'Download file',
    needsFile: true,
    target: openFile,
  },
  'duplicate-file': {
    menuLabel: 'Duplicate file',
    title: 'Duplicate file',
    submitLabel: 'Duplicate file',
    needsFile: true,
    okText: 'File duplicated.',
    input: { ...targetField, initial: ({ selectedPath }) => withCopySuffix(selectedPath) },
    target: typedTarget,
    submit: ({ source, target }) =>
      api.call('POST /api/files/duplicate', { sourcePath: source, targetPath: target }),
  },
  'rename-file': {
    menuLabel: 'Rename file',
    title: 'Rename file',
    submitLabel: 'Rename file',
    needsFile: true,
    okText: 'File renamed.',
    input: targetField,
    target: typedTarget,
    submit: (request) => api.call('POST /api/files/rename', moveTo(request)),
  },
  'move-file': {
    menuLabel: 'Move file',
    title: 'Move file',
    submitLabel: 'Move file',
    needsFile: true,
    okText: 'File moved.',
    input: targetField,
    target: typedTarget,
    submit: (request) => api.call('POST /api/files/move', moveTo(request)),
  },
  'delete-file': {
    menuLabel: 'Delete file',
    title: 'Delete file',
    submitLabel: 'Delete file',
    needsFile: true,
    danger: true,
    okText: 'File deleted.',
    target: openFile,
    submit: ({ target }) => api.call('POST /api/files/delete', { path: target }),
  },
};

/**
 * Runs a server-side file action and brings the editor up to date: the affected folder
 * is reloaded and the resulting file opened (a new folder is only listed, a deleted
 * file is closed).
 */
export async function performFileAction(mode: FileActionMode, request: FileActionRequest) {
  const folder = editorState.currentPath;
  await FILE_ACTIONS[mode].submit?.(request);
  if (mode === 'delete-file') editorState.closeDocument();
  await editorState.browse(mode === 'create-directory' ? folder : parentPath(request.target));
  if (mode !== 'create-directory' && mode !== 'delete-file') {
    await editorState.openFile(request.target);
  }
}
