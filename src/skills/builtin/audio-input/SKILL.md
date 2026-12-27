---
name: audio-input
description: "Set up Shadow microphone input, continuous dictation (VAD), push-to-talk and optional ASR bridges (WeType, local audio.cpp or online transcription). 语音输入、连续听写、微信输入法桥接与转写排障。"
metadata:
  category: tools
---

# Shadow audio input

Use this for the chat composer, not for transcribing an attachment. No checkout or source documentation is needed. A bridge is an optional external service, not a required Shadow plugin. Do not install, start, switch or upload just to inspect the setup.

## First try the existing route

1. In App settings → Audio input select the Project and refresh. Note the target and model. Configured does not mean reachable. `127.0.0.1` is the **Main backend host**, not necessarily the microphone device. A loopback bridge may forward speech to the cloud. Confirm the destination with the user before sending audio.
2. Switch off automatic sending for a manual test. In an active chat click the microphone, speak, then click again. Expected: editable draft. Hold the configured shortcut (default Ctrl+Shift) for 300 ms to talk; release to transcribe. To use Mouse 4/5 choose Record shortcut and press and release the side button. If Desktop rejects the gesture after updating, fully quit and restart Desktop, not just the web view. Check browser and OS microphone permission.
3. Hands-free segmentation: enable **Show the continuous dictation button**, return to chat and click the waveform once. Speak two phrases separated by about a second, then stop. Expect each result appended to the draft, never auto-sent. Local WebRTC VAD needs no extra download. Listening has no time limit in the current foreground chat. Click the square to finish; pauses of 700 ms or 20 s of continuous speech end a segment, not the session. Ordinary microphone recordings still have a 60 s limit. Escape discards pending work; losing focus or switching chats ends listening. VAD detects speech, not speaker identity. It does not replace an ASR provider.

## Add or restore a provider on Main

- Identify the actual Main machine, OS, architecture, Project ID and existing route. Work only with authorized Main access. If only a client/Child is available, give the Main operator the steps instead. Keep the previous provider's setup inputs for rollback. Do not edit internal state files or assume a service is installed.
- For a local CLI and weights, consult `v:skills/audio-cpp` for verified installation. Its inventory alone does not configure the composer. For an existing compatible API no additional runtime is needed. Otherwise select a supported bridge for the intended provider, check publisher, platform, release digest and license, and follow its verified installation instructions. Get approval for downloads, persistence, cloud processing and charges as applicable. Run privately on loopback or authenticated HTTPS. Do not expose an unauthenticated listener. Never ask for secrets in chat.
- Test the documented health endpoint if available. Before switching, use an approved synthetic mono 16 kHz PCM16 WAV to verify the model. Example for a **keyless loopback** service (replace the port and model; on Windows use `curl.exe`):

```sh
curl --fail --max-time 60 -F 'model=MODEL_ID' -F 'file=@test.wav' http://127.0.0.1:8000/v1/audio/transcriptions
```

Require JSON `text` matching the sample, not merely HTTP 200. File limit 25 MiB. A missing `/models` route alone is not proof of failure. A WeType offline-only bridge cannot become online by renaming the model. Do not silently redirect audio to another service.

## Connect the composer

`project-audio` is a host operator CLI, not a chat tool. Use the installed Main backend entry with its supported Node runtime. For packaged Desktop the entry is under the installation's resource directory at `backend/dist/src/index.js`. Verify the actual paths first. `PROJECT_HOME` is the existing absolute Main data directory's `projects/<project-id>` folder, not the working folder. If the host entry or runtime isn't available, stop and ask the Main operator for the supported launcher. Run one command at a time as the host user.

```sh
node "BACKEND_ENTRY" project-audio status "PROJECT_HOME"
```

For a bridge, prepare a temporary `asr.json` containing the tested `/v1` base URL and actual model ID. For authenticated APIs add `apiKeyEnv` inside `remote` naming an existing environment variable available to the backend, never the secret. HTTP is loopback only.

```json
{"task":"asr","remote":{"baseUrl":"http://127.0.0.1:8000/v1","model":"MODEL_ID"}}
```

```sh
node "BACKEND_ENTRY" project-audio configure-remote "PROJECT_HOME" "asr.json"
```

Alternatively, for installed local audio.cpp use `configure` instead of `configure-remote` with a verified CLI, supported family and model, for example:

```json
{"task":"asr","binary":"/absolute/path/to/audiocpp_cli","family":"sense_asr","path":"/absolute/path/to/model.gguf","backend":"cpu","options":["--audio-chunk-mode","none"]}
```

Finally run `node "BACKEND_ENTRY" project-audio transcribe "PROJECT_HOME" "test.wav"` with the approved sample, refresh Audio input and repeat the draft test. Report separately what was configured and what was verified. If unavailable after reboot, check the provider's own documented startup procedure. Restore the previous route using its saved setup inputs and the matching configure command before retiring a bridge. Never auto-install or silently fall back.
