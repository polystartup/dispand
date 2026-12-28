# The cryptography Dispand uses

What Dispand's own code encrypts, hashes and signs, and what it leaves to others: the reverse
proxy's TLS, Node's defaults and the Web Push standard. A change that adds or changes one of them
updates this page.

## Secrets, tokens and passwords

- **The secrets the app stores** (API keys, tool headers, a tool address whose query holds a
  parameter named as a secret or a plugin's secret settings, OAuth sign-ins, push keys, Job tokens)
  are sealed with AES-256-GCM under `DISPAND_SECRET_KEY`, a 256-bit key, and the key is rotated by
  sealing each of them again under a new one. How both work:
  [secrets-and-telemetry.md](secrets-and-telemetry.md) and `docs/user/self-hosting/configuration.md`. Any other secret
  typed into a tool address (in its path, or in a query parameter whose name `splitSecretUrl`
  doesn't recognize as a secret's) is stored as typed and shown to members: it belongs in a header
  ([workspaces.md](workspaces.md)).
- **The tokens the server makes are 256 random bits, which it finds by their SHA-256 digest and
  never stores in the clear**: a runner's token, a workspace invitation, a subscription enrollment
  challenge, an OAuth tool's `state` and a Job's token (the last two are also kept sealed, as the
  server needs them again), and a runner's pairing secret. A runner pairing code, which a person
  reads, is short on purpose: 8 characters (about 40 bits), stored as its SHA-256 digest too, valid
  10 minutes; it only finds the request, and the secret alone collects the token.
  A runner keeps its own token, its model keys and its subscription sign-ins unencrypted, in files
  only its user can read.
- **Passwords are hashed with scrypt** and a random salt, by Better Auth at its default cost.
- **Browser sessions are Better Auth's**: a random token, stored in the database as issued, travels
  in a cookie signed with HMAC-SHA256 under `BETTER_AUTH_SECRET` (`DISPAND_AUTH_SECRET` in
  `deploy/`), so a token alone makes no cookie without that secret.
- **Two-factor secrets and backup codes are encrypted by Better Auth** with XChaCha20-Poly1305 under a key derived
  from the same `BETTER_AUTH_SECRET`, so changing it makes them unreadable. The codes are RFC 6238's: HMAC-SHA1,
  six digits, 30 seconds.
- **An identity provider's access and refresh tokens are encrypted by Better Auth** the same way, under the same secret.
  Nothing reads them, no workspace's archive holds them, and its ID token isn't stored ([browser.md](browser.md)).
- **An invited person's way back from a provider is an encrypted cookie** (a JWE, `dir` with A256CBC-HS512, by Better Auth) under a key derived
  with HKDF-SHA256 from the same secret for this use alone. It holds the invitation's token, so the database keeps only its digest.

## Workspace archives

- **A workspace archive is an [age](https://age-encryption.org/v1) file**, made and read by the `age-encryption`
  library: ChaCha20-Poly1305 on every 64 KiB, under a random key that is wrapped for one recipient. That is
  a passphrase (scrypt at N=2^18, r=8, p=1, 256 MiB per guess; the reader refuses more) or an X25519 public key whose
  pair is made for one direct move. What waits on disk while an archive is written or read is encrypted the same way, to
  an X25519 key that only the process's memory holds. What the reader refuses:
  [workspace-archive.md](../architecture/workspace-archive.md#the-encrypted-container). Tests, in
  `packages/domain/src/archive/envelope.test.ts`: "what waits on disk, while writing and while reading, is encrypted",
  "a passphrase work factor over the cap is refused before any work" and "a tar made to harm, encrypted as it should be,
  is refused at the entry it lies about".
- **What it holds is as good as the install's own secrets.** With the workspace's secrets in clear, it has the hashes of its
  people's passwords, those of the tokens of runners and connected apps, and the key that signs notifications and each person's
  two-factor secret and backup codes, opened, so that people and machines sign in on another install as before. Not those of
  someone else who also belongs to another organization of the install: they sign up again there. A shared install's copy
  carries only its owner's own sign-ins: where several organizations share the install, nobody else's are read. Elsewhere, the database answers who
  (`dispand_members_elsewhere()`, migration `workspace_export`); an install that row-secures memberships provides its own, and
  until it does, that function refuses and no file is made. Never such a
  password or token itself: whoever opens one can guess at passwords offline, but finds no token to present to Dispand, and a
  second factor found there helps only someone who also has its person's password. Tests, in `packages/domain/src/archive/`: "no problem, repair
  or word the writer throws holds a value of a kind of secrets, and none is outside their folder" (`install.test.ts`) and "how
  people sign in, a runner's token, a subscription, a connected app and notifications, as the product made each"
  (`product.test.ts`).
- **The key that signs notifications is every person's of the install**, so one shared by several organizations gives it to no archive and
  takes none from one (`Tenancy.severalOrganizations`). Tests: "an install takes an archive's notification keys only when it holds one organization, as it
  does by default" (`packages/domain/src/push/keys.test.ts`).
- **An export and an import make their key on Node's thread pool** (`passphraseRecipient` and `passphraseIdentity`,
  `archive/envelope.ts`): the library's own scrypt is JavaScript, and would hold the server for 1.2 to 1.5 seconds. They are age's
  scrypt recipient, through the library's own interfaces for another, and a test opens each side with the library. The file's
  work factor is capped at an export's (`archive.workFactor`), and one import runs at a time per workspace.
- **An identity or recipient string must be validated before it reaches the library**, because the library's error for a
  malformed one contains the string.

## Web Push

**Web Push and the archives' X25519 keys are the only public-key cryptography in the app and the runner, outside TLS.** The
install has one ECDSA P-256 key pair, made the first time it is needed, its private key sealed like
the other secrets; it signs push requests (VAPID, ES256). Each payload is encrypted to the
browser's subscription keys (RFC 8291: ECDH on P-256, then AES-128-GCM). The Web Push standard
fixes both and defines no post-quantum variant yet. A push carries no question text: only a
sentence saying what kind of item waits (and for which agent or workflow, when there is one), a
count, the newest item's id and how many items wait, for the app's badge ([services.md](services.md)).

## Transport

- **The app terminates no TLS.** It serves plain HTTP on port 3000 behind the operator's reverse
  proxy ([browser.md](browser.md)), so the proxy's TLS library, with each browser's and runner's,
  decides the key exchange. A connection is protected by the hybrid post-quantum exchange
  X25519MLKEM768 only if that group is actually negotiated: both ends supporting it isn't enough,
  as the server selects the group among those the client offers, and may select classical X25519
  ([OpenSSL's group selection](https://docs.openssl.org/3.5/man3/SSL_CTX_set1_curves/)).
  `docs/user/self-hosting/reverse-proxy.md` says how to set up the proxy and check what it negotiates. Traffic recorded
  now, to be decrypted once a quantum computer can, stays safe only on connections that negotiated
  it.
- **The connections the app's and the runner's Node code open use Node's TLS defaults**: that code
  sets no TLS option. Node 26 as the images ship it (with OpenSSL 3.5) offers X25519MLKEM768 first,
  so a connection to a model provider, tool server, push service or Dispand server negotiates it
  when that server selects it; a server can still select classical X25519. A Node build linked to
  an older system OpenSSL offers classical exchanges only. The programs they start use their own
  TLS stacks: git, which the app runs to fetch plugin marketplaces and plugins, and the CLIs a
  runner starts (Claude Code, Codex). The shell installers ask curl for https and TLS 1.2 or later.
  PostgreSQL is reached over TLS only when the driver's settings ask for it (`sslmode` in
  `DATABASE_URL`, or `PGSSLMODE`): the reference Compose project keeps the database on its internal
  network, without TLS.

## Post-quantum readiness

- **Keys and random tokens:** the secret box's AES-256 key and the 256-bit random tokens above need
  no post-quantum change. Grover's algorithm at most takes the square root of the work of searching
  for them (about 2^256 tries become about 2^128), which leaves them ample margin. A SHA-256
  digest protects what it hashes only as far as that value is hard to guess: for these tokens,
  their 256 random bits.
- **Passwords:** a stored password hash resists guessing only as far as the password does, and
  each guess costs what scrypt's parameters make it cost; the hash's size adds nothing. Better Auth
  (1.7) hashes with scrypt at N=16384, r=16 and p=1 (about 32 MiB of memory per guess), a 64-byte
  key and a random 16-byte salt per password. For password guidance, see
  [NIST SP 800-63B](https://pages.nist.gov/800-63-4/sp800-63b.html).
- **The runner pairing code:** 8 characters from a 31-symbol alphabet, about 40 bits. It isn't a
  secret and its strength doesn't matter: it is shown in a link and a page, and only finds a request
  for a manager to approve. Guessing a pending one gets an attacker nothing but the approval page of a
  machine that isn't theirs, which only a manager sees; the token goes to the 256-bit secret alone.
- A TLS connection is hybrid post-quantum only where X25519MLKEM768 is actually negotiated, not
  wherever both ends support it (above). Post-quantum server authentication needs post-quantum
  certificates, which depend on certificate authorities and browsers: the reverse proxy takes them
  up when they exist, and Dispand's code doesn't change.
- Web Push stays on P-256 until its standard defines a post-quantum variant, which we'll adopt.
  Until then, a recorded push gives away at most the sentence, counts and id it carries.
- **An archive sent by direct move is encrypted to X25519 alone**, which isn't post-quantum: one recorded now could be opened
  once a quantum computer can break the key. One under a passphrase uses no public key, and resists guessing as far as
  the passphrase does.
