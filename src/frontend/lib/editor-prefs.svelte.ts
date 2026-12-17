const STORAGE_KEY = 'pimobile.editor-prefs';
const NARROW_MAX_WIDTH = 859;

export const EDITOR_FONT_SIZES = { small: 12, medium: 14, large: 16 } as const;
export type EditorFontSize = keyof typeof EDITOR_FONT_SIZES;

function isFontSize(value: unknown): value is EditorFontSize {
  return typeof value === 'string' && value in EDITOR_FONT_SIZES;
}

/** Per-device editor display preferences, persisted in localStorage. */
export class EditorPrefs {
  lineNumbers = $state(true);
  fontSize = $state<EditorFontSize>('medium');

  constructor() {
    this.load();
  }

  get fontSizePx(): number {
    return EDITOR_FONT_SIZES[this.fontSize];
  }

  load(): void {
    this.lineNumbers = typeof window === 'undefined' || window.innerWidth > NARROW_MAX_WIDTH;
    this.fontSize = 'medium';

    try {
      const stored: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? 'null');
      if (typeof stored !== 'object' || stored === null) return;
      const { lineNumbers, fontSize } = stored as Record<string, unknown>;
      if (typeof lineNumbers === 'boolean') this.lineNumbers = lineNumbers;
      if (isFontSize(fontSize)) this.fontSize = fontSize;
    } catch {
      // Unreadable or blocked storage falls back to the defaults above.
    }
  }

  setLineNumbers(value: boolean): void {
    this.lineNumbers = value;
    this.persist();
  }

  setFontSize(value: EditorFontSize): void {
    this.fontSize = value;
    this.persist();
  }

  private persist(): void {
    try {
      window.localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ lineNumbers: this.lineNumbers, fontSize: this.fontSize }),
      );
    } catch {
      // Preferences still apply for this page load when storage is unavailable.
    }
  }
}

export const editorPrefs = new EditorPrefs();
