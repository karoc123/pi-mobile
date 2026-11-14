import { beforeEach, describe, expect, it } from 'vitest';

import { PromptDraft } from './prompt-draft.svelte.js';

describe('PromptDraft', () => {
  beforeEach(() => window.sessionStorage.clear());

  it('keeps one draft per scope across instances and drops blank drafts', () => {
    const draft = new PromptDraft();
    draft.useScope('repo-a');
    draft.text = 'fix the build';
    draft.useScope('repo-b');
    expect(draft.text).toBe('');
    draft.text = 'other';

    const reloaded = new PromptDraft();
    reloaded.useScope('repo-a');
    expect(reloaded.text).toBe('fix the build');

    reloaded.text = '   ';
    expect(window.sessionStorage.getItem('pi-mobile:prompt-draft:repo-a')).toBeNull();
  });

  it('counts seeds so the composer can focus seeded text', () => {
    const draft = new PromptDraft();
    draft.seed('/review ');
    draft.seed('/review ');
    expect(draft.text).toBe('/review ');
    expect(draft.seeded).toBe(2);
  });
});
