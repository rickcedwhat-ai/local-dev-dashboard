# Local project events

Use `POST /api/project-events` after a project has saved a change. Consumers can use the hint to refresh data from the owning project. The dashboard sends the hint through its local change stream. It does not run commands, call GitHub, open links, store event history on disk or guarantee delivery. Refresh from the source after reconnecting.

Run this example on the dashboard host, substituting a registered project ID and a non-sensitive local identifier.

```sh
curl -fsS http://127.0.0.1:4000/api/project-events \
  -H 'Content-Type: application/json' \
  -d '{"protocol":2,"projectId":"realm-cyberswe","event":"trial.completed","entityId":"trial-04","status":"needs-review"}'
```

The dashboard's loopback and same-origin checks apply. Local programs can supply hints for any registered project. They are not authenticated as the project owner. Never use a hint to authorize an action.

## Payload

Send all five fields as UTF-8 JSON up to 2 KiB. Use the numeric protocol from `GET /api/agent-protocol` and the exact project ID from the dashboard. The entity ID must start with a lowercase ASCII letter or digit and contain at most 64 lowercase letters, digits or hyphens. Use a neutral ID such as `batch-04` when a source identifier would reveal private data. For successive inbox batches, use a different ID per batch so a second change is distinguishable from a duplicate notification. Every local stream subscriber can see these fields. Never send keys, tokens, paths, email addresses, message contents or user data.

| Event | Allowed status |
| --- | --- |
| `trial.completed`, `tests.completed` | `passed`, `failed`, `cancelled`, `needs-review` |
| `deployment.completed` | `succeeded`, `failed`, `cancelled` |
| `environment.changed` | `healthy`, `degraded`, `unavailable` |
| `inbox.changed` | `updated` |
| `task.changed` | `queued`, `running`, `waiting`, `completed`, `failed`, `cancelled` |

## Responses

- HTTP 200 with `{"published":true}` means the dashboard accepted the hint for broadcast. An unchanged status for the same project, event and entity within two seconds returns `{"published":false}`. A different status goes through immediately. Duplicate suppression resets on dashboard restart.
- HTTP 429 means 30 hints were published for this project in the last ten seconds. Respect `Retry-After` and coalesce pending changes.
- HTTP 409 means the protocol differs. Check `/api/agent-protocol` again. HTTP 404 indicates an unregistered project.
- HTTP 400, 403, 405, 413 and 415 indicate invalid data, origin, method, size or encoding. HTTP 503 indicates a broadcast failure. A notification failure should never block the originating task.
