# Conventional audio setup

The composer **Audio input** (microphone icon immediately left of Send) uses the
visible Project’s audio status. With local or remote ASR configured, click to
start and click again to stop and transcribe. Alternatively, long-press for
300 ms, then release (including outside the button). On touch, slide up at least
40 px on the microphone and release to discard instead, including after a tap
started recording. Press **Escape** to cancel without submitting. Hover and
keyboard focus show a hint only; there is no per-chat setup or permission panel.
Hold **Ctrl+Shift** (default) for 300 ms to start; release any bound key to stop.
Another key cancels the hold. Repeats and IME composition do not arm it. Losing
window focus cancels recording. This is not an OS-global microphone hook.

**New conversation** uses the same microphone, shortcuts and continuous dictation
as Project chat. Before a destination is known, transcription uses the current
Project's audio settings (or the first available Project, as in Audio settings).
This fallback never selects a recipient: the transcript stays in the draft.
With a resolved destination, direct send follows that Project's preference and
the normal first-message checks. Imported backgrounds require manual review.
Changing the destination or workspace cancels pending recording and transcription.

In **App settings → Audio input**, select the Project, choose **Record shortcut**,
then press and release a mouse side button (**Mouse 4** or **Mouse 5**, DOM
button 3 or 4) or a keyboard combination. Recording the binding does not start
the microphone. In a focused window with an active chat, hold the bound side
button for 300 ms and release it to transcribe. Escape, switching chats or
losing focus cancels the hold. Shadow cancels the mouse press, release and
auxiliary click during binding and for the bound button in chat, leaving the
other button alone. Some browsers, mouse drivers and OS navigation commands
intercept Back/Forward before the page can cancel it or never deliver mouse
events. Electron does not map `app-command` to history navigation in Shadow.
If the button still navigates or cannot be recorded, check the mouse software
or choose a keyboard shortcut instead.

For keyboard shortcuts use at least two modifiers (e.g. Ctrl+Alt),
a supported modified key (e.g. Ctrl+Alt+M), or F8, F9 or F13–F24. Plain typing
keys and common editing and navigation shortcuts are rejected. Operating systems
and browsers may intercept additional combinations; choose another if needed.
Press Escape or choose **Cancel** to keep the previous shortcut. **Disable**
leaves click and long-press available; **Restore default** brings back Ctrl+Shift.
Changes apply immediately and are stored locally per Project, like auto-send.

### Optional continuous dictation

In **App settings → Audio input**, select the Project and enable **Show the
continuous dictation button** (off by default, saved on this device). This only
shows a waveform beside the normal microphone. Click it once to start listening
in the current foreground chat. Setup and permission prompts still time out after
60 seconds. Once started, listening has no session timer: it uses the same mic
stream without renewing desktop permission. Losing the stream or a transcription
error stops dictation. The status strip shows listening
and elapsed time. Click the square to release the mic and finish the current
speech segment. Click again during processing or press Esc to cancel outstanding
work. Losing window focus, hiding the pane, switching sessions or navigating
also cancels; returning never restarts listening. Already inserted text stays in
the editable draft. **Dictation never auto-sends**, even with manual audio
auto-send enabled. Wait for processing to finish before sending the draft.

The client checks 20 ms frames locally (WebRTC VAD, aggressive mode), keeps
300 ms pre-roll and splits on 700 ms of non-voice or at 20 seconds. Only segments
with ≥240 ms classified voice are posted, as mono 16 kHz WAV to the Project's
existing `/api/audio/transcribe`, in order. If more than three segments are
outstanding, dictation stops and cancels outstanding requests. A remote Project
service may forward segments to a third party **while listening**. Cancellation
cannot retract uploaded audio. Background voices, noise or music can trigger
false positives; quiet or short speech can be missed. This is not speaker ID.

`app/src/libfvad.wasm` is the unmodified `dist/libfvad.wasm` from npm
`@ozymandiasthegreat/vad@2.0.7` (SHA-256
`3fadafc9c5c1c3117d0178ae631484c6dabc72e0f8742b95c370cd39f46cf171`).
The app ships the [BSD license](../app/public/libfvad-LICENSE.txt) and
[patent grant](../app/public/libfvad-PATENTS.txt). No package JS, CDN, external
model download, new desktop grant or server-side Silero setup is required.

### Desktop control: type or speak

