---
name: cron
description: Schedule Cron messages or heartbeats in an existing session (default current), or Automation tasks in a fresh session per run.
metadata:
  category: scheduling
---

# Cron and Automation

Choose by context, not frequency. Both use the same Workflow schedule. Read
`v:tools/cron_add` for the contract; call via `invoke_tool` on direct user
input from a Project owner. Supply `schedule` and `task` without an `action`.

## Cron — continue a conversation

Omit `session` (default `existing`) to send `task` as a timed event here:

```json
{"name":"cron_add","args":{"schedule":"every 30m","task":"Check this conversation’s open items and flag blockers."}}
```

For another authorized durable conversation in this Project, set `targetSessionId`.
The target keeps its history, agent, tools and workdir. Access is rechecked each tick;
a missing conversation is not recreated. `urgency` defaults to `queue`; use
`debounce_ms` only with `urgency:"debounce"`. Delivery is not turn completion.

## Automation — independent work

Set `session:"fresh"`. Each run starts in Task mode without chat history, even
with `agentType:"general"`. Supply self-contained instructions, not
`targetSessionId`, `urgency` or `debounce_ms`.

Independent Automations created by a private Web owner can read this Project’s
`v:works` only if the role permits it. Fresh runs cannot modify Work or delegate
asynchronous Tasks. If you need conversation context or delegation, use Cron to
wake an existing session.

```json
{"name":"cron_add","args":{"schedule":"0 9 * * 1-5","timezone":"Asia/Shanghai","session":"fresh","task":"Summarize failing CI checks on the default branch of the workspace repository.","attention":{"mode":"always"}}}
```

Only fresh runs accept agent, inference, workspace and budget overrides. Use
`attention` to mark results unread and `notification` to send results to an
ordinary authorized conversation (origin by default). Both default to quiet.
Neither turns that conversation into the execution target.

## Timing and management

- Calendar cron accepts an optional IANA `timezone`. Elapsed intervals (`every 30s`, `every 5m`, `every 2h`) and one-time instants (`at 2030-01-01T09:00:00+08:00`) do not. `at` implies `once:true`.
- Use `cron_list` with `{}` for job IDs. Read `v:workflows` for current Workflow revisions and runs. `cron_remove` takes `{id,expectedRevision}` and retains session history.
- Read `v:workflows/authoring` for `workflow` actions. `schedule-update` takes job `id`, `expectedRevision` and changes in `input`. `schedule-preview` validates without saving; `schedule-run` and `schedule-trial` have real effects. Inspect uncertain effects before retrying.
- For deterministic checks without a model, use an external Signal Source with a record or notify Workflow action.
