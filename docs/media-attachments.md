# Web media previews and attachment downloads

In the conversation, expand a `read` call under **Execution process** to see its
result. Click the image, or focus it and press Enter or Space, to open the same
image viewer used for message attachments. Escape closes the viewer and returns
focus to the preview button. Right-click an image attachment or the image in
its viewer and choose **Copy image**, or use **Copy image** in the viewer
header. This copies the image as PNG, not its URL, in browsers that allow
image clipboard writes.

In direct Web chats, `MEDIA:outputs/clip.mp4` can also preview audio and video
from the selected Child workspace. Use a relative path outside `uploads/`
(reserved for private chat uploads). The Child must be online and allow
`filesystem.copy.read`. Playback and downloads stream chunks on demand; the
attachment stops working if the source moves or the workspace is unavailable.

## Native audio and video input (Copilot GPT-6.3 Astra)

Select the Copilot `gpt-6.3-astra` model and attach a WAV, MP3, MP4, MOV or other
[supported format](../src/shared/native-media-extensions.ts) to a new Web chat
message. Or ask Shadow to `read` an existing audio/video file directly on Main or
in an approved Child workspace. Other models still get ordinary file annotations,
not native audio/video. No transcription or server-side file upload is required.

Shadow records native media guidance in an append-only `runtime-context-model-capabilities`
snapshot, not the system prompt or `read` schema. An unchanged capability set
adds no event. Switching away clears the snapshot once; switching back or
starting a fresh segment restores it. Old snapshots are history, not permission.

Copilot Responses requires a top-level client `video_read` declaration. Shadow
keeps that schema fixed on this route for text, audio and video. A Web upload or
a successful direct `read` records its video ID and source with the message.
While that message remains in context, later turns can request new intervals
without another explicit `read`, including after a restart. Shadow reopens the
source on demand through the ordinary read policy and target resolver. A missing
file, changed workdir target or unavailable Child cannot fall back to another
location. If the file changed, use a fresh `read` for a new ID so samples from
different versions aren't mixed. An ID in text alone is not
a source, and native operations are not free-standing `invoke_tool` tools.

Each operation records an ordinary `video.metadata` or `video.view` tool pair.
The result embeds the sampled frames and audio as Base64 data URLs, not the
whole video. Chat reads these same data for timestamped previews, playback
and enlargement. No separate preview files or turn replay cache are needed.
The samples follow the history record through storage, archiving and deletion;
this increases history size and does not change retention of original uploads.
Legacy `uploads/native-video/` previews remain readable; old summary-only
records have no replay payload. No JSONL or SQLite migration is required.
Old `runtime-context-native-video` events stay in saved history but are hidden
in chat. See [Diagnosis](diagnostics.md#native-video-calls) for transport details.

Install FFmpeg and FFprobe with the `fd` input protocol on the decoding device
and make both available on the Shadow process PATH. Main decodes private Web
uploads (128 MiB per file); Child decodes direct reads of its workspace files.
Use a workspace file rather than attaching a large video. The original stays on
that device, but the requested media **is sent to Copilot**:

- Audio is decoded to 16 kHz mono PCM WAV and sent inline as `input_audio`.
- For video, the client supplies an `input_video_reference`. Native
  `video_read` requests can retrieve metadata, timestamped JPEG frames (including
  cropping and scaling), audio or both. They cannot choose another file path.
- Standalone audio lasts one logical inference. On the supported route, complete
  video rounds in context can be **sent again** to Copilot, including after a
  restart and without accessing the original file. They may count toward input
  tokens; no prefix cache hit is guaranteed. Incomplete or over-budget rounds
  fall back to summaries without rewriting history. Compaction can remove the
  source and samples from active context. Reopen with `read`; for a Web upload
  use `v:uploads/<filename>` without a workspace selector.
- Video continuations have a separate 16-round turn allowance; each additional
  request still counts against explicit host request limits and unattended
  self-check ceilings. A human answer exits self-check without resetting host
  counters. The runtime reserves a continuation before decoding; individual
  rounds are priced separately and added to the answer.

Limits: eight new attachments per inference, eight additional video rounds per logical inference, 16
intermediate calls, 32 MiB of inline media URLs in total, and 16 MiB per decoded
reply including base64. New audio takes priority; with a video reader available,
Shadow reserves up to 16 MiB for new samples and replays recent complete rounds
within the remaining space. A standalone audio clip must fit in one reply (roughly
6.5 minutes); split longer audio first. Sources are regular files up to 8 GiB.
A video segment request may cover up to 120 seconds and 120 frames, at 0.01–30
fps and up to 4096 pixels per requested output side. Decode limits can require
shorter or smaller reads; the model need not inspect every frame.

## Attachment downloads

`MEDIA:<path-or-url>` is parsed by `src/utils/media-parse.ts`. The web renderer
creates an authenticated `/api/media?chatId=...&path=...` request for local files;
external URLs retain their normal link behavior.

For local workdirs, the endpoint first uses its existing workdir/private-upload
resolution. An additional **file-scoped** fallback supports durable output files:

- The web logical session must already exist in the current Project.
- The requested absolute path must be an exact `MEDIA:` attachment declaration
  in an assistant message in that session's persisted logical history. User/tool
  text, ordinary prose and fenced/inline code do not authorize a file.
- The source must be below `Shadow` in an OS-resolved Documents, Pictures, Music,
  Videos, Desktop or Downloads folder. This does not expose those folders for
  browsing, grant neighboring files, or allow arbitrary absolute paths.
- Both lexical and canonical paths must remain within the selected output root.
  A symlink/junction redirecting the `Shadow` root itself is rejected as well.
- Existing gateway authentication, Project/session resolution, workdir access
  checks, range handling, GET/HEAD behavior and download headers remain in force.
  Remote/unavailable workdirs never fall back to Main's user folders. Explicit
  `sessionId` (SNS) media requests remain private-upload-only.

There is no general output-artifact registry in this path. The existing persisted
assistant attachment declaration is reused as the file grant, without adding a
second history format or migrating JSONL/SQLite. Historical MEDIA declarations
can be found in earlier physical segments of the same session after compaction.
For durable outputs a missing declaration, a declaration only in another session,
a missing file or a failed canonical-path check returns 404, including for images
and videos. The separate legacy absolute image/video preview fallback applies
only outside managed session storage and durable output roots, after successful
output-root discovery. It cannot override a failed durable attachment lookup.

OS discovery uses Windows Known Folder resolution (including redirected folders),
macOS folder resolution, or Linux `xdg-user-dir`; discovery failure fails closed.
Discovery is cached until backend restart. No runtime data migration is needed.
Deploy the updated backend and restart it normally to activate this behavior;
source changes do not repair an already running backend. No frontend rebuild is
required specifically for this route change (normal release packaging may still
build all assets).
