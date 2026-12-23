---
title: HTTPS and reverse proxy
description: What the reverse proxy in front of Dispand must do for HTTPS, X-Real-IP, WebSockets, buffering, timeouts and request sizes, with a Caddy example.
editions: [self-hosted]
sidebar:
  order: 3
---

The app listens on port 3000 over plain HTTP and does no TLS. A reverse proxy in front of it
terminates HTTPS for `DISPAND_HOST` and forwards requests to port 3000. This page lists what any
reverse proxy must do, gives a Caddy example, and says how to close port 3000 to everything but the
proxy.

`npx dispand self-host --domain <name>` sets up such a proxy for you: Caddy, in the Compose project
(see [With a domain name](install.md#with-a-domain-name)). This page is for a proxy of your own.

## What the proxy must do

| Requirement | Why |
| --- | --- |
| Terminate TLS for `DISPAND_HOST` and forward to port 3000. | The app serves HTTP only. |
| Set `X-Real-IP` to the client address it saw, overwriting any value the client sent. | The sign-in rate limit and the setup-code limit read this header and nothing else. |
| Support WebSockets on `/runner/ws`, and pass the `Authorization` and `Dispand-Protocol` headers on. | Runners connect there. |
| Turn response buffering off, and allow a read timeout above 30 seconds. | Run and question streams are server-sent events with a heartbeat every 25 seconds. A runner pings its WebSocket as often. |
| Keep an idle connection to the app for 2 minutes at most. | The app closes an idle connection after 150 seconds. A request sent on a connection at that moment fails with a 502. Caddy, nginx and Traefik are under that by default. |
| Serve HTTP/2 to browsers. | Several tabs with live streams would otherwise use up the browser's connections to the host. |
| Allow request bodies of at least 11 MiB, and about 268 MiB on `/mcp/job/files`. | See [Request sizes](#request-sizes). |
| Leave the `x-csrf-token` header of `/api/rpc` requests alone. | The app's client sends it, and the API refuses requests without it. |

Also set `Strict-Transport-Security`: the app doesn't send it.

### TLS settings

Use TLS 1.3, and offer and prefer the hybrid post-quantum key exchange X25519MLKEM768. TLS
libraries do this by default from OpenSSL 3.5 and Go 1.24 on, so a proxy built on one of them offers
it when left at its default groups (nginx or HAProxy built against OpenSSL 3.5 or later, for
example). Keep TLS 1.2 only as a fallback for older clients (it has no post-quantum exchange), and
allow nothing older.

A connection is protected by the hybrid exchange only when the client offers it too. To see which
group a connection negotiated, run this with OpenSSL 3.5 or later:

```sh
openssl s_client -connect dispand.example.com:443
```

### Request sizes

The app caps request bodies and answers `413` above the cap. A body sent without a length
(chunked) gets a `411`. Browsers and runners always send the length.

| Where | Cap |
| --- | --- |
| Most requests | 1 MiB |
| File uploads and skill create or update | 11 MiB (a 10 MiB file plus overhead) |
| `/mcp/job/files`, the files a runner's tool returns | about 268 MiB (20 files of 10 MiB, in base64, plus 1 MiB) |

A proxy with a smaller limit refuses these requests before they reach the app. Some proxies
allow only 1 MiB by default: check yours and raise it. See [Troubleshooting](troubleshooting.md#a-413-from-the-proxy).

## Example: Caddy

Caddy gets a certificate, serves HTTP/2 and handles WebSockets without extra settings. This
`Caddyfile` adds `X-Real-IP`, turns response buffering off and sets `Strict-Transport-Security`,
for a Caddy installed on the same host:

```caddyfile
dispand.example.com {
  header Strict-Transport-Security "max-age=31536000"
  reverse_proxy 127.0.0.1:3000 {
    header_up X-Real-IP {remote_host}
    flush_interval -1
  }
}
```

For a Caddy in a container, use `reverse_proxy app:3000`: see
[A proxy in a container](#a-proxy-in-a-container). `deploy/compose.https.yaml` is that setup, ready to
use: copy it next to `compose.yaml` as `compose.override.yaml`, set `DISPAND_HOST`, and run
`docker compose up -d --force-recreate`. It is what `npx dispand self-host --domain` writes. It turns
IPv6 on for the project's network, so that IPv6 visitors reach Caddy with their own address rather
than all sharing one sign-in limit; this needs Docker Engine 28.3.3 or later, as older Engines may
let other hosts reach the app's IPv6 address directly.

:::caution[Behind a CDN or another proxy]
When Caddy sits behind a CDN or another proxy, `{remote_host}` is that proxy's address, so every
client shares one sign-in limit and one setup-code limit. List that proxy's addresses in Caddy's
[`trusted_proxies`](https://caddyserver.com/docs/caddyfile/options#trusted-proxies) option and set
`X-Real-IP` from `{client_ip}` instead. If that proxy adds to `X-Forwarded-For` rather than replacing it, also set [`trusted_proxies_strict`](https://caddyserver.com/docs/caddyfile/options#trusted-proxies-strict), so that Caddy reads the header from the right and a client can't choose its own address. Also check the CDN's own upload limit against
[Request sizes](#request-sizes): `/mcp/job/files` takes up to about 268 MiB.
:::

## Close port 3000 to everyone but the proxy

`compose.yaml` publishes port 3000 on every interface of the host. Nothing but the proxy may
reach it: a client that reaches it directly could choose its own `X-Real-IP` and avoid the
sign-in rate limit. Change the port in `compose.override.yaml`, next to `compose.yaml` (see
[Your changes to the Compose project](configuration.md#your-changes-to-the-compose-project)), then
run `docker compose up -d` again.

### A proxy on the same host

[Install](install.md#install-by-hand) writes this `compose.override.yaml`, which publishes the port on the
host's loopback only:

```yaml
services:
  app:
    ports: !override
      - "127.0.0.1:3000:3000"
```

### A proxy on another host

Publish the port on an address only that host reaches, for example
`"192.0.2.10:3000:3000"` in place of `"127.0.0.1:3000:3000"`, or firewall the port.

:::caution[Docker bypasses ufw]
Ports that Docker publishes bypass host firewalls such as ufw, so a firewall rule alone may not
close port 3000. Bind the port to the proxy's address as well.
:::

### A proxy in a container

From inside a container, `127.0.0.1` is that container, so a proxy there can't reach a port
published on the host's loopback. Put the proxy on the network of the Dispand project instead, and
publish no port:

```yaml
services:
  app:
    ports: !reset []
```

The Dispand project is named `dispand`, so its network is `dispand_default`. In the proxy's own
Compose file, attach its service to that network (the service is `caddy` here):

```yaml
services:
  caddy:
    networks: [default, dispand]
networks:
  dispand:
    name: dispand_default
    external: true
```

Start Dispand first, so that the network exists. In the `Caddyfile`, use `reverse_proxy app:3000`,
and keep `header_up X-Real-IP {remote_host}`.

## Plain HTTP for a first try

Dispand needs HTTPS. Plain HTTP is for a first try on a network you trust: your password and API
keys cross it unencrypted, and the sign-in limit is easy to avoid.

By default the app's public address is `https://<DISPAND_HOST>`. The app trusts that origin only,
and it sets secure cookies for an `https://` address, which a plain HTTP page can't store. So a
plain HTTP address needs the app told about it:

1. In `compose.override.yaml`, publish the port where you open it and set `BETTER_AUTH_URL` to
   the address you open, for example `http://192.0.2.10:3000`. There is no `.env` variable for it.

   ```yaml
   services:
     app:
       ports: !override
         - "3000:3000"
       environment:
         BETTER_AUTH_URL: http://192.0.2.10:3000
   ```

2. Run `docker compose up -d` again.

Without the address, signing in fails with "Something went wrong. Try again." Browser
notifications also need HTTPS: browsers allow them only on secure addresses (and `localhost`).
Runners on other machines can't pair either: a runner pairs only with an `https://` address, or a
loopback one. To move to HTTPS later, put the port back to `"127.0.0.1:3000:3000"`, remove the
`BETTER_AUTH_URL` line from `compose.override.yaml` and run `docker compose up -d`.

## Next steps

Go back to [Install with Docker Compose](install.md) to check the app and create the owner account,
or read [Environment variables](configuration.md) for every setting.