1. Choose an existing private owner Web chat with no pending work, question,
   recovery or scheduled follow-up. Select a model with **image input**, such
   as `deepseek-flash`. Finish changing the chat model before giving a command.
2. Click **Desktop control** above the composer. Check the device shown and
   choose **Enable for this chat**. This is the device of the conversation's
   working directory, **not** necessarily the device displaying the chat.
   Main-local workdirs use Main. A remote workdir requires its exact online
   Child and the Child desktop source grant; there is no Main fallback.
   LayerFS and borrowed sessions aren't supported. The official desktop MCP
   must be installed and the OS must allow screen capture and accessibility.
3. Type a short plain-text instruction such as “Open Calculator and check
   that its window appeared.” No audio setup is required to type. Alternatively,
   click **Start continuous desktop voice control**. Project-local ASR works
   directly. For a configured loopback bridge on Main, check its destination
   and model, then explicitly allow continuous segment uploads. The existing
   route token pins those uploads. A bridge can itself forward audio.
4. Speak a correction while the same desktop request is active. A correction
   replaces outdated intent at the next safe boundary, never an approval or
   a new queued request. Click, typing and shortcut actions require manual
   confirmation; inspect the exact target and contents. Losing window focus
   or receiving a question stops microphone capture, not the desktop action.
   Click the microphone again when ready to listen. Say **stop** / **停止**
   while listening, use **Esc** in the focused chat, or use Stop or **Turn off**.
   These are not OS-global shortcuts. Already dispatched effects cannot be undone.

Each decision uses a fresh primary screen capture, available window/control
names and at most one pre-action comparison frame. These may include other
applications and are sent to the selected model. Do not enable this mode with
sensitive content visible. The conversation retains text, corrections, prompts
for approval and action receipts, not raw observation images or trees as tool
results. Other host logging, MCP, provider and telemetry policies still apply.

The model streams validated action lines, not unrestricted tool calls. Execution
is serial, up to four actions per round and sixteen rounds. The first release
supports launching selected GUI apps, focusing named windows, scrolling,
clicking and typing into named accessible controls, and selected shortcuts.
Windows launches are limited to Calculator, Notepad and Paint; other apps such
as Chrome must already have an open window. There is no arbitrary coordinate
clicking, clipboard access or shell. If the target is not identifiable, switch
to the relevant application or handle the step manually. If an effect is
unknown, inspect the device; interrupted desktop turns are never replayed.

### Realtime Agent (speech to text answers, without desktop control)

In **App settings → Audio input**, enable **Show the Realtime Agent button**
for the Project. In an existing private, ordinary owner Web conversation with
local ASR, click the radio button beside the microphone. This separate opt-in
starts continuous listening and submits recognized speech as **text**, even if
manual auto-send is off. It does not submit staged drafts, files or references.
A new conversation must first be established normally. Speech starting with `/`
is not submitted. Active recovery or an armed follow-up in the ordinary Agent
blocks voice admission. If the chat is busy, speech is not queued as instructions;
repeat it once idle. This is not a wake-word or speaker identification system.

Click the mic-off button or press **Esc** to stop listening and cancel the associated
voice request. An isolated **stop** or **停止** also stops it after recognition;
use the button or Esc for immediate cancellation. Leaving the chat or losing
focus stops capture. Stopping cannot retract text already dispatched. As with
other Project-local transcription, audio goes to **Main**, not necessarily the
microphone device. The selected chat model receives the text and may be remote.

Realtime uses the bundled WebRTC detector with 640 ms pre-roll, a minimum of
200 ms voiced audio, 300 ms end silence, and a 15 s segment cap. Each segment
uses the existing local Project ASR route; this does not keep a model resident.
The Web send contract requires **both** `realtime: true` and `delivery: "realtime"`
so a server predating this mode rejects the delivery instead of running General.
The host restricts it to idle owner chats and uses a separate, single-decision
runtime, not a persistent change to chat settings. It requests thinking disabled
(provider support varies), temperature zero, and at most 2048 output tokens.
Its model input is the latest transcript plus at most six preceding consecutive
voice exchanges (12,000 UTF-16 units total, excluding the fixed instructions).
Durable history is retained. The runtime has no tools, screenshots, desktop
control or synthesized audio. Normal typed messages use the normal Agent.

### Permissions and manual recording

