import { describe, expect, it } from 'vitest';

import { FILE_ACTIONS, type FileActionContext } from './file-actions.js';

const inDocs: FileActionContext = { currentPath: 'docs', selectedPath: 'docs/a.md' };
const nothingOpen: FileActionContext = { currentPath: '.', selectedPath: '' };

describe('FILE_ACTIONS', () => {
  it('creates and uploads inside the browsed folder', () => {
    expect(FILE_ACTIONS['create-file'].target(' b.md ', inDocs)).toBe('docs/b.md');
    expect(FILE_ACTIONS['upload-file'].target('b.png', nothingOpen)).toBe('b.png');
    expect(FILE_ACTIONS['create-directory'].target('  ', inDocs)).toBeNull();
    expect(FILE_ACTIONS['create-directory'].target('.', nothingOpen)).toBeNull();
  });

  it('takes typed targets for copies and moves, but only with an open file', () => {
    expect(FILE_ACTIONS['duplicate-file'].input?.initial(inDocs)).toBe('docs/a-copy.md');
    expect(FILE_ACTIONS['move-file'].target(' out/a.md ', inDocs)).toBe('out/a.md');
    expect(FILE_ACTIONS['rename-file'].target('.', inDocs)).toBeNull();
    expect(FILE_ACTIONS['rename-file'].target('b.md', nothingOpen)).toBeNull();
  });

  it('deletes and downloads the open file', () => {
    expect(FILE_ACTIONS['delete-file'].target('', inDocs)).toBe('docs/a.md');
    expect(FILE_ACTIONS['download-file'].target('', nothingOpen)).toBeNull();
  });
});
