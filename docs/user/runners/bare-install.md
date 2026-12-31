---
title: Bare install (advanced)
description: Install the runner directly on a Linux machine with install.sh as a systemd user service, so Claude Code and Codex run as that machine's user.
sidebar:
  order: 17
---

The bare install runs the runner directly on a Linux machine, as a systemd user service. Claude Code and Codex then run as the user who installed it, with that user's own settings and sign-ins. **Add runner** does not set up this install: the container runner is the recommended setup. Use the bare install when you need the machine's own CLI sign-ins and you accept the trade-offs below.

:::caution[No sandbox]
A bare install has no worker containers. Agents run as that user and can read that user's files, including every conversation's run folder and transcripts, and the user's CLI settings, hooks and sign-ins. Pick the user on purpose and keep the machine for this. An organization that must keep conversations apart from colleagues should use the container runner. See [Sandbox and what a runner may do](sandbox.md).
:::

## Requirements

- Linux with a systemd user manager. No `sudo` is needed.
- Node.js 26 or later on the `PATH`. Otherwise the installer stops with `install.sh: Node.js 26 or later is needed`.
- Claude Code (`claude`) on the `PATH` for Claude Code harnesses. The installer warns if it is missing or too old. Codex (`codex`) is optional and only needed for Codex harnesses. Both must meet the [minimum CLI versions](update.md#minimum-cli-versions).
- A way to reach your Dispand over HTTPS. Plain `http://` is accepted only for `localhost`, `127.0.0.0/8` and `::1`.
- A manager of the workspace the runner joins, signed in to Dispand, to approve the machine. The installer shows a link and a short code that expire after 10 minutes. You don't need the **Add runner** sheet: its setup targets and commands are for container runners (see [Add a runner](add.md)).

## Install

As the user who will run the agents:

```sh
curl -fsSL https://dispand.example.com/runner/install.sh | sh -s -- --server https://dispand.example.com
```

Use your Dispand's address in both places.

:::self-hosted
On the machine that runs Dispand, you can use `http://127.0.0.1:3000` in both places, with your port if it isn't 3000.
:::

:::hosted
On app.dispand.com, use `https://app.dispand.com` in both places.
:::

Options:

| Option | Meaning |
| --- | --- |
| `--server <url>` | Your Dispand's address, `https://`. Required unless you use `--update`. |
| `--root <dir>` | Where sessions may run. Default `~/dispand`. |
| `--native-plugins` | Sets `pluginTargets` to `"managed"`. It installs nothing new. See [Native plugins](#native-plugins). |
| `--update` | Updates an installed runner. See [Update a runner](update.md). |

The installer does everything that can fail on the machine before it asks you to approve it. It then shows a link and a short code: open the link signed in as a manager, check that the page shows the same code and this machine, name the runner and approve it. The installer then shows who approved it and for which workspace, and asks `Save this pairing? [y/N]` on your terminal: answer `y`.

The installer:

1. Downloads the runner into `~/.local/share/dispand-runner`.
2. Writes the systemd user unit `dispand-runner.service`, with your shell's `PATH` so the service finds `claude` and `codex`. If `CLAUDE_CONFIG_DIR` or `CODEX_HOME` are set in your shell, it writes them into the unit as absolute paths.
3. Pairs the runner, writing `~/.config/dispand-runner/config.json`.
4. Enables and starts the service. It prints `Dispand runner installed and started (systemctl --user status dispand-runner).`

These are the default paths. If `XDG_DATA_HOME` or `XDG_CONFIG_HOME` is set in the shell that runs the installer, the runner is under `$XDG_DATA_HOME/dispand-runner` and its configuration under `$XDG_CONFIG_HOME/dispand-runner`: use those paths in the commands on this page. `systemctl --user cat dispand-runner` shows the paths the service uses.

To keep the runner running while you are logged out:

```sh
loginctl enable-linger
```

Open the account menu, then **Harnesses**, then the **Runners** tab: the runner shows **Online**. Create a CLI harness on it: see [Harnesses](../agents/harnesses.md).

## Run again after a failure

If an install stops partway, run it again. If this server's token is already saved, the installer prints `Already paired with <server>: keeping the saved token.` and skips pairing. To pair again, after you deleted the runner in Dispand, delete `~/.config/dispand-runner/config.json` first and approve the new link.

## CLIs

The runner looks for `claude` and `codex` on its `PATH` when it starts and when you choose **Refresh CLIs** on the runner. After you install a CLI or change its login, refresh. If you added a directory to your shell's `PATH` after installing, run the update command from that shell so the service gets the new path.

Credentials are the machine's own: see [Model keys and machine logins](credentials.md). Bare installs do not hold model keys and cannot enroll personal subscriptions.

## Logs and control

```sh
systemctl --user status dispand-runner
journalctl --user -u dispand-runner
systemctl --user restart dispand-runner
```

## Native plugins

A bare install loads no plugin natively. Whole plugins, with their hooks, commands and servers, are granted to agents on the agent's page under **Native plugins**, and only container runners load them, inside their sandbox. See [Plugins](../tools/plugins.md) and [Native plugins and remembered CLI permissions](../agents/agents.md#native-plugins-and-remembered-cli-permissions).

Dispand no longer installs a plugin in the CLI account of a bare install, and it removes nothing there. A copy that an older version installed stays, and the CLI loads it with its hooks, commands and servers, until you remove it on the machine: in the CLI's own plugins, as the user who runs the runner.

`--native-plugins` and the `native-plugins` command still set `pluginTargets` in `config.json`, but nothing new is installed through it. To turn it off, remove `pluginTargets` from `config.json`, or set it to `{}`, and restart the service.

## Uninstall

```sh
systemctl --user disable --now dispand-runner
rm ~/.config/systemd/user/dispand-runner.service
rm -r ~/.local/share/dispand-runner ~/.config/dispand-runner
```

Then delete the runner in Dispand. See [Manage runners](manage.md). The unit may be in your user manager's own configuration folder if it sets `XDG_CONFIG_HOME`.
