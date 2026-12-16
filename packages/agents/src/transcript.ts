/** A plain-JSON summary row of a conversation (`user`, `assistant`, or `tool call`). */
export interface TranscriptEntry {
  readonly role: 'user' | 'assistant' | 'tool call';
  readonly text: string;
}
