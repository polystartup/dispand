---
title: Read API
description: Read Jobs, table rows, the Audit and usage from a script with an access token.
sidebar:
  order: 5
  label: Read API (preview)
---

A script can read a workspace over HTTP with an access token: how a Job went and what it gave, the rows of a table, the Audit, and usage. The API only reads. It starts no Job and changes nothing.

:::caution[Preview]
This API is a preview and may change before Dispand 1.0.
:::

## Make an access token

A member or a manager makes a token for themselves: open the account menu, then **Connected apps**, then **Access tokens**. A Read-only person can't make one.

- **It belongs to one workspace**, and to you. It reads what you may read there now, in the groups you choose, and never more.
- **It ends** after 30, 90 or 365 days, as you choose. It stops at once when it is revoked, or when you lose the workspace. It is refused while you only read the workspace.
- **It is shown once.** Copy it then: Dispand keeps no copy it could show you again.

| Group | What it reads | Who may use it |
| --- | --- | --- |
| `jobs` | Jobs: their status, times and outputs | Members and managers |
| `rows` | Tables and their rows | Members and managers |
| `audit` | The Audit, and its counts per day | Who holds **Read the Audit** |
| `usage` | The workspace's usage | Who holds **Set budgets and limits** |

If you lose **Read the Audit**, a token's `audit` calls are refused from then on, and its `usage` calls once you lose **Set budgets and limits**.

:::danger
Whoever holds the token reads as you. Keep it in a secret store, never in code or a URL, and revoke it if it leaks.
:::

## Call the API

Every call is a `GET` under `/api/v1` of your Dispand address, with the token in the `Authorization` header. The examples read it from a variable:

```sh
export DISPAND_TOKEN=dpt_...
curl -H "Authorization: Bearer $DISPAND_TOKEN" https://dispand.example.com/api/v1/tables
```

Answers are JSON. Times are ISO 8601. The OpenAPI document describes every call and answer, and needs no token:

```sh
curl https://dispand.example.com/api/v1/openapi.json
```

## Jobs

### Read a Job

```sh
curl -H "Authorization: Bearer $DISPAND_TOKEN" \
  https://dispand.example.com/api/v1/jobs/run_01JFZ3K8Q9V5X2N7M4B6C8D0EF
```

```json
{
  "id": "run_01JFZ3K8Q9V5X2N7M4B6C8D0EF",
  "status": "succeeded",
  "startedAt": "2026-03-01T10:00:00.000Z",
  "finishedAt": "2026-03-01T10:05:00.000Z",
  "outputs": { "result": "The order is filed." }
}
```

`status` is `running`, `waiting`, `succeeded` or `failed`. `startedAt` is when the Job was created. `outputs` is `null` until the agent has finished, when it failed, and once [data retention](limits.md#data-retention) removed it. `result` is the agent's last message.

A chat is never found, your own and shared ones included, and neither is a Job that a chat's agent consulted. A workflow's run isn't found either, nor is a Job of a [private trigger](../automate/triggers.md#private-triggers) or a [private agent](../agents/agents.md#private-agents), your own included.

### Read the Job a webhook delivery started

Find the Job a delivery to a [webhook trigger](../automate/triggers.md) started by the trigger's id and the delivery's id, the one Dispand keeps to recognise the delivery when it is sent again:

- with the **Stripe** signature, the event's `id` (`evt_…`) from the body;
- with **Standard Webhooks**, the `webhook-id` (or `svix-id`) header;
- otherwise, GitHub's `X-GitHub-Delivery` header when the delivery has one, else its `Idempotency-Key` header.

A delivery with none of these can't be found. The id must be ASCII: a delivery sent with any other character in it isn't found. Encode the id for a URL:

```sh
curl -H "Authorization: Bearer $DISPAND_TOKEN" \
  https://dispand.example.com/api/v1/triggers/trigger_01JFZ3K8Q9V5X2N7M4B6C8D0EF/deliveries/order-42
```

The answer is the Job, as above. It is `404` until the Job has started, which can take a while when the trigger's cap is reached: ask again later. The trigger's id is the `resourceId` of its `webhook.received` rows in the [Audit](#list-the-audit).

## Tables and rows

### List the tables

```sh
curl -H "Authorization: Bearer $DISPAND_TOKEN" https://dispand.example.com/api/v1/tables
```

`tables` lists each table's `id`, `name`, `rowCount` and `updatedAt`, and in `plugin` the plugin it came with, or `null`.

### List a table's rows

```sh
curl -H "Authorization: Bearer $DISPAND_TOKEN" \
  "https://dispand.example.com/api/v1/tables/tbl_01JFZ3K8Q9V5X2N7M4B6C8D0EF/rows?limit=500&offset=0"
```

| Parameter | What it is |
| --- | --- |
| `limit` | Rows to return, from 1 to 500. 100 by default. |
| `offset` | Rows to skip, from 0 to 100,000. 0 by default. |

Rows come oldest first, with `total`, how many the table has. Each row's `values` are by field id: `fields` gives each field's name and type, and the labels of its choices. A file or a referenced row is given by its id.

## Audit

### List the Audit

```sh
curl -H "Authorization: Bearer $DISPAND_TOKEN" \
  "https://dispand.example.com/api/v1/audit?action=webhook.received&from=2026-03-01T00:00:00Z"
```

Rows come newest first, 50 at a time. To get the next page, send the same filters with `cursor` set to the answer's `next`, until `next` is `null`. Every filter is optional:

| Parameter | What it keeps |
| --- | --- |
| `actorType` | `user`, `job`, `agent` or `scheduler` |
| `agentId`, `jobId` | One agent's rows, or one Job's |
| `action` | One action (`job.finished`) or a family (`job`) |
| `resourceType`, `resourceId` | What the row is about |
| `result` | `ok`, `refused` or `failed` |
| `from`, `to` | Times with a time zone, such as `2026-03-01T00:00:00Z` |

### Count the Audit per day

```sh
curl -H "Authorization: Bearer $DISPAND_TOKEN" \
  "https://dispand.example.com/api/v1/audit/daily?from=2026-03-01&to=2026-03-31&timeZone=Europe/Paris"
```

`days` gives, for each day, the Jobs finished and failed, the Questions asked, and the Approvals granted and denied. The range is at most the time the organization keeps its Audit.

## Usage

```sh
curl -H "Authorization: Bearer $DISPAND_TOKEN" \
  "https://dispand.example.com/api/v1/usage?from=2026-03-01&to=2026-03-31"
```

`rows` gives the calls, tokens and cost of each day, harness, model and credential, without naming anyone. Amounts are in millionths of a dollar. Days are in the workspace's budget time zone, and a range is 400 days at most. Days before `keptFrom` are no longer kept: they are missing, not zero.

## Errors

An error's body is `{"error": "<code>"}`:

| Status | `error` | Why |
| --- | --- | --- |
| `400` | `bad_request` | A parameter is wrong. `message` says which. |
| `401` | `unauthorized` | There is no token, or it is wrong, ended or revoked, or its person can no longer use the workspace. |
| `403` | `forbidden` | The token doesn't have the group, its person no longer holds the permission the group takes, or the organization can't be used right now. |
| `404` | `not_found` | There is no such call, or nothing by that id that the token may read. |
| `429` | `too_many_requests` | The token is past its limit. |
| `500` | `internal_server_error` | Dispand failed. Try again later. |

## Limit

A token may make 600 calls an hour, refused ones included. Past it, the answer is `429`, and its `Retry-After` header gives the seconds to wait.