Recording requires browser/OS microphone permission and the existing trusted
desktop capture grant in Electron. Composer gestures reserve a microphone-only,
65-second grant and resume WebAudio in the original event, before the 300 ms hold
threshold; reservation never opens tracks. Electron preload observes the real
trusted microphone-button event or exact focused shortcut matching both the active
button and the validated local preference (modifier keys and
touch pointerdown do not provide Chromium transient activation). The observed
approval expires after one second and is single-use; synthetic events do not
approve capture. The existing Main-frame, exact document/origin, grant expiry and
navigation checks remain enforced. Short holds, conflicting keys, cancellation,
hidden panes and unmount release reservations, including late IPC acknowledgements.
Older desktop hosts retain the strict Start route, not a permission bypass.
The microphone has a muted acquisition state,
the same restrained theme-accent breathing as the composer and a processing spinner. A status strip above
the composer shows acquisition, elapsed recording time, the remote destination
when applicable, and processing without shifting the buttons. Reduced-motion
preference disables breathing and spinning. Empty or Unicode punctuation/whitespace-only ASR results
show a no-speech retry notice and leave the existing draft unchanged, without sending.
Capture now prefers a same-origin bundled AudioWorklet (no inline/blob worklet URL),
with a muted ScriptProcessor fallback for hosts without usable worklets. Real DC-removed
RMS drives the themed microphone halo while the shared nine-second breathing remains.
An intentionally permissive **rough energy gate, not VAD**, requires at least 120 ms
of captured audio and 40 ms of blocks at RMS >= 0.00015 (about -76.5 dBFS). It rejects
near-digital silence, DC/stuck inputs and unusably short gestures; quiet speech-like
signals at RMS around 0.00021 pass. The same gate applies to click, pointer hold and
keyboard recordings before inference/final upload. Initial PCM is buffered until the
gate passes; streaming may then upload to the configured local service while recording.
These low fixed thresholds deliberately prioritize retaining quiet speech over rejecting
noise. They are not adaptive speech classification: background noise/music can pass and
ASR can still hallucinate. Unicode punctuation-only output remains suppressed separately.
For manual recordings, releases while awaiting
permission are remembered and stop capture immediately when acquisition completes.
Capture uses the actual AudioContext rate (not an assumed 16 kHz). A windowed-sinc
low-pass converts to mono 16 kHz PCM16, suppressing downsampling aliases; streaming
conversion retains phase/history across block boundaries. WAV remains the local legacy
final path for new unsaved drafts or a backend without streaming routes (404/501 only,
with an unavailable-streaming notice). Other streaming errors never silently fall back.

For existing logical sessions with local ASR the [stage-1 transport](audio-streaming-backend.md) creates
an authenticated local stream, subscribes with fetch/SSE, waits for `ready`, and uploads
sequential bounded PCM chunks. SenseVoice fixed three-second windows yield accumulated
**provisional snapshots**, not token-real-time text. The status strip preview is visibly distinct
from the draft; partials never mutate it. Stopping runs whole-clip offline correction,
discards the preview and appends only final recognized text to the **current** draft.
Manual edits made during capture/processing are preserved. Final text does not overwrite
or insert the provisional wording. Sending is manual by default. Cancellation,
stream errors or stale revisions never insert partials. No duplex, TTS queue, acoustic
endpointing or barge-in is provided by this stage. Escape, window blur, hidden
page, changing Project/draft, deactivation and unmount discard capture and abort
requests, including pending microphone acquisition.
Ordinary microphone recordings are limited to 60 seconds (the limit cancels, rather than auto-uploading).
The Project endpoint accepts at most 10 MiB and never caller-supplied paths. Local
inference deletes its private temporary WAV; external transcription forwards the
bounded WAV from memory. There is no silent fallback in either direction.

### External transcription and direct send

Open **App settings → Audio input** and select the Project. Review the service
and expand **Change audio setup** for host-side setup commands. After configuring
the service on Main, choose **Refresh audio status**. TTS-only configurations
still need ASR. Ready means configured, not that inference was tested.

Remote ASR shows the destination and model. Even a loopback service may forward
audio to a third party. Clients send recordings to Main, never directly to the
external service. Only after recording stops, Main checks the route snapshot
captured at the start and submits one WAV. External services (including WeType)
do not receive repeated preview uploads or provide provisional results. A live
route change cancels capture; a stale or missing token cannot authorize forwarding.

