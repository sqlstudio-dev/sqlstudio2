import type { ReactNode } from 'react';
import type { ComposerProps } from './Composer';

/** A message is at most this many characters, as the helper accepts. */
export const MESSAGE_CHARS = 4096;

/** What a provider tab gives its conversation's composer; the conversation adds sending, stopping and its status. */
export interface SharedComposer {
  props: Omit<ComposerProps, 'text' | 'onText' | 'onKeyDown' | 'onSubmit' | 'onStop' | 'running' | 'stopping' | 'canSend' | 'status' | 'tooLong'>;
  /** The draft belongs to the tab, so it survives a new conversation. */
  text: string;
  setText: (text: string) => void;
  /** Notes shown above the composer: another document, an error of the tab. */
  notes: ReactNode;
}
