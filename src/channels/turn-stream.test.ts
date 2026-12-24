import type { StreamChunk } from 'chat';
import { describe, expect, it } from 'vitest';

import { TurnStream } from './turn-stream.js';

/** Records what a Linear-style stream posts: text flushed as a Thought at each task update, the rest as the Response. */
function fakeStream(fail?: Error) {
  const posted: string[] = [];
  const stream = async (_tid: string, chunks: AsyncIterable<string | StreamChunk>) => {
    let text = '';
    for await (const chunk of chunks) {
      if (typeof chunk === 'string') continue;
      if (chunk.type === 'markdown_text') text += chunk.text;
      if (chunk.type === 'task_update') {
        if (fail) throw fail;
        posted.push(`thought:${text.trim()}`, `action:${chunk.title}`);
        text = '';
      }
    }
    posted.push(`response:${text.trim()}`);
    return { id: 'r1', threadId: 't', raw: null };
  };
  return { posted, stream };
}

describe('TurnStream', () => {
  it('posts updates as they arrive and the final text as the one response', async () => {
    const { posted, stream } = fakeStream();
    const turn = new TurnStream(stream, 't');
    await turn.update('first');
    expect(posted).toEqual(['thought:first', 'action:Working']);
    await turn.update('second');
    const sent = await turn.end('done');
    expect(sent?.id).toBe('r1');
    expect(posted).toEqual(['thought:first', 'action:Working', 'thought:second', 'action:Working', 'response:done']);
  });

  it('finishes a turn with no reply by repeating its last update as the response', async () => {
    const { posted, stream } = fakeStream();
    const turn = new TurnStream(stream, 't');
    await turn.update('first');
    await turn.update('the news');
    const sent = await turn.finish();
    expect(sent?.id).toBe('r1');
    expect(posted).toEqual([
      'thought:first',
      'action:Working',
      'thought:the news',
      'action:Working',
      'response:the news',
    ]);
  });

  it('rejects an update when the stream fails', async () => {
    const { stream } = fakeStream(new Error('boom'));
    const turn = new TurnStream(stream, 't');
    await expect(turn.update('first')).rejects.toThrow('boom');
    await expect(turn.done).rejects.toThrow('boom');
  });
});
