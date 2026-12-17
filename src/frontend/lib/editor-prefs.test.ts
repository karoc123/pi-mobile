import { beforeEach, describe, expect, it } from 'vitest';

import { EditorPrefs } from './editor-prefs.svelte.js';

describe('EditorPrefs', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('persists changes and restores them in a new instance', () => {
    const prefs = new EditorPrefs();
    prefs.setLineNumbers(false);
    prefs.setFontSize('small');

    const restored = new EditorPrefs();
    expect(restored.lineNumbers).toBe(false);
    expect(restored.fontSize).toBe('small');
    expect(restored.fontSizePx).toBe(12);
  });

  it('ignores corrupt or invalid stored values', () => {
    window.localStorage.setItem('pimobile.editor-prefs', '{not json');
    expect(new EditorPrefs().fontSize).toBe('medium');

    window.localStorage.setItem(
      'pimobile.editor-prefs',
      JSON.stringify({ lineNumbers: 'yes', fontSize: 'huge' }),
    );
    const prefs = new EditorPrefs();
    expect(prefs.fontSize).toBe('medium');
    expect(prefs.lineNumbers).toBe(window.innerWidth > 859);
  });
});
