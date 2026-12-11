import { useEffect, useImperativeHandle, useState, type ComponentProps, type Ref } from 'react';
import type { RoomId } from '@khala/contracts/messaging/ids';
import { ChatComposer, insertMention } from '../../ui/conversation';
import type { TypingPort } from '../../ui/conversation/ports';

export type TimelineComposerHandle = Readonly<{
  /** Inserts `@{label} ` into the draft (§9 `khInsert`). */
  insertMention(label: string): void;
  /** Collapses the mention chips grid. */
  closeChips(): void;
}>;

type Props = Omit<ComponentProps<typeof ChatComposer>, 'value' | 'onChange' | 'onSend' | 'chipsOpen' | 'onChipsOpenChange'> & Readonly<{
  composerRef: Ref<TimelineComposerHandle> | undefined;
  roomId: RoomId;
  typing: TypingPort | undefined;
  onSend(draft: string, clearDraft: () => void): void;
}>;

/** Keep keystrokes local to the editor so they never reproject the transcript. */
export function TimelineComposer({ composerRef, roomId, typing, onSend, ...props }: Props) {
  const [draft, setDraft] = useState('');
  const [chipsOpen, setChipsOpen] = useState(false);

  // Each edit lets the transport refresh the typing indicator during a long draft.
  useEffect(() => { typing?.set(roomId, draft.trim().length > 0); }, [typing, roomId, draft]);
  useEffect(() => () => typing?.set(roomId, false), [typing, roomId]);
  useImperativeHandle(composerRef, () => ({
    insertMention: label => setDraft(current => insertMention(current, label)),
    closeChips: () => setChipsOpen(false),
  }), []);

  return <ChatComposer {...props} value={draft} onChange={setDraft} onSend={() => onSend(draft, () => setDraft(''))}
    chipsOpen={chipsOpen} onChipsOpenChange={setChipsOpen} />;
}
