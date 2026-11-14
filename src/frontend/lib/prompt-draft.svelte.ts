const storageKey = (scope: string) => `pi-mobile:prompt-draft:${scope}`;

function storage() {
  return typeof window === 'undefined' ? null : window.sessionStorage;
}

/**
 * The chat composer's unsent text, kept per repository in sessionStorage so a reload or a
 * view switch does not lose it. Other surfaces (command palette, slash commands) put text
 * into the composer with `seed`, which also asks the composer to focus it.
 */
export class PromptDraft {
  #scope = 'default';
  #text = $state('');
  /** Increments on every `seed`; the composer focuses when it sees a new value. */
  seeded = $state(0);

  get text() {
    return this.#text;
  }

  set text(value: string) {
    this.#text = value;
    if (value.trim()) storage()?.setItem(storageKey(this.#scope), value);
    else storage()?.removeItem(storageKey(this.#scope));
  }

  /** Switches to another repository's draft. */
  useScope(scope: string) {
    if (scope === this.#scope) return;
    this.#scope = scope;
    this.#text = storage()?.getItem(storageKey(scope)) ?? '';
  }

  seed(value: string) {
    this.text = value;
    this.seeded += 1;
  }
}
