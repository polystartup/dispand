import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ImapFlow } from "imapflow";

/** GreenMail, a throwaway IMAP and SMTP server: never a real mailbox. Pinned like the CI images. */
const IMAGE = "greenmail/standalone:2.1.8@sha256:d556b8c7df01ba04a0e0f67dacab2c5f75a61207a51774e0654c179b83a671e1";

export type TestMailServer = {
  /** The certificate authority that signed its certificate, for `mail.test` only. */
  ca: string;
  /** Its certificate and key, for a server of a test's own that the client must trust like GreenMail. */
  cert: string;
  key: string;
  /** Host ports: TLS IMAP and SMTP, and the plain ones (no STARTTLS offered there). */
  ports: { imaps: number; imap: number; smtps: number; smtp: number };
  /** Its one mailbox: user (the address) and password. */
  user: string;
  password: string;
  stop(): void;
};

const run = (command: string, args: string[], cwd?: string) =>
  execFileSync(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"] })
    .toString()
    .trim();

/** A CA, and a certificate it signs for `mail.test`, as the PKCS#12 keystore GreenMail reads. */
function certificates(dir: string) {
  writeFileSync(join(dir, "san.cnf"), "subjectAltName=DNS:mail.test\n");
  run("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "2", "-subj", "/CN=Dispand test CA"], dir);
  run("openssl", ["req", "-newkey", "rsa:2048", "-nodes", "-keyout", "server.key", "-out", "server.csr", "-subj", "/CN=mail.test"], dir);
  run(
    "openssl",
    ["x509", "-req", "-in", "server.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "server.pem", "-days", "2", "-extfile", "san.cnf"],
    dir,
  );
  run(
    "openssl",
    ["pkcs12", "-export", "-in", "server.pem", "-inkey", "server.key", "-out", "server.p12", "-passout", "pass:changeit", "-name", "greenmail"],
    dir,
  );
  chmodSync(dir, 0o755);
  chmodSync(join(dir, "server.p12"), 0o644);
  const read = (file: string) => readFileSync(join(dir, file), "utf8");
  return { ca: read("ca.pem"), cert: read("server.pem"), key: read("server.key") };
}

const answers = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("error", () => resolve(false));
  });

export async function startTestMailServer(): Promise<TestMailServer> {
  const dir = mkdtempSync(join(tmpdir(), "mail-test-"));
  const certs = certificates(dir);
  const user = "someone@mail.test";
  const password = "app.pass.0123";
  const options = [
    "-Dgreenmail.setup.test.all",
    "-Dgreenmail.hostname=0.0.0.0",
    "-Dgreenmail.users.login=email",
    `-Dgreenmail.users=someone:${password}@mail.test`,
    "-Dgreenmail.tls.keystore.file=/certs/server.p12",
    "-Dgreenmail.tls.keystore.password=changeit",
  ].join(" ");
  const ports = ["3993", "3143", "3465", "3025"].flatMap((p) => ["-p", `127.0.0.1::${p}`]);
  // Through CI's pull helper (Google's mirror first, then Docker Hub, with retries): Docker Hub refuses shared runners at times.
  const image = run(fileURLToPath(new URL("../../../../../.github/pull-image.sh", import.meta.url)), [IMAGE]);
  const id = run("docker", ["run", "-d", "--rm", ...ports, "-v", `${dir}:/certs:ro`, "-e", `GREENMAIL_OPTS=${options}`, image]);
  const stop = () => {
    run("docker", ["rm", "-f", id]);
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    const port = (inside: string) =>
      Number(
        run("docker", ["port", id, `${inside}/tcp`])
          .split("\n")[0]!
          .split(":")
          .at(-1),
      );
    const found = { imaps: port("3993"), imap: port("3143"), smtps: port("3465"), smtp: port("3025") };
    // Docker's proxy accepts before the server listens, and GreenMail greets before its users exist: wait for a sign-in.
    for (let i = 0; i < 120; i++) {
      if ((await answers(found.imap)) && (await greets(found.imap)) && (await signsIn(found.imap, user, password)))
        return { ...certs, ports: found, user, password, stop };
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error("GreenMail did not start");
  } catch (error) {
    stop();
    throw error;
  }
}

const greets = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect(port, "127.0.0.1");
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.once("data", (data) => done(data.toString().startsWith("* OK")));
    socket.on("error", () => done(false));
    socket.on("close", () => done(false));
    setTimeout(() => done(false), 2000);
  });

async function signsIn(port: number, user: string, pass: string) {
  const client = new ImapFlow({ host: "127.0.0.1", port, secure: false, auth: { user, pass }, logger: false });
  client.on("error", () => undefined);
  try {
    await client.connect();
    await client.logout();
    return true;
  } catch {
    client.close();
    return false;
  }
}