By default the final text is inserted for editing before sending. **Send final
text automatically in this Project** is a device-local preference scoped to the
Main URL and Project. It applies to local and external ASR across conversations
in that Project. A send glyph marks this mode. With direct send enabled the final
transcript goes through the normal user-message path, without an agent tool call or audio attachment. A busy chat, staged content
(including files or context), slash command or blocked send leaves text for review.
Capture remains disabled for remote workdirs, pending questions and read-only
conversations. A client connecting to Main from another device is not itself a
remote workdir.

Implementation checks use synthetic PCM, mocked capture lifecycle, rendered state
transitions, and authenticated endpoint fixtures. They do not exercise a real
microphone or establish browser/OS capture readiness on a specific installation.

## Project audio settings on the host

Run `node dist/src/index.js project-audio <command> "<absolute Project Home>" [args]`
on the Shadow backend host as its OS user (source checkout: replace
`node dist/src/index.js` with `node --import tsx src/index.ts`). Project Home is
`<backend data directory>/projects/<project-id>`, not the conversation's
working directory. If no backend data directory is set, the configured Agent
workspace is the base directory. Run configuration commands for a Project one
at a time. This is a local operator command, not an agent tool or a Web
API. Use it only with trusted local inputs; configuration can select an executable.
It uses the same Project Audio settings as Composer and does not change the CPP
inventory. For standalone local inference use the `audio-cpp` Skill and inventory.

To register already installed files, run `configure` with one JSON file, e.g.:

```json
{"binary":"/absolute/path/to/audiocpp_cli","task":"asr","family":"sense_asr","path":"/absolute/path/to/model.gguf","backend":"cpu"}
```

For managed installation:

1. `status`: inspect existing CLI/models and selected task routes.
2. `assess` with a JSON file containing: family, backend, platform, arch, downloadBytes; optional
   minimumMemoryBytes only with a published memoryEvidence URL. Shadow measures
   available/total RAM, free disk, CPU count, OS and architecture. Suitable means
   basic evidenced CPU capacity, **not** tested inference. GPU/driver support or
   missing model-specific RAM metadata produce unknown. Unsuitable recommends remote;
   remote routing always requires an explicit selection.
   Do not invent universal RAM thresholds or treat model download size as RAM usage.
3. Obtain approval for source, license and disk use. Resolve trusted published
   SHA-256, sizes and pinned URLs; never fabricate a digest.
4. `install` with a JSON file containing:
   - approved: true (only following approval)
   - binary: {url, sha256, bytes, entry, platform, arch}
   - model: {url, sha256, bytes, family}
   - task: asr or tts; optional backend and options.
   Binary must be an ordinary ZIP containing the exact entry, e.g.
   bin/audiocpp_cli.exe, with adjacent runtime libraries/resources included.
   Download uses the existing bundled aria2 verifier; extraction rejects traversal,
   links, special files, duplicate paths, invalid CRC, unsupported ZIP methods and
   overlarge entries. No shell installers or unverified execution. Model is a single
   GGUF, not a multi-file Python package. New runtime/model paths use the shared
   OS-user tool directory described below; Project configuration stays separate.
5. Shadow probes the CLI loader catalog before model download, verifies the weight
   artifact and model-specific help, then configures the local task/route automatically.
   Config is written only after successful probes. Failed downloads/probes may leave
   verified cache files but do not register the new model. Reruns use the same managed
   paths and verified download cache. Published version directories are immutable:
   reruns verify the installation manifest and file hashes, then probe while holding
   the install lock, without re-extracting or deleting the existing installation.
   Missing manifests, incomplete files or integrity mismatches fail explicitly for
   manual inspection, never automatic repair. Help/catalog is not an inference probe.
6. Test a consented sample with `transcribe <Project Home> <input.wav>` or
   `speak <Project Home> <text-file> <new-output.wav>` before claiming working inference.
   `status.inferenceVerified` is deliberately false: configuration is not acceptance.

ZIP only, maximum compressed archive 512 MiB, single extracted entry 512 MiB and
aggregate extracted data 2 GiB. Self-contained CPU packages are the simplest route.
Releases requiring separate CUDA runtime archives are not supported by the one-ZIP
setup action; use the skill's explicit verified import workflow instead. No install
occurs on Shadow startup. Model downloads may be large and remain approval-gated.

### SenseVoice

