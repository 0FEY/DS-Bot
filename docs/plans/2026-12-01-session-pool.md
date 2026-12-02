# SessionPool memory lifecycle

DS Bot teams keep many long-lived Sessions: one foreground chat per Bot, group
Sessions, forked task Sessions, and older parts. DSH can resume a persisted Session,
but it does not yet expose a public lifecycle API that lets a plugin silently unload
only the in-memory Agent while keeping the Session visible in the host's session list.
The SessionPool is the host-side lifecycle owner for team Sessions until such an API
exists.

## Ownership and transparent resume

The pool creates and forks team Sessions through managed operations, records their
Agent handles in root-shared ownership state, and mediates team Session resolution.
A cold Session is resumed only by an operation that genuinely needs the Agent, such as
sending input, running a command, changing a model, uploading a file, or executing a
turn. Concurrent resumes coalesce, and a resolver that arrives during disposal waits
for teardown to finish before resuming instead of racing the registry.

Creation preserves DSH's workspace, preset, model-selection, fork-seed, and migration
behavior. Forked Sessions inherit the same ownership and eviction rules as their team
parent. Corrupt Session errors keep the host's quarantine guidance, and a later clean
load clears the quarantine marker.

## Idle eviction

Only a team-owned, persisted, idle Session may be unloaded. Eviction is refused while
any of these holds exist:

- a running turn, queued inbox work, host activity, or an active coordination claim;
- a multi-step caller lease;
- a DSH job or subagent associated with the Session;
- an active client follow stream, including one that survives an in-place reload;
- a context check, part switch, or other host operation that must not be interrupted.

Dormant schedules do not pin memory because they can resume transparently when due.
Before eviction the pool flushes the Session log and re-checks every synchronous hold.
Feature-pack intent, computer state, and learning notes needed for a transparent resume
are preserved. Permanent archive/delete paths still clear that state and do not restore
the Session.

## Cold reads and client summaries

Read-only host paths use live-only lookups or DSH cold query/persistence APIs. They do
not resolve an Agent merely to render a roster, group history, mobile page, approval
summary, folder, seq, header, inbox, or side-panel state. Mutation paths may still wake
the Session.

Current DSH disposal emits a removed event for the Session even when the removal is
only an in-memory unload. For a non-archived idle unload the pool captures the list
summary first and immediately republishes it as unavailable and not running. Active
follow streams are never unloaded by default. An unfollowed resident client view is a
known upstream-contract limitation of this temporary mediation: it may need a reload or
fresh navigation after the unload. This compromise is intentionally scoped to team
Sessions and must be replaced by a public DSH dormant/unload lifecycle API when one is
available.

## Failure and reload boundaries

If the pre-unload flush is not confirmed, eviction aborts and the Agent stays live.
Disposal failures re-adopt the live handle when it remains registered. Root-shared
ownership lets an in-place plugin reload adopt existing handles without aborting running
turns. Archived Sessions are disposed outside the workspace registry callback so teardown
cannot re-enter the registry lock.
