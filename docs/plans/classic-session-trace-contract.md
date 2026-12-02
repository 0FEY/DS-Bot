# Classic session data contract

These reads are for top-level sessions owned by DS Bot’s Classic Agent. They do
not load or resume an agent, and do not change Bot chats, groups, background
sessions, or the existing Bot `run-stats` read. Use them only in DS Bot’s own
Classic UI, over the existing authenticated host connection.

## Prompt trace

`POST /api/bot` with JSON:

```json
{"endpoint":"session-trace","payload":{"sessionId":"classic-123","turn":2,"step":1}}
```

Omit `turn` and `step` to select the latest entered step; specify only `turn`
to select its latest step. Both are positive integers. `step` requires `turn`.
There may be more than one model step per turn.

```json
{
  "ok": true,
  "value": {
    "sessionId": "classic-123",
    "steps": [
      {"turn":1,"step":1,"startSeq":1,"requestThroughSeq":5},
      {"turn":2,"step":1,"startSeq":9,"requestThroughSeq":11}
    ],
    "nextBeforeSeq": null,
    "selected": {"turn":2,"step":1,"startSeq":9,"requestThroughSeq":11},
    "prompt": {
      "header": {"config":{"provider":"deepseek","model":"deepseek-v4-pro"}},
      "system": {"role":"system","id":"sys-1","source":{"kind":"system-prompt"},"content":[{"type":"text","text":"Workspace instructions"}]},
      "messages": [
        {"role":"system","id":"sys-1","source":{"kind":"system-prompt"},"content":[{"type":"text","text":"Workspace instructions"}]},
        {"role":"user","id":"user-2","source":{"kind":"user"},"content":[{"type":"text","text":"Continue"}]}
      ],
      "omitted": {"header":false,"system":false,"messages":0}
    }
  }
}
```

- `steps` lists up to 200 entered steps in ascending log order. If
  `nextBeforeSeq` is non-null, send it as exclusive `beforeSeq` to page back
  without `turn`/`step`. An explicit selection can be older than the current
  list. `selected` is null for an empty trace.
- `requestThroughSeq` is the inclusive journal cut just before the first
  durable assistant message or attempt settlement for the step. It and
  `prompt` are null when no such attempt has been recorded (including an
  in-flight first attempt); retry the read after the transcript advances.
- The prompt is the **recorded pre-adapter** request, not a provider’s exact
  HTTP payload. `header` is DSH’s request config, optional adapter defaults
  and tools in force at that cut. `messages` uses DSH message objects in model
  surface order, including system/update messages and attachment references.
  `system` is the last surviving system node’s message or null. Do not prepend
  it to `messages`. The endpoint does not expand attachment references,
  invent missing historical fields, or trace individual retries.
- A header or system field over 128 KiB is replaced with null; messages keep
  only the newest whole messages fitting 256 KiB. Check `omitted` before
  presenting a preview as complete. Histories exceeding 25,000 events or
  32 MiB of replay input return `bot/limit` rather than a partial fold.
- The response is marked `no-store`. Treat trace content as conversation
  data, not telemetry or diagnostic logs.

## Live footer stats

Open the current session’s ordinary SSE follow with
`GET /api/bot/session?id=classic-123&stats=1`. Existing `frame`, `error`, and
`end` events are unchanged. The optional **`classic-stats`** SSE event starts
with a full replacement after the opening transcript snapshot:

```text
event: classic-stats
data: {"kind":"snapshot","sessionId":"classic-123","asOfSeq":11,"values":{"tokenUsage":{"uncachedInputTokens":40,"outputTokens":12,"cacheReadTokens":60,"cacheWriteTokens":0},"contextPressure":{"pressureTokens":100,"projectedTokens":120,"contextWindow":1000,"percent":12},"sessionStats":{"turns":1,"steps":1,"llmMs":200,"toolMs":0,"ttftMs":40,"ttftSteps":1,"decodeMs":160,"decodeTokens":12}}}

event: classic-stats
data: {"kind":"delta","sessionId":"classic-123","asOfSeq":12,"values":{"contextPressure":{"pressureTokens":125,"percent":null}}}
```

Merge each delta **by top-level projection key** (replace that whole value).
Absent keys are unchanged; null means unavailable. Install the new snapshot
on every SSE connection, discard state on session change, and use
`asOfSeq` for the stats cursor, not for transcript reconnects. The stats
stream may advance before the matching transcript frame. Read-only follows
that only receive an opening transcript snapshot also only provide initial
stats. `percent` is rounded, capped at 100, and null if the token sample or
capacity is unknown; it prefers projected tokens when present. Times are
cumulative milliseconds. For example, average time to first token is
`ttftMs / ttftSteps` when the denominator is positive. There is **no monetary
cost field**. Omitting `stats=1` keeps the existing SSE contract.

## Subagent selector

`POST /api/bot`:

```json
{"endpoint":"session-subagents","payload":{"sessionId":"classic-123"}}
```

```json
{
  "ok": true,
  "value": {
    "sessionId": "classic-123",
    "descendants": [
      {"id":"child-1","parentId":"classic-123","depth":1,"title":"Inspect files","agentName":"inspector","mode":"continuable","status":"running","external":false,"transcriptAvailable":true},
      {"id":"child-2","parentId":"child-1","depth":2,"title":"External check","agentName":null,"mode":"external","status":"inactive","external":true,"transcriptAvailable":false}
    ]
  }
}
```

Rows are in catalog traversal order. `running` / `inactive` report DSH
residency, not success/failure. Diagnostics have `status:"unknown"` and
`reason` (`corrupt`, `unavailable`, or `unsupported`); do not open them or
external rows as local transcripts. For a readable row use the existing
`GET /api/bot/session?id=<id>&parent=<parentId>&mode=<mode>` without
`stats=1`, and pass the same direct parent and mode to `session-page`.

## Errors

POST reads use the existing response envelope, including failures at HTTP 200:

```json
{"ok":false,"error":{"code":"bot/refused","message":"This read is available only for DS Bot Classic sessions","details":{}}}
```

- `bot/invalid`: invalid ID or selector.
- `bot/refused`: not a DS Bot Classic root (including Bot, group, background,
  unmanaged, or child session IDs).
- `bot/not-found`: a Classic session no longer exists or the requested step
  was not found within the requested cut.
- `bot/unavailable`: a required capability is missing, the root journal is
  corrupt or has conflicting sources, replay could not be reconstructed, or a
  read was cancelled/timed out.
- `bot/limit`: trace replay exceeds its input bound.

For opt-in SSE, a malformed address returns HTTP 400, and a non-Classic or
child address returns HTTP 403 with the same error envelope; after the stream
opens, use its existing `error` event.
