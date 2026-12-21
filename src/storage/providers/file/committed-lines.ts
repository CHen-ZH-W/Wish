import { open } from "node:fs/promises";

export type FileOffset = { dev: number; ino: number; position: number };

/** Read a stable byte range of an append-only JSONL file. Leave a partial
 * final line for the next pass, including any split UTF-8 character. */
export async function readCommittedLines(path: string, previous?: FileOffset) {
  const handle = await open(path, "r");
  try {
    const { dev, ino, size } = await handle.stat();
    const start = previous && previous.dev === dev && previous.ino === ino && previous.position <= size
      ? previous.position : 0;
    const buffer = Buffer.allocUnsafe(size - start);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, start + length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const end = buffer.subarray(0, length).lastIndexOf(0x0a) + 1;
    return { text: buffer.toString("utf8", 0, end), start, offset: { dev, ino, position: start + end } };
  } finally { await handle.close(); }
}
