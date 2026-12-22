# dispand

Sets up [Dispand](https://github.com/polystartup/dispand) from your terminal.

```sh
npx dispand try
```

opens a disposable demo in your browser, signed in: a made-up business, scripted agents, an Approval
waiting in the Inbox. It listens on `127.0.0.1` only, makes no network call, ignores your own
Dispand settings and provider keys, and deletes its data when you press Ctrl-C. `--no-open` prints the
sign-in link instead of opening the browser. See [Try Dispand on your computer](../../docs/user/get-started/try-it.md).

```sh
npx dispand runner
```

adds a runner on this Mac: a VM that runs Dispand's agents in its sandbox. It:

1. picks the VM tool: [Tart](https://tart.run) on Apple silicon (recommended) or
   [Multipass](https://canonical.com/multipass), and installs it with Homebrew if it is missing;
2. makes an Ubuntu VM and runs the runner's [`cloud-init.sh`](../../deploy/runner/cloud-init.sh) in
   it (Docker, gVisor and the runner container);
3. pairs the runner: it opens Dispand's approval page in your browser, where a manager of the
   workspace checks the code and the machine and approves it;
4. asks for the provider key its workers use (Anthropic or OpenAI, typed hidden: Ctrl-U clears what you typed), hands it to the
   runner inside the VM, never through Dispand, and restarts the runner.

Options: `--server <your Dispand's address>` (`https://`; else it asks), `--name <VM name>` (default
`dispand-runner`; another name for a second runner: an existing VM of that name stops it). If a step
after the approval stops, the runner stays paired and it prints the commands that finish it. It needs Node.js 26 or later.

On Linux, Windows or a cloud, follow [`deploy/runner/README.md`](../../deploy/runner/README.md) for now.

```sh
npx dispand self-host
```

installs a Dispand server on this machine (macOS, Linux, or Windows with Docker Desktop) with Docker
Compose. It checks Docker (running, Compose 2.24.4 or later), the port and the disk before it changes
anything; writes [`deploy/compose.yaml`](../../deploy/compose.yaml) as this release has it, an override
that publishes the app on `127.0.0.1` only, and a `.env` of secrets made on the machine (readable only by
you, never printed); starts the project, waits for its health check, and opens
`http://localhost:<port>/setup`, the owner's sign-up. The setup code it asks for is `DISPAND_SETUP_CODE`
in that `.env`. An install already in the folder is started or opened, never rewritten, and a run cut
short resumes with its secrets.

Options: `--dir <folder>` (default `~/.dispand/server`), `--port <port>` (default `3000`), `--project
<Compose project name>` (default `dispand`). Without a terminal it asks nothing. The guide:
[One command, on this machine](../../docs/user/self-hosting/install.md#one-command-on-this-machine).
