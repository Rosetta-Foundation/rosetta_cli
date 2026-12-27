import type { ArchiveHit } from '../types';

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Search exported mapping nodes, including alternative branches. Expose only
 * visible authored text. Keep enough location information to verify a note.
 */
export function* matches(
  data: unknown,
  file: string,
  phrase: string,
): Generator<ArchiveHit> {
  if (!Array.isArray(data)) throw new Error('Expected a conversation array.');
  for (const [index, conversation] of data.entries()) {
    if (!record(conversation) || !record(conversation.mapping))
      throw new Error('Missing conversation mapping.');
    let position = 0;
    for (const node of Object.values(conversation.mapping)) {
      position++;
      if (!record(node) || !record(node.message)) continue;
      const { author, content, create_time, metadata, recipient, channel } =
        node.message;
      if (
        !record(author) ||
        (author.role !== 'user' && author.role !== 'assistant') ||
        (recipient != null && recipient !== 'all') ||
        (channel != null && channel !== 'final') ||
        (record(metadata) &&
          metadata.is_visually_hidden_from_conversation === true) ||
        !record(content) ||
        (content.content_type !== 'text' &&
          content.content_type !== 'multimodal_text') ||
        !Array.isArray(content.parts)
      )
        continue;
      const text = content.parts
        .filter((p) => typeof p === 'string')
        .join(' ')
        .replace(/\s+/g, ' ');
      const at = text.toLowerCase().indexOf(phrase.toLowerCase());
      if (at < 0) continue;
      const time =
        typeof create_time === 'number'
          ? new Date(create_time * 1000)
          : undefined;
      const date =
        time && Number.isFinite(time.getTime())
          ? time.toISOString()
          : 'undated';
      const source = `${file} / conversation ${index + 1} / node ${position} / ${author.role} / ${date}`;
      yield {
        source,
        excerpt: text
          .slice(Math.max(0, at - 100), at + phrase.length + 160)
          .replace(/[\u202a-\u202e\u2066-\u2069]/g, ''),
      };
    }
  }
}
