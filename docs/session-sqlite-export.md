# Offline JSONL conversation export to SQLite

This is a **manual, one-way export to a new directory**, not an installer or a
live sync. It never selects a backend, replaces a Project directory, deletes
JSONL, starts an Agent or resumes a turn. The output is sensitive: keep it as
private as the original. A later runtime must not write to the same Project as
the old one. It must implement and verify the format below before cutover.

## From a Mac checkout

1. Have the repository dependencies installed first (Node 24.15+ and pnpm
   12.3.1). Back up the complete Main data directory, including external
   attachment storage if applicable. Quit Shadow **completely**, not just the
   window. Stop any backend, service, watcher or other writer. Wait at least
   two minutes for the Project heartbeat to age out. Keep all writers stopped
   throughout both commands. The heartbeat, migration lock and file-change
   checks cannot prove exclusive access.
2. In a separate terminal at the repository root, run the read-only preflight:

   ```sh
   node --import tsx scripts/migrate-sessions-to-sqlite.ts
   ```

   It uses `~/.shadow/projects.json` (v2) and the registered Project paths,
   not the current working directory or a recursive search of your Mac. For a
   different Main data root pass `--home /absolute/path` to **both** commands.
   Check every reported Project. `checked` means JSONL validated, not converted;
   `skipped-missing` has no session directory; `skipped-sqlite` is not copied or
   validated by this export. Resolve unexpected skips before proceeding.
3. Use a new destination **outside** Main data, with an existing parent:

   ```sh
   out="$HOME/Shadow-sessions-$(date +%Y%m%d-%H%M%S)"
   node --import tsx scripts/migrate-sessions-to-sqlite.ts --write --out "$out"
   ```

   `--write` confirms offline operation. The CLI never overwrites an existing
   directory. Alternative: `--sessions-dir /path/to/one/state/sessions` instead
   of `--home` selects one isolated JSONL source and writes `<out>/sessions`.
   Use physical paths, not symlinks. The normal layout is
   `<out>/projects/<id>/state/sessions/`.
4. Require a zero exit code **and** `<out>/manifest.json` with `mode: write`.
   Check each `converted` Project's stats against preflight: `states`, `logs`,
   `records`, `freshActive`, `freshArchived`, `coldArchived`, `coldRecords`.
   `logs` includes standalone physical logs without live pointers. No manifest
   means **do not use the output**. A failed operation may leave partial output;
   correct the cause and use a fresh destination, not that directory.

Mixed stores, unresolved archive cleanup, malformed or torn input, ambiguous
ownership, links and unsupported files can block the export. Nonempty archive
WALs must be fully checkpointed by the owning application before export. Never
delete a WAL, an unknown file or a log tail to bypass validation. Work on a
verified backup if recovery is required. Reopening the original app leaves the
export behind: make a new offline export after any further writes.

## Reader contract: SQLite V2

The exporter creates V2 directly, without a V1 intermediate. For each
`converted` Project the manifest records `sessionsDbUserVersion: 2`. A
`skipped-sqlite` entry says nothing about its schema. Check `PRAGMA user_version`
on the actual `sessions.db` before reading it. The [schema and writer](../src/sessions/sqlite-log.ts)
require **2**. A nonempty unversioned or unsupported main database is rejected,
not upgraded or cleared. If an old export exists, preserve it and re-export
from the original JSONL into a new directory. Do not change the pragma by hand.
This version does not change the JSONL input, state envelope, physical ID
algorithm, or auxiliary database formats.

- `sessions.db`: `session_states.key` is the **logical ID**. `segment_count` is
  the **zero-based current segment index**, not the number of segments. Preserve
  `last_activity_at`, `last_known_tokens`, and the version-1 `prototype` JSON
  envelope with `metadata`, including unknown fields. Physical IDs must match
  [the versioned address function](../src/utils/paths.ts), not a new naming
  convention. Verify Project ownership before allowing access.
- `session_segments.physical_id` is the exact physical ID. Its `id` is a
  database-local integer, never a public address. A standalone historical log
  need not have a live state pointer. Read the raw events of one segment with:

  ```sql
  SELECT data FROM session_logs
  WHERE segment_id = (SELECT id FROM session_segments WHERE physical_id = ?)
  ORDER BY seq;
  ```

  `seq` is the global AUTOINCREMENT rowid, not a per-segment offset or a
  cross-session timeline. Never reuse it after deleting and recreating a log.
  Set `PRAGMA foreign_keys=ON` on every writer. Create the mapping and append
  in one transaction; deleting a mapping cascades to its log. Bind `receipt`
  to the exact string `channel_input_id` or NULL for all other records. Its
  partial `(receipt, segment_id)` index is deliberately **not unique**: check
  the complete physical identity and segment bound against the logical state
  before accepting a match. Neither a receipt nor a segment key is authority.
- Import preserves nonblank raw JSON records, not
  rendered chat messages. A command receipt, tool call, partial result,
  compaction, context reset, channel receipt and subsequent admission are not
  interchangeable. Do not join on timestamps, deduplicate historical rows,
  flatten segments, or replay old inputs as new requests. Preserve fork offsets,
  parentage, recovery decisions and call/result IDs. See [channel routing](input-routing.md).
- Optional `.fresh-automation-v1-sqlite/archive.db` retains finalized runs and
  places active run state in SQLite, not JSON slots. Optional
  `.conversation-archive-v1/archive.db` is the [shared cold format](session-archive-storage.md)
  with checksummed compressed blocks. Retain any `.channel-session-migration-v1.receipt`
  alongside them. Do not deploy only `sessions.db` when these are present.
- The exporter checks SQLite integrity and compares stored rows with the input.
  The [conversion tests](../scripts/session-sqlite-conversion_test.ts) and
  [CLI tests](../scripts/migrate-sessions-to-sqlite_test.ts) use disposable
  fixtures. A native reader still needs differential tests against these same
  outputs: compare inventories, raw segment order, projected history, archive
  range reads, recovery and group context without dispatching side effects.

The export covers conversation storage only. It does not copy Project catalogs,
credentials, Work databases, uploads or external files referenced by messages.
Keep the full original Home. Before any new writes, rollback means using the
untouched original backend and data; there is no reverse merge of later writes.
