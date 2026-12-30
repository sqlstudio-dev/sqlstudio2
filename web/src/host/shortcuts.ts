/**
 * Keyboard shortcuts as the user's platform writes them. The app names a shortcut once, as 'Ctrl+Shift+Enter'; macOS shows
 * ⇧⌘↵ and announces "Shift+Command+Enter", other platforms show and announce the name itself.
 */

/** WebKit has no navigator.userAgentData, and navigator.platform is deprecated; every macOS browser and WKWebView says Macintosh. */
export const isMacOS = typeof navigator !== 'undefined' && /\bMacintosh\b/.test(navigator.userAgent);

/**
 * Whether this key press is Option+Shift+F on macOS. It types a character there (Ï), so the F is found by its key code, which
 * follows the keyboard layout as in CodeMirror's own bindings; `code` would be the position of F on a US keyboard.
 */
export const isMacFormatKey = (event: KeyboardEvent) => isMacOS && event.keyCode === 70 && event.altKey && event.shiftKey
  && !event.metaKey && !event.ctrlKey && !event.isComposing;

// In the order macOS writes them.
const MODIFIERS = [
  { name: 'Alt', symbol: '⌥', word: 'Option' },
  { name: 'Shift', symbol: '⇧', word: 'Shift' },
  { name: 'Ctrl', symbol: '⌘', word: 'Command' },
];
const KEY_SYMBOLS: Readonly<Record<string, string>> = { Enter: '↵' };
const KEY_WORDS: Readonly<Record<string, string>> = { ',': 'Comma', '↑': 'Up Arrow', '↓': 'Down Arrow' };

const split = (shortcut: string) => {
  const parts = shortcut.split('+');
  return { key: parts[parts.length - 1], modifiers: MODIFIERS.filter(({ name }) => parts.slice(0, -1).includes(name)) };
};

/** The shortcut as shown: ⇧⌘↵ on macOS (a gesture keeps its word: ⌘ wheel), unchanged elsewhere. */
export function shownShortcut(shortcut: string, mac = isMacOS): string {
  if (!mac) return shortcut;
  const { key, modifiers } = split(shortcut);
  const shownKey = KEY_SYMBOLS[key] ?? key;
  return modifiers.map(({ symbol }) => symbol).join('') + (shownKey.length > 1 ? ' ' : '') + shownKey;
}

/** The shortcut in words, for screen readers: Shift+Command+Enter on macOS, unchanged elsewhere. */
export function spokenShortcut(shortcut: string, mac = isMacOS): string {
  if (!mac) return shortcut;
  const { key, modifiers } = split(shortcut);
  return [...modifiers.map(({ word }) => word), KEY_WORDS[key] ?? key].join('+');
}

/**
 * The tooltip props of a control. Shortcuts in the text stand in braces: 'Undo ({Ctrl+Z})'. A tooltip is also announced, so on
 * macOS its description is given in words.
 */
export function shortcutTitle(text: string, mac = isMacOS): { title: string; 'aria-description'?: string } {
  const fill = (format: (shortcut: string, mac: boolean) => string) => text.replace(/\{([^}]+)\}/g, (_, shortcut: string) => format(shortcut, mac));
  return mac ? { title: fill(shownShortcut), 'aria-description': fill(spokenShortcut) } : { title: fill(shownShortcut) };
}