SenseVoice-Small Q8 family is `sense_asr`, package `sensevoice_small_q8`, file
`sensevoice-small-q8-audiocpp-v1.gguf`, repo
`FunAudioLLM/SenseVoiceSmall-GGUF-audiocpp`. Model spec evidence revision is
`5c3fcfe748a8714216bc135476d5863084fddb72`. A revision is **not** a SHA-256 weight
digest. Resolve pinned artifact metadata and license first. Not every CLI release
has this family; setup validates the selected CLI catalog.

For the v0.9.1 Windows x64 CPU-portable release, the CLI ZIP entry is
`audiocpp_cli.exe` at the archive root. SenseVoice's default automatic chunking
requires a separate Silero VAD model directory which this package does not supply.
For a short, presegmented WAV, pass setup `options: ["--audio-chunk-mode", "none"]`
to avoid that extra dependency. Do not claim automatic VAD/long-audio readiness
from a short unchunked inference test.

## Optional ASR bridge: install, verify and switch back

A bridge is a separately installed service, not a Shadow dependency. Use this
checklist when helping someone add a provider or recover a missing one:

1. Identify the Project, Main host OS/architecture, and the user's preferred
   provider. Inspect the existing ASR selection first. Keep its configuration
   file or original setup command for rollback; do not replace a working route
   just to probe another. A loopback bridge can still upload speech to the cloud.
2. Check whether the service is already running at its documented address. If
   missing, use the provider's supported installation instructions for that host.
   Verify the publisher, version, license and available checksum before installing.
   Ask before installing a persistent service, enabling billing or forwarding audio.
   If the provider already exposes the API below, skip the extra bridge entirely.
3. Start the bridge on a free loopback port per its documentation. Check its
   documented health endpoint if available. Test the actual model **before**
   switching: for a local, keyless bridge, use the example below with its own port,
   model ID and a consented synthetic WAV (mono PCM16, 16 kHz). Expect a successful
   JSON response with `text` matching the spoken phrase, not merely HTTP 200.

   ```sh
   curl --fail --max-time 60 -F 'model=MODEL_ID' -F 'file=@test.wav' http://127.0.0.1:8000/v1/audio/transcriptions
   ```

4. Follow **Remote API** below, then refresh **App settings → Audio input**.
   Verify a short manual recording in the draft before enabling continuous dictation.
   Report the selected destination, whether audio leaves the host, and what was tested.
5. If the service disappears after reboot, check its process and documented startup
   procedure on Main. Do not silently reinstall it, redirect recordings, or change
   providers. To revert, rerun `configure-remote` with the saved offline bridge JSON
   or the previous local setup command, refresh and retest before retiring the bridge.

## Remote API

`configure-remote` takes a JSON file with `task` (ASR: `asr`, TTS: `tts`) and
`remote` (`baseUrl`, `model`, optional `apiKeyEnv` and `voice`). Explicitly
select an OpenAI-compatible `/v1` base URL; HTTPS required except loopback HTTP.
`apiKeyEnv` references an existing host secret environment variable; never place
keys in chat or settings files. New credential provisioning remains host-side; this
iteration does not introduce a secure credential input form. A localhost API may
need no key. Configuration makes no network request and proves no remote readiness.

For example, run an independently installed compatible service on Main (Windows,
macOS or Linux), and save the following as `asr.json`, substituting the service's
actual base URL and model name. No `audio.cpp` binary or local weights are needed.

```json
{"task":"asr","remote":{"baseUrl":"http://127.0.0.1:8000/v1","model":"wetype"}}
```

```sh
node dist/src/index.js project-audio configure-remote "<absolute Project Home>" asr.json
node dist/src/index.js project-audio transcribe "<absolute Project Home>" "<approved test WAV>"
```

The second command sends the sample to the selected service. Verify that the
response has a nonempty `text` string before using the microphone. Shadow does not
install, launch or supervise the HTTP provider. `127.0.0.1` means Main, not the
recording client. Keep private endpoints on loopback or use authenticated HTTPS.

`transcribe` posts multipart model/file to `/audio/transcriptions` (25 MiB input
limit); `speak` posts to `/audio/speech` requesting WAV and default voice alloy.
Responses are bounded; errors suppress provider body/transport diagnostics to avoid
secret leakage. Redirects are rejected to prevent credential forwarding. There is
no local/remote fallback. Consent to the selected destination is required before
sending audio/text. Local configure/setup selects local for that task, and remote
configure selects remote. Existing `.audio-cpp.json` v1 configs remain readable.

