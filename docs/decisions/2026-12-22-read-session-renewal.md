# Decision: the runner renews the session of a read once

- Date: 2026-12-22
- Status: accepted

## Context

Portal sessions expire between uses. With login only as a separate command, almost every scheduled read failed with `SESSION_EXPIRED`, then needed `auth login` and a repeat of the same command. The caller had no decision to make: it always did the same three steps.

## Decision

When a command with `effect: read` and `auth: session` fails with `SESSION_EXPIRED` or `NOT_AUTHENTICATED`, the runner calls the service's `login` once and runs the command once more, inside the same run and lock. A failed login or a second failure is the result. The login uses the service's keyring bundle and login breaker, so attempts by reads and by `auth login` share one count. The envelope reports `sessionRenewed: true`, the run records a `login` stage, and `describe` reports `renewsSession`.

Writes never log in. A session can expire after the portal received the request, so running a write again could apply it twice. The read that precedes a write leaves a fresh session.

## Alternatives

- A `--login` flag per command: rejected. Every caller would pass it, and the runner already knows when it applies.
- Login inside each task or portal module: rejected. The limit of one attempt would have one copy per command.
- Log in first and then run a write once: deferred. It is safe, but no observed use needs it.

## Consequences

A new service gets renewal by setting `login` in its `ServiceSpec` and throwing the two session errors. A command that changes portal state must declare `write` or `destructive`; a wrong `read` would allow a second execution. A service whose login asks a person for approval must stop with `ADDITIONAL_AUTH_REQUIRED`.
