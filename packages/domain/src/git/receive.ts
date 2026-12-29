// Git's push protocol (smart HTTP, `git-receive-pack`, v0) as far as the gateway speaks it: the host's ref advertisement with
// the gateway's own capabilities, a push's commands and pack, and the report git prints back. Nothing here talks to a host.

/** A pkt-line: its length in four hex digits, then the line. */
export const pkt = (line: string | Uint8Array) => {
  const bytes = typeof line === "string" ? Buffer.from(line) : Buffer.from(line);
  return Buffer.concat([Buffer.from((bytes.length + 4).toString(16).padStart(4, "0")), bytes]);
};
const FLUSH = Buffer.from("0000");

export const ZERO = "0".repeat(40);
const SHA = /^[0-9a-f]{40}$/;
/** What the gateway offers a push: one report, its progress on side band 2, no deletes, no atomic or options. */
// `no-thin`: git sends whole objects, never a delta on one only a branch it wasn't told of holds (`stagePush`).
const CAPABILITIES = "report-status side-band-64k ofs-delta no-thin quiet object-format=sha1 agent=git/dispand";

/** The pkt-lines of `data` from `at`, up to a flush: each line's payload, and where what follows starts. Null if malformed. */
export function pktLines(data: Uint8Array, at = 0, maxLines = Infinity): { lines: Buffer[]; end: number } | null {
  const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const lines: Buffer[] = [];
  let i = at;
  while (i + 4 <= buf.length) {
    const head = buf.subarray(i, i + 4).toString("latin1");
    if (!/^[0-9a-f]{4}$/.test(head)) return null;
    const n = parseInt(head, 16);
    if (n === 0) return { lines, end: i + 4 };
    if (n < 4 || i + n > buf.length || lines.length >= maxLines) return null;
    lines.push(buf.subarray(i + 4, i + n));
    i += n;
  }
  return null;
}

export type Advertised = { refs: Map<string, string>; head: string | null };

/** The refs of a v0 advertisement (`info/refs`), after its `# service=` header, and the branch `HEAD` names (`symref=`). */
export function readAdvertisement(data: Uint8Array): Advertised | null {
  const header = pktLines(data);
  if (!header) return null;
  const body = pktLines(data, header.end);
  if (!body) return null;
  const refs = new Map<string, string>();
  let head: string | null = null;
  for (const [i, raw] of body.lines.entries()) {
    const [line, caps] = raw.toString("utf8").replace(/\n$/, "").split("\0");
    const [sha, ref] = line!.split(" ");
    if (i === 0 && caps) head = /(?:^| )symref=HEAD:(refs\/heads\/\S+)/.exec(caps)?.[1] ?? null;
    if (sha && ref && SHA.test(sha) && ref !== "capabilities^{}") refs.set(ref, sha);
  }
  return { refs, head };
}

/** A receive-pack advertisement of `refs` (the host's branches, as they are) with the gateway's capabilities, for `info/refs`. */
export function receiveAdvertisement(refs: Map<string, string>): Buffer {
  const branches = [...refs].filter(([ref]) => ref.startsWith("refs/heads/"));
  const lines = branches.length
    ? branches.map(([ref, sha], i) => pkt(i === 0 ? `${sha} ${ref}\0${CAPABILITIES}\n` : `${sha} ${ref}\n`))
    : [pkt(`${ZERO} capabilities^{}\0${CAPABILITIES}\n`)];
  return Buffer.concat([pkt("# service=git-receive-pack\n"), FLUSH, ...lines, FLUSH]);
}

/** Lines before a push's pack: its commands, and a shallow clone's boundary. */
const MAX_COMMANDS = 64;

export type PushCommand = { oldSha: string | null; newSha: string | null; ref: string };

/** A push's commands and where its pack starts (`pack` empty when it sends none); a string says why it can't be read. */
export function readPush(body: Uint8Array): { commands: PushCommand[]; pack: Uint8Array } | string {
  // A few commands at most come before the pack: past that, it isn't a push the gateway takes.
  const read = pktLines(body, 0, MAX_COMMANDS);
  if (!read) return "The push couldn't be read.";
  const commands: PushCommand[] = [];
  for (const raw of read.lines) {
    const line = raw.toString("utf8").split("\0")[0]!.replace(/\n$/, "");
    // A shallow clone names its boundary first: nothing the gateway needs.
    if (line.startsWith("shallow ")) continue;
    const [oldSha, newSha, ref] = line.split(" ");
    if (!oldSha || !newSha || !ref || !SHA.test(oldSha) || !SHA.test(newSha)) return "The push couldn't be read.";
    commands.push({ oldSha: oldSha === ZERO ? null : oldSha, newSha: newSha === ZERO ? null : newSha, ref });
  }
  return { commands, pack: body.subarray(read.end) };
}

/**
 * The answer to a push: on side band 1, `unpack ok` and one `ng` line for each ref (git prints the reason after the ref);
 * on side band 2, `say`'s lines, which git prints as `remote:` lines.
 */
export function pushReport(results: { ref: string; reason: string }[], say: string[]): Buffer {
  const report = Buffer.concat([pkt("unpack ok\n"), ...results.map((r) => pkt(`ng ${r.ref} ${r.reason}\n`)), FLUSH]);
  const band = (n: number, data: Buffer) => pkt(Buffer.concat([Buffer.from([n]), data]));
  const chunks: Buffer[] = say.map((line) => band(2, Buffer.from(`${line}\n`)));
  // A band's line holds at most 65,515 bytes of data.
  for (let i = 0; i < report.length; i += 65_000) chunks.push(band(1, report.subarray(i, i + 65_000)));
  return Buffer.concat([...chunks, FLUSH]);
}