## Verification boundaries

Focused setup tests use synthetic ZIP/GGUF data, a mock downloader/CLI and mocked
HTTP responses. They exercise verification/extraction, registration,
route selection, idempotent config and failure behavior, **not** real model inference.
The Electron `final voice transcript` case in `app/src/composer-rendered_test.ts`
uses synthetic PCM and a loopback ASR stub. It exercises the microphone controls,
Project HTTP routes, one multipart upload per recording, editable preview, the Project preference,
text-only chat submission, staged-content guards, an unaddressed first draft,
first-message submission, and two consecutive dictation segments before changing
Project. It stops at the chat request or first-message event; no real microphone,
third-party ASR service or LLM is used.

### Live source-service acceptance (2026-10-12)

Approved official downloads were verified and installed outside the repository in
Project Home by the actual `AudioCppService.setup` implementation, using its real
bundled aria2 downloader, ZIP extractor and CLI probes (no downloader/CLI mocks):

- audio.cpp v0.9.1 Windows x64 CPU-portable ZIP: 26,951,312 bytes;
  SHA-256 `2fccc73dc97af84da1e81c3af545fa619348a46d023ea7d927ba80bc8680d2a0`
  from GitHub release API; root entry `audiocpp_cli.exe`.
- SenseVoice Q8 GGUF at the pinned HF revision above: 254,211,200 bytes;
  SHA-256 `4dedf169f625437fb336f2959674f399819729a765e184128c0e25a6e16ff0ec`
  from the official HF model API's LFS metadata; model card license Apache-2.0.
- Actual loader catalog reported `sense_asr` ASR support. Setup registered CPU ASR
  and the local route. Rerun reused verified artifacts successfully.
- Consented public LibriSpeech fixture `6930-75918-0000` (OpenSLR SLR12,
  CC BY 4.0), from upstream audio.cpp commit
  `cf124a67cc55d8f65a9a15eec69edbff0fb212c8`, 3.505 s, 16 kHz mono,
  112,204 bytes; SHA-256
  `103c3f15eb3715ebc6243d142244128a3ac39b6bfae315baa6b8dc4a8be14aa8`.
  Local `AudioCppService.transcribe` returned
  `Concord returned to its place amidst the tents.` in approximately 1.13 s,
  matching the published reference after case/punctuation normalization.

The first inference with default options failed explicitly because the Silero VAD
model path was absent. Repeating setup with the short-sample options above resolved
that failure without downloading another model or hiding the error.

This validates real source-service setup/inference, not microphone capture or
browser chooser acceptance. `status.inferenceVerified` remains false by design.
TTS, automatic VAD and long recordings were not tested in this live check.

## Device-local shared runtime and model storage

Reuse configured absolute paths and existing HF/ModelScope/ComfyUI caches first;
never move an existing installation or redownload merely to normalize its layout.
For new files, the default is the executing device's OS-user data directory,
without a Shadow parent:

- Windows: `%LOCALAPPDATA%/audio.cpp` (resolve LOCALAPPDATA on that device).
- macOS: `~/Library/Application Support/audio.cpp` (resolve that device's home).
- Linux: `${XDG_DATA_HOME:-~/.local/share}/audio.cpp` (absolute XDG_DATA_HOME only).

Use `versions/<version-arch-backend>/` for binaries and adjacent libraries,
`models/` for new weights. Audio's managed setup uses the pinned binary SHA-256
as version identity and keeps verified legacy Project download caches in place.
Files are shared across Projects/sessions only for the same OS user on the same
device; Project configuration, license acknowledgement and execution permissions
remain separate. A discovered file is not permission to run it. Configured binary
paths take priority, then the host CLI environment override, then PATH, then
bounded shared-directory discovery (direct/bin or one unambiguous versions entry).
Multiple versions require explicit configuration; discovery never probes them.
Do not guess usernames, resolve remote paths on Main, or fall back from a remote
executor to Main. Project audio uses the backend host; do not use it as a remote workspace fallback.

Runtime binaries and reusable model weights are dependencies, **not finished
Documents/workspace deliverables**. Do not put new dependencies under Documents,
a workspace, Project Home or session storage by applying deliverable rules.
Generated user-facing media/files still follow the requested output destination.
Downloads/installations always require source, disk and license approval; this
storage policy does not itself authorize downloading, installing or execution.
