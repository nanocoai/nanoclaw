/**
 * One agent turn delivered through a Chat SDK adapter's `stream()`.
 *
 * Mid-turn updates are pushed as they arrive and the final reply ends the
 * stream, so a platform with native turn rendering shows the updates as
 * progress and only the final text as the reply (Linear agent sessions:
 * Thought activities, then one Response that completes the session). A turn
 * that ends without a final reply repeats its last update as the reply, so
 * what the agent said last is never only progress.
 */
import type { Adapter, RawMessage, StreamChunk } from 'chat';

interface Queued {
  chunks: StreamChunk[];
  posted: () => void;
}

export class TurnStream {
  readonly done: Promise<RawMessage<unknown> | null>;
  /** Rejects if the stream fails; never settles otherwise. */
  private failed: Promise<never>;
  private queue: Queued[] = [];
  private wake?: () => void;
  private ended = false;
  private lastUpdate = '';

  constructor(stream: NonNullable<Adapter['stream']>, threadId: string) {
    this.done = stream(threadId, this.chunks());
    this.failed = this.done.then(() => new Promise<never>(() => {}));
    this.failed.catch(() => {}); // observed by update() and the bridge via done
  }

  private async *chunks(): AsyncGenerator<StreamChunk> {
    for (;;) {
      const item = this.queue.shift();
      if (item) {
        for (const chunk of item.chunks) yield chunk;
        // The adapter asks for the next chunk only after handling the last one.
        item.posted();
        continue;
      }
      if (this.ended) return;
      await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }

  private enqueue(chunks: StreamChunk[]): Promise<void> {
    const posted = new Promise<void>((resolve) => this.queue.push({ chunks, posted: resolve }));
    this.wake?.();
    this.wake = undefined;
    return posted;
  }

  /**
   * Post a mid-turn update. The adapter flushes streamed text on a task
   * update, so one marks the update posted; it is in progress, so it shows
   * only until the next activity. Resolves once posted, rejects if the
   * stream failed.
   */
  async update(text: string): Promise<void> {
    this.lastUpdate = text;
    await Promise.race([
      this.enqueue([
        { type: 'markdown_text', text: `${text}\n\n` },
        { type: 'task_update', id: 'turn', title: 'Working', status: 'in_progress' },
      ]),
      this.failed,
    ]);
  }

  /** End a turn that has no final reply: its last update becomes the reply. */
  finish(): Promise<RawMessage<unknown> | null> {
    return this.end(this.lastUpdate);
  }

  /** Post the final reply and end the turn. */
  end(text: string): Promise<RawMessage<unknown> | null> {
    void this.enqueue([{ type: 'markdown_text', text }]);
    this.ended = true;
    this.wake?.();
    this.wake = undefined;
    return this.done;
  }
}
