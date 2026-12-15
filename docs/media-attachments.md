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
keeps that schema fixed on this route for text, audio and video. Only current
video references dynamically bind handlers; they are not persistent `invoke_tool`
tools. During the same agent turn a video remains available across ordinary
function calls. Shadow records one ordinary tool pair per operation, without a
separate `runtime-context-native-video` event. The pair supplies the historical
summary (interval, modalities, frame count, audio duration or failure stage) when
live replay is unavailable. Neither the summary nor a prior ID can open a path.
Existing JSONL and SQLite records need no migration; the chat view hides legacy
video events without changing the saved history. See [Diagnosis](diagnostics.md#native-video-calls)
for transport attempts and acknowledgments.

Expand `video.metadata` or `video.view` in the conversation's tool activity to
inspect a new call. A view groups actual sampled frames by source timestamp and
can play the returned audio; click a frame to enlarge it. The agent dispatches
these as bound read operations under the session's permissions and tool budget,
not general functions that accept arbitrary video IDs or paths. The history
pair has a local ID and a compact JSON result. Only the provider adapter handles
wire IDs and native result serialization. The display pair is not also sent as
a function call. Live references attach to the admitted upload or `read` result;
complete exchanges replay at their original local tool call IDs, not message
indexes. Preview paths never become model inputs.

For eligible chats, validated JPEG/PNG frames and WAV clips are saved separately
on Main in `uploads/native-video/` under the session data owner, deduplicated by
content hash. This includes samples decoded on an approved Child. These files
can outlive the turn and take disk space; they are not the turn replay cache.
They follow the existing upload ownership rules, including shared workspace
roots. Deleting history does not guarantee physical removal of uploads. No
preview is created for channel-bound sessions. Missing previews, older calls
or unsupported media cannot be reconstructed from a result summary.

Install FFmpeg and FFprobe with the `fd` input protocol on the decoding device
and make both available on the Shadow process PATH. Main decodes private Web
uploads (128 MiB per file); Child decodes direct reads of its workspace files.
Use a workspace file rather than attaching a large video. The original stays on
that device, but the requested media **is sent to Copilot**:

- Audio is decoded to 16 kHz mono PCM WAV and sent inline as `input_audio`.
- For video, the client supplies a temporary `input_video_reference`. Native
  `video_read` requests can retrieve metadata, timestamped JPEG frames (including
  cropping and scaling), audio or both. They cannot choose another file path.
- Standalone audio lasts one logical inference. Video references and complete
  native exchanges (including decoded frames/audio) are replayed in place in
  memory during this turn. Replayed media is **sent again** to Copilot and can
  count toward input tokens; a prefix cache hit is not guaranteed. The 12 MiB
  serialized exchange cache drops whole oldest exchanges or skips an oversized
  one. A receipt is not a substitute for the missing audio or frames.
- Turn exit, cancellation, compaction, workdir change or a full attachment set
  releases active bindings. A new request for a changed file revision is refused
  and the bindings are retired after the exchange. Update Main and Child together:
  the decoder must support pinned metadata. Reopen explicitly with `read`; for
  a Web attachment use `v:uploads/<filename>` without a workspace selector.
  Neither stored history nor captures include the decoded video payloads, file
  revision or native replay. Original uploads remain in private session storage.
- Video continuations have a separate 16-round turn allowance; each additional
  request still counts against explicit host request limits and unattended
  self-check ceilings. A human answer exits self-check without resetting host
  counters. The runtime reserves a continuation before decoding; individual
  rounds are priced separately and added to the answer.

Limits: eight attachments per inference, eight additional video rounds per logical inference, 16
intermediate calls, 32 MiB of inline media URLs in total, and 16 MiB per decoded
reply including base64. A standalone audio clip must fit in one reply (roughly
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
second history format or migrating JSONL/SQLite. Consequently historical MEDIA
messages work without rewriting the original report or message. A path mentioned
only in another session, absent from retained logical history, outside these
output roots, missing, or rejected by canonical-path checks remains a 404.

OS discovery uses Windows Known Folder resolution (including redirected folders),
macOS folder resolution, or Linux `xdg-user-dir`; discovery failure fails closed.
Discovery is cached until backend restart. No runtime data migration is needed.
Deploy the updated backend and restart it normally to activate this behavior;
source changes do not repair an already running backend. No frontend rebuild is
required specifically for this route change (normal release packaging may still
build all assets).
