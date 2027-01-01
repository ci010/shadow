# Documentation

Start with the [project README](../README.md) for installation and commands,
[Using Shadow](using-shadow.md) for everyday operation, and the
[contributor guide](../AGENTS.md) for repository conventions.

## Using Shadow

- [Projects, folders and conversations](using-shadow.md)
- [Messaging channels](channels.md), [WeChat delivery](wechat-delivery.md),
- [Tools, skills and automations](tools-and-automations.md)
- [Client presence and unattended Ask](presence-and-unattended-ask.md)
- [Project channel message stream](channel-stream.md)
- [Project conventions and shared Work](project-conventions.md)
- [GitHub collaboration](github.md)
- [Provider instances and multiple accounts](provider-instances.md)
- [DeepSeek Account browser authorization](deepseek-account.md)
- [Provider cost estimates](provider-cost.md) and [Project usage and recall](project-usage.md)
- [Quick Actions](quick-actions.md)
- [Directory BOTs](bots.md), [external input routing](input-routing.md)
- [Project Micro Apps](microapps.md)
- [glTF Viewer and file-based Three.js Playground](three-playground.md)
- [OTIO file-subpath reading](otio-file-vfs.md), [Agent video editing and export](video-editing.md), and [composition effects/transitions](otio-effects.md)
- [Inline visual answers](inline-visual-answers.md)
- [Desktop MCP use](computer-use.md)
- [Audio setup](audio-setup.md)
- [Mobile client](mobile.md)
- [LAN Inbox: passive messages and files between Shadow hosts](inbox.md)
- [A2A text integration](a2a.md)

## Architecture and contracts

- [Local development and troubleshooting](development.md)
- [Localization development](localization.md)
- [Architecture and implementation boundaries](architecture.md)
- [Devices, Folders and session execution](execution-model.md)
- [Encrypted Iroh device setup, legacy upgrade, private relay and verification](iroh.md)
- [File and recursive directory copy between Workspaces](workspace-copy.md)
- [Visual design system](../DESIGN.md)
- [File spaces](file-spaces.md) and [media attachments](media-attachments.md)
- [Session references](session-references.md), [proxy sessions](session-proxy.md),
  [context usage](session-context-usage.md), and [task review lifecycle](task-review-lifecycle.md)
- [Shared live transport](realtime-protocol.md), [Work/maintenance snapshot deltas](live-snapshot-transport.md), [resource stores](resource-stores.md), and [frontend I/O](io.md)
- [Audio streaming backend](audio-streaming-backend.md)
- [Image input optimization](image-input-optimization.md)
- [Provider Flash support](providers-flash.md)
- [Unified Workflows and recovery](workflows.md), [external Signal Sources](signal-source-providers.md)
- [Fresh automation state persistence](fresh-automation-state.md) and [cold conversation storage](session-archive-storage.md)
- [Offline JSONL conversation export to SQLite](session-sqlite-export.md)
- [In-context reflection and Dreaming](context-reflection.md): admission, controls, recovery, receipts and metrics
- Historical design: [Self-reflection: understanding, methods and evaluation](self-reflection-learning.md), including the what/why/how split, provisional goal hypotheses and clean-slate experiment boundaries
- Historical reference: [Learning finish and retry recovery](learning-finish-boundary.md)
- Historical reference: [Encapsulation candidates and acceptance](encapsulation-automation.md), including the [tested script-tool draft](encapsulation-tool-handoff.md)

## Operations and verification

- [Session diagnosis](diagnostics.md), [handoff recovery](handoff-recovery.md),
  and [session retirement](session-retirement.md)
- [Offline channel session identity migration](channel-session-migration.md) (reviewed mappings, backup and reference-scope limitations)
- [Startup profiling](startup-profiling.md)
- [Desktop release verification](release.md) and [desktop bundling](desktop-bundling.md)
- [Two-device Electron pairing](desktop-pairing.md) and [desktop Main / Child profiles](desktop-roles.md)
- [Live event-wait acceptance](event-wait-acceptance.md)

## Scope

The backend uses Node.js and pnpm, with a Vue application and an Electron host.
Multi-device infrastructure remains **work in progress**: implemented slices,
fixture coverage and historical live runs do not establish full remote-tool
parity or release readiness. See the architecture and individual verification
boundaries before relying on a feature.

Source defines implementation behavior; package manifests define commands.
Documentation is not a security assessment or compatibility certification.
Superseded implementation plans and workstream checkpoints are available in Git
history, rather than maintained alongside current instructions.

Runtime prompts under `src/agent/types/builtin/`, `src/agent/context/`,
`src/sessions/handoff/` and `src/skills/builtin/` are agent inputs, not contributor
documentation. Editing them changes runtime behavior.

- [Git and GitHub agent workflow](git-github.md): bundled safegit commit/push policy, platform limitations and optional gh setup.
