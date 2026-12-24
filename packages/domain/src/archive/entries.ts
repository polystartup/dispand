// What holds an archive's entries, apart from what they mean: the format writes to and reads from
// these two interfaces, and a container file is an implementation of both.

export type EntryWriter = {
  /** Adds an entry, resolved once every byte is taken. Called once per name, one call at a time. */
  add(name: string, bytes: Uint8Array | AsyncIterable<Uint8Array>): Promise<void>;
};

/** Reading a container that is itself broken throws; what its entries hold is the format's to judge. */
export type EntryReader = {
  /** Every entry with its size as the container gives it, one by one: the format stops at its ceiling. */
  entries(): AsyncIterable<{ name: string; size: number }>;
  /** An entry's bytes from its start, for a name `entries` gave. The format reads some entries more than once. */
  open(name: string): AsyncIterable<Uint8Array>;
};

export type MemoryArchive = EntryWriter & EntryReader & { bytes: Map<string, Uint8Array> };

/** An archive held in memory. */
export function memoryArchive(): MemoryArchive {
  const bytes = new Map<string, Uint8Array>();
  return {
    bytes,
    async add(name, source) {
      const chunks: Uint8Array[] = [];
      if (source instanceof Uint8Array) chunks.push(source);
      else for await (const chunk of source) chunks.push(chunk);
      bytes.set(name, Buffer.concat(chunks));
    },
    async *entries() {
      for (const [name, held] of bytes) yield { name, size: held.length };
    },
    async *open(name) {
      const held = bytes.get(name)!;
      for (let at = 0; at < held.length; at += 65_536) yield held.subarray(at, at + 65_536);
    },
  };
}
