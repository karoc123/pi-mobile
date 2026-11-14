import { describe, expect, it } from 'vitest';

import { fileName, joinPath, parentPath, withCopySuffix } from './paths.js';

describe('paths', () => {
  it.each([
    ['.', '.'],
    ['', '.'],
    ['README.md', '.'],
    ['src/lib/a.ts', 'src/lib'],
    ['src/', '.'],
  ])('parentPath(%j) is %j', (input, expected) => {
    expect(parentPath(input)).toBe(expected);
  });

  it('joins onto the root or a folder without doubled slashes', () => {
    expect(joinPath('.', '/notes.md')).toBe('notes.md');
    expect(joinPath('', 'notes.md')).toBe('notes.md');
    expect(joinPath('docs/', 'notes.md')).toBe('docs/notes.md');
  });

  it('names copies before the last extension and keeps dotfiles whole', () => {
    expect(fileName('src/a.ts')).toBe('a.ts');
    expect(withCopySuffix('src/a.test.ts')).toBe('src/a.test-copy.ts');
    expect(withCopySuffix('Makefile')).toBe('Makefile-copy');
    expect(withCopySuffix('cfg/.env')).toBe('cfg/.env-copy');
  });
});
