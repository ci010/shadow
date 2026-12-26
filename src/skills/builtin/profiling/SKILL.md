---
name: profiling
description: "Read session usage, conversation token statistics and automation 用量 through on-demand virtual files; no telemetry tool or model calls."
metadata:
  category: development
---

# Read usage statistics

Use existing read/search capabilities only, when someone requests statistics. This skill adds no tools, permissions, inference calls, automatic self-analysis or background collection.

- `read("v:stats")` describes the available paths in the current Project.
- `search({handler: "glob", path: "v:stats", query: "**"})` lists metadata without scanning event history.
- `read("v:stats/project")` gives the Project total and rolling 24h summary.
- Read a returned `v:stats/sessions/<URL-encoded logical session ID>` for this conversation's own and including-descendants statistics. Use the logical ID, not a physical segment ID. For example `web:example` becomes `web%3Aexample`.
- Read `v:stats/automations/<URL-encoded feature ID>` for rolling 24h, or append `/7d` or `/30d`, e.g. `v:stats/automations/learning%3Aencapsulator/7d`. Daily buckets use UTC run start dates; partial edge dates and overlapping windows are not separate whole days.
- For private learning and Organizer, `efficiency` counts finished host checks in the selected window. Compare admissions, retries, stops, stalls and stale topics separately. `scans` measures host source preparation. `reads` counts complete virtual evidence lines (UTF-8, excluding separators); overlaps compare identical path, position and content against the latest match in a bounded process-local 24-hour cache. Unseen does not mean new; overlap can be legitimate verification. Not token waste. Work dispatch `scheduleActivity.triggers` separates classified events, startup and fallback checks.
- For reflection, `scansByKind` groups host scan costs by final admission (empty/fresh/retry/other), not by causal source. `scanHints` covers only its sampled checks; a recheck can hit a matching storage stamp. `backlog.mediaParked` is a subset, not a success. Organizer `preflight.suppressedUpdates` is a snapshot; Work dispatch `frequency.idleFallback.skipped` is runtime-only. Neither is a rolling count of model runs.
- `reflection.writes` counts known operations on last per-batch receipts, not every edit. `wikiPath`, `logPath` and `encapsulation.skillPath` compare touched targets against runtime hint selection and active reads on overlapping UTC dates. Check `partial` and `signalsSince`; do not assume ordering or exposure. For mature 7/30-day cohorts use each cohort’s own `hints` (null if unavailable), `knownGap` and first-read days. `logRecalledWithin7d` and `logRecalledWithin30d` are null when nonempty event samples lack full follow-up instrumentation. Names/paths alone do not establish usefulness or version.
- On runtimes reporting `contextReflection`, read that field on `learning:reflector` for private maintenance attempts, metered token subtotals, Notes and empty outcomes, current pending/parked, and oldest pending time. Attempts include failures and cancellations, not necessarily provider dispatches. Scheduled runs, scans and `reflection` there and the former diary schedule are historical, not additional background consumers. Dreaming keeps `learning:encapsulator`: `encapsulation.contextNotes` counts assigned Note inputs on touched batches, `knowledge` covers Wiki and decision receipts, and `legacyUnconsumed` is a current count of unassigned old reflector logs, not new work. No receipt proves eventual use.
- For deployments exposing `v:stats/learning-value` (also `/7d`, `/30d`), compare linked attempts, current Note dispositions, Dreaming acknowledgement, actual changes and explicit owner feedback separately. Check coverage and truncation. `value.followUp7d` anchors one week earlier; only divide its numerator by its own nonzero denominator. Same-body opens are not proof of application or benefit. In a direct private owner Web turn, `v:learning/overview` explains how to inspect individual records without adding ordinary recall. Scheduled observers can only get the aggregate on admitted scheduled owner ticks, not the private audit view.
- Compare execution status with organizer commits or learning receipts separately. Batch totals count current results once per batch touched by those attempts; backlog spans all dates. Neither persistence nor a receipt proves later use. `scheduleActivity` counts scheduler handler returns/errors since instrumentation, including idle checks; delivery to an existing conversation is not a model completion. Do not attribute the entire conversation to the schedule.

Reads compute bounded source-record aggregates on demand. Normal read line paging applies. Discovery and grep expose path descriptions, not computed totals; read the exact returned path for metrics.

## Interpret, do not invent

Conversation totals include all physical segments of one logical session. Own excludes children; inclusive includes exact descendants once. These scopes overlap: never add own and inclusive or add a parent inclusive count to its children. Project aggregates deduplicate logical sessions. Rolling 24h is UTC `[asOf - 24h, asOf)` by persisted event completion time; automation run outcomes use run start time.

Known numeric zero differs from null/unknown historical usage. Tokens are known subtotals when usage or source coverage is incomplete. Check unknown calls, untracked sessions, scan-cap flags and limitations. Provider completions include failures, not separately counted transport retries; tool counts are recorded distinct results, not every attempted/nested call. Tokens are not cost, duration, quality or cached/reasoning estimates. No model calls are needed to obtain these records.

Only the owning Project and existing authorized session context are available. This is aggregate metadata, not access to private transcripts, prompts, model configuration or secrets. Do not bypass unavailable paths with filesystem/config inspection. Report unavailable coverage rather than requesting new privileges or running an automatic profiling loop.
