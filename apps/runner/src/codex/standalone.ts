// Codex installed by its own installer: inside its home, which no session reads.
import { constants } from "node:fs";
import { chmod, cp, lstat, mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { inside, realOf } from "../boundary.ts";
import { Told } from "../failure.ts";
import { unlock } from "../skills.ts";

/** A release's folder and the program in it, as Codex's own installer lays them out (checked with codex 0.177). */
const RELEASE = /^(.*\/packages\/standalone\/releases\/[^/]+)\/(.+)$/;

type Copy = { key: string; dir: string; stamp: string; users: number };

const entries = async (dir: string) => [dir, ...(await readdir(dir, { recursive: true })).map((name) => join(dir, name))];

/** What changes as soon as anything in `dir` is written, replaced or made writable: a file's change time can't be set. */
const stampOf = async (dir: string) => {
  const stamps = (await entries(dir)).map(async (path) => {
    const { ino, ctimeMs } = await lstat(path);
    return `${path} ${ino} ${ctimeMs}`;
  });
  return (await Promise.all(stamps)).join("\n");
};

const remove = async (dir: string) => {
  await unlock(dir);
  await rm(dir, { recursive: true, force: true });
};

/**
 * The copy of Codex sessions run when its own installer put it inside its home. Codex's sandbox runs its own program for each
 * command, and on Linux it can't show one file of a folder it hides, so the home stays hidden whole and a copy outside it runs.
 * It is the release's whole folder, as Codex finds its helpers beside its program. One copy serves every session, read-only;
 * a session gets another once the original was updated, or the copy changed, and the old one goes with its last session.
 */
export class CodexCopies {
  private current: Copy | undefined;
  /** One start at a time, so that several share one copy. */
  private turn: Promise<unknown> = Promise.resolve();
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  /** Removes what a previous run left: no session runs yet. */
  clear(): Promise<void> {
    return remove(this.dir);
  }

  /** The program a session runs for `codexPath`: itself, unless it is a release inside a `hidden` path. `done` once the session ended. */
  async use(codexPath: string, hidden: string[]): Promise<{ path: string; copiesDir?: string; done: () => Promise<void> }> {
    const program = realOf(codexPath);
    const [, release, name] = RELEASE.exec(program) ?? [];
    if (!release || !name || !hidden.some((path) => inside(program, realOf(path)))) return { path: codexPath, done: async () => {} };
    const taken = this.turn.then(() => this.take(program, release));
    this.turn = taken.catch(() => undefined);
    const copy = await taken.catch((err: unknown) => {
      console.error("dispand-runner: can't copy Codex out of its home:", (err as Error).message);
      throw new Told("this runner couldn't copy Codex out of its own folder to run it: check the free disk space on this machine");
    });
    let used = true;
    const done = async () => {
      if (!used) return;
      used = false;
      copy.users--;
      if (copy.users === 0 && copy !== this.current) await remove(copy.dir);
    };
    return { path: join(copy.dir, name), copiesDir: this.dir, done };
  }

  private async take(program: string, release: string): Promise<Copy> {
    const { ino, size, mtimeMs } = await stat(program);
    const key = [program, ino, size, mtimeMs].join();
    const old = this.current;
    // Checked at each start: a command the owner approved outside the sandbox could have changed it.
    if (old?.key !== key || (await stampOf(old.dir).catch(() => "")) !== old.stamp) {
      this.current = undefined;
      if (old?.users === 0) await remove(old.dir);
      this.current = await this.copy(key, release);
    }
    this.current!.users++;
    return this.current!;
  }

  private async copy(key: string, release: string): Promise<Copy> {
    console.log(`dispand-runner: copying Codex ${basename(release)} out of its home for its sessions`);
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const dir = await mkdtemp(join(this.dir, `${basename(release)}-`));
    try {
      // Shares the blocks where the file system can. Never a hard link: that would be the hidden file itself.
      await cp(release, dir, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
      for (const path of await entries(dir)) {
        const entry = await lstat(path);
        if (!entry.isSymbolicLink()) await chmod(path, entry.mode & 0o555);
      }
      return { key, dir, stamp: await stampOf(dir), users: 0 };
    } catch (err) {
      await remove(dir).catch(() => undefined);
      throw err;
    }
  }
}
