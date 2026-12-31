import { isMacOS, shownShortcut, spokenShortcut } from '../../host/shortcuts';

/** A shortcut inside visible text. macOS shows its symbols and announces words; elsewhere it is `other`, or the shortcut's name. */
export function ShortcutText({ keys, other = keys }: { keys: string; other?: string }) {
  return isMacOS ? <span role="img" aria-label={spokenShortcut(keys)}>{shownShortcut(keys)}</span> : other;
}
