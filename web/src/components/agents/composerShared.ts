import type { ComposerProps } from './Composer';

/** A message is at most this many characters, as the helper accepts. */
export const MESSAGE_CHARS = 4096;

/** What a workspace's chat gives its composer; the conversation adds sending, stopping and its status. */
export interface SharedComposer {
  props: Omit<ComposerProps, 'text' | 'onText' | 'onKeyDown' | 'onSubmit' | 'onStop' | 'running' | 'stopping' | 'canSend' | 'status' | 'tooLong'>;
  /** The draft belongs to the provider and the workspace, so it survives a new conversation. */
  text: string;
  setText: (text: string) => void;
}
