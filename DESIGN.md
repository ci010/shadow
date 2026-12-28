---
name: "Shadow — Quiet Workbench"
description: "A quiet, square-edged workbench with neutral reading surfaces and purposeful state color."
colors:
  light-bg: "#f3f3f3"
  light-bg-soft: "#f7f7f7"
  light-bg-card: "#ffffff"
  light-bg-muted: "#ededed"
  light-bg-input: "#ffffff"
  light-bg-code: "#202020"
  light-bg-code-inline: "#ededed"
  light-border: "#dedede"
  light-border-hover: "#a3a3a3"
  light-border-soft: "#e7e7e7"
  light-control-border: "#858585"
  light-scrollbar-thumb: "#858585"
  light-scrollbar-thumb-hover: "#626262"
  light-text: "#242424"
  light-text-body: "#404040"
  light-text-secondary: "#525252"
  light-text-muted: "#626262"
  light-text-faint: "#686868"
  light-text-on-dark: "#e7e7e7"
  light-text-on-primary: "#ffffff"
  light-primary: "#245bc1"
  light-primary-hover: "#1e4c9f"
  light-primary-bg: "#245bc1"
  light-primary-bg-hover: "#1e4c9f"
  light-blue: "#245bc1"
  light-selection-bg: "#eaf1ff"
  light-selection-border: "#a8bfeb"
  light-success: "#267047"
  light-success-bg: "#edf6ef"
  light-error: "#b33e3e"
  light-error-bg: "#fbeeee"
  light-warn: "#895b16"
  light-warn-bg: "#faf1dd"
  light-info: "#245bc1"
  light-info-bg: "#eaf1ff"
  light-amber: "#895b16"
  light-grid-dot: "#dcdcdc"
  light-shadow: "rgba(0, 0, 0, 0.14)"
  light-shadow-soft: "rgba(0, 0, 0, 0.06)"
  light-shadow-softer: "rgba(0, 0, 0, 0.05)"
  light-frosted: "rgba(255, 255, 255, 0.7)"
  light-git-added: "#1a7f37"
  light-git-modified: "#8a6500"
  light-git-deleted: "#c72e39"
  light-git-renamed: "#0969da"
  light-diff-added: "#15803d"
  dark-bg: "#141414"
  dark-bg-soft: "#1a1a1a"
  dark-bg-card: "#202020"
  dark-bg-muted: "#292929"
  dark-bg-input: "#202020"
  dark-bg-code: "#141414"
  dark-bg-code-inline: "#292929"
  dark-border: "#353535"
  dark-border-hover: "#626262"
  dark-border-soft: "#2b2b2b"
  dark-control-border: "#808080"
  dark-scrollbar-thumb: "#808080"
  dark-scrollbar-thumb-hover: "#a0a0a0"
  dark-text: "#e7e7e7"
  dark-text-body: "#d4d4d4"
  dark-text-secondary: "#b3b3b3"
  dark-text-muted: "#a0a0a0"
  dark-text-faint: "#969696"
  dark-text-on-dark: "#e7e7e7"
  dark-text-on-primary: "#ffffff"
  dark-primary: "#8bb7ff"
  dark-primary-hover: "#b5d0ff"
  dark-primary-bg: "#315fa8"
  dark-primary-bg-hover: "#396cbb"
  dark-blue: "#8bb7ff"
  dark-selection-bg: "#25334a"
  dark-selection-border: "#456391"
  dark-success: "#8dcca3"
  dark-success-bg: "#21362a"
  dark-error: "#ef9b9b"
  dark-error-bg: "#402729"
  dark-warn: "#e4ba70"
  dark-warn-bg: "#382d1c"
  dark-info: "#8bb7ff"
  dark-info-bg: "#25334a"
  dark-amber: "#e4ba70"
  dark-grid-dot: "#252525"
  dark-shadow: "rgba(0, 0, 0, 0.4)"
  dark-shadow-soft: "rgba(0, 0, 0, 0.2)"
  dark-shadow-softer: "rgba(0, 0, 0, 0.15)"
  dark-frosted: "rgba(20, 20, 20, 0.7)"
  dark-git-added: "#73c991"
  dark-git-modified: "#d9b778"
  dark-git-deleted: "#f48771"
  dark-git-renamed: "#75beff"
  dark-diff-added: "#4ade80"
typography:
  draft-title:
    fontFamily: "Inter, system-ui, sans-serif"
    fontSize: "clamp(19px, 2vw, 26px)"
    fontWeight: 500
    letterSpacing: "-.025em"
  project-title:
    fontFamily: "Inter, system-ui, sans-serif"
    fontSize: "15px"
    fontWeight: 600
    lineHeight: "20px"
  navigation:
    fontFamily: "Inter, system-ui, sans-serif"
    fontSize: "13px"
    lineHeight: "20px"
  button:
    fontFamily: "Inter, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 500
    lineHeight: 1.4
  conversation:
    fontFamily: "Inter, system-ui, sans-serif"
    fontSize: "0.8rem"
    lineHeight: 1.5
  composer:
    fontFamily: "Inter, system-ui, sans-serif"
    fontSize: "14px"
    lineHeight: 1.6
  mobile-input:
    fontFamily: "Inter, system-ui, sans-serif"
    fontSize: "16px"
    lineHeight: 1.5
  mobile-title:
    fontFamily: "Inter, system-ui, sans-serif"
    fontSize: "15px"
    fontWeight: 600
    lineHeight: 1.5
  offline-title:
    fontFamily: "system-ui, sans-serif"
    fontSize: "24px"
    fontWeight: 600
    lineHeight: 1.6
  activity:
    fontFamily: "Inter, system-ui, sans-serif"
    fontSize: "12px"
    lineHeight: 1.5
  tool-payload:
    fontFamily: "IBM Plex Mono, ui-monospace, monospace"
    fontSize: "12px"
    lineHeight: 1.6
rounded:
  sm: "0px"
  control: "0px"
  surface: "0px"
  overlay: "0px"
  pill: "0px"
  circle: "0px"
spacing:
  sidebar-row-height: "32px"
  sidebar-project-height: "32px"
  sidebar-project-gap: "2px"
  sidebar-project-expanded-gap: "8px"
  sidebar-gutter: "8px"
  sidebar-row-inset: "4px"
  sidebar-indent: "16px"
  sidebar-disclosure: "20px"
  sidebar-icon-gap: "8px"
  sidebar-heading-gap: "4px"
  sidebar-group-gap: "12px"
  sidebar-section-gap: "16px"
  sidebar-action-size: "28px"
components:
  button-primary:
    backgroundColor: "{colors.light-primary-bg}"
    textColor: "{colors.light-text-on-primary}"
    typography: "{typography.button}"
    rounded: "{rounded.control}"
    padding: "7px 14px"
  button-primary-hover:
    backgroundColor: "{colors.light-primary-bg-hover}"
  button-primary-dark:
    backgroundColor: "{colors.dark-primary-bg}"
    textColor: "{colors.dark-text-on-primary}"
  button-primary-dark-hover:
    backgroundColor: "{colors.dark-primary-bg-hover}"
  button-secondary:
    backgroundColor: "{colors.light-bg-card}"
    textColor: "{colors.light-text}"
    typography: "{typography.button}"
    rounded: "{rounded.control}"
    padding: "7px 14px"
  button-ghost:
    backgroundColor: "transparent"
    typography: "{typography.button}"
    rounded: "{rounded.control}"
    padding: "7px 14px"
  composer:
    typography: "{typography.composer}"
    rounded: "{rounded.overlay}"
    padding: "12px 12px 9px"
  mobile-header:
    backgroundColor: "{colors.light-bg-card}"
    typography: "{typography.mobile-title}"
    rounded: "{rounded.control}"
  navigation-selected:
    backgroundColor: "transparent"
    textColor: "{colors.light-primary}"
    typography: "{typography.navigation}"
    rounded: "{rounded.control}"
  context-chip:
    rounded: "{rounded.control}"
    padding: "4px 5px 4px 8px"
  conversation-card:
    typography: "{typography.conversation}"
    rounded: "{rounded.surface}"
    padding: "0.5rem 0.75rem"
  message-action:
    rounded: "{rounded.surface}"
    padding: "12px"
  session-activity:
    typography: "{typography.activity}"
---

# Design System: Shadow

## Overview

**Creative North Star: "Quiet Workbench / 安静的工作台"**

Keep the existing workbench layout and square-edged controls. Paper in light mode and graphite in dark mode create a restrained, neutral setting for reading conversations, inspecting work, and choosing the next action. Hierarchy comes from spacing, clear text, and small changes in surface tone, not a collection of colored panels.

Color has a job: blue identifies interaction, selection, and information needing attention; green communicates success, connection, or completion; amber requests human attention or warns; red identifies failure or destructive action. Routine thinking, tool execution, idle state, trace information, and peer origin remain neutral. Controls are precise and restrained rather than ornamental.

**Key Characteristics:**
- Neutral reading surfaces with clear, grayscale text.
- Square corners and compact, grouped navigation.
- Flat conversation cards; structural shadows for overlays.
- Semantic color for meaningful state, not sender identity.

This is normative guidance for the unified workbench palette, grounded in `app/src/styles.css`, `app/unocss.config.ts`, and the components named below. It is not a claim that every graph category, syntax token, legacy opacity utility, or screen has been redesigned. Browser verification and accessibility review remain separate from this document.

## Colors

### Primary

**Workbench blue** is the single interactive color family, with separate readable ink and filled-control roles. Use `--c-primary` for links and selected-action text, `--c-primary-hover` for its hover treatment, and `--c-blue` for focus and interaction indicators. Use `--c-primary-bg` and `--c-primary-bg-hover` behind `--c-text-on-primary`; do not put white text on the lighter dark-mode link ink. Selection uses `--c-selection-bg` and, where needed, `--c-selection-border`. Informational emphasis uses `--c-info` with `--c-info-bg`, not a second accent family.

### Neutral

**Paper and graphite** form the canvas (`--c-bg`), supporting surface (`--c-bg-soft`), card (`--c-bg-card`), muted/hover surface (`--c-bg-muted`), and input (`--c-bg-input`). Cards have greater luminance than the canvas in both themes; this does not imply a monotonic elevation scale across every surface token.

**Reading ink** is `--c-text`; body copy uses `--c-text-body`; secondary labels use `--c-text-secondary`; metadata uses `--c-text-muted` or `--c-text-faint`. Faint is a readable text role, not permission to make essential information nearly invisible. `--c-text-on-dark` belongs on dark content surfaces, not arbitrary light backgrounds. Code surfaces use `--c-bg-code` and `--c-bg-code-inline`; syntax highlighting is a separate domain. Markdown fences follow the app theme: `--c-bg-soft` and `--c-text` provide the plain code surface, while syntax tokens switch between GitHub light and dark palettes. This applies to highlighted and unlabelled fences alike; the separate `--c-bg-code` token remains available for dark log/detail surfaces. File-viewer and tool-payload highlighting retain their own dual-theme surface pairing.

Use `--c-border` for structural separation and the composer's quiet resting edge, `--c-border-soft` for quiet card edges, and `--c-border-hover` for stronger neutral edges. `--c-control-border` supplies stronger boundaries for compact fields such as rename and model search. Scrollbar thumb and hover tokens are separate from divider tokens. The retained dot grid uses `--c-grid-dot` with visible but subdued contrast against the canvas.

### Semantic state and domain color

| Role | Foreground / background | Meaning |
| --- | --- | --- |
| Success green | `--c-success` / `--c-success-bg` | Successful, connected, completed |
| Attention amber | `--c-warn` / `--c-warn-bg` | Human reply required, warning |
| Failure red | `--c-error` / `--c-error-bg` | Failed or destructive |
| Information blue | `--c-info` / `--c-info-bg` | Information that merits attention |

`--c-amber` currently matches warning ink. Git additions, modifications, deletions, renames, and diff additions retain their dedicated `--c-git-*` and `--c-diff-added` roles; they are not substitutes for UI execution status. Existing purple, indigo, teal, gradient, graph-category, and syntax palettes remain outside this unification. Do not spread those palettes into ordinary tool labels or peer-origin indicators, or silently collapse data categories into semantic status.

### Token mapping and contrast boundary

Frontmatter keys use `light-` / `dark-` followed by the CSS token suffix: for example, `light-text-secondary` records `:root`'s `--c-text-secondary`, and `dark-text-secondary` records its `.dark` override. Use CSS variables in implementation and examples; the frontmatter is the portable, normative snapshot, not a second runtime stylesheet. Unqualified component color references describe the light variant; dark variants and live examples resolve the corresponding theme variables.

The chat aliases are role mappings, not new color primitives:

| Alias | Target | Consumers |
| --- | --- | --- |
| `--c-chat-user-bg` | `var(--c-bg-muted)` | Outgoing user bubbles |
| `--c-chat-assistant-bg` | `var(--c-bg-card)` | Assistant bubbles |
| `--c-chat-action-bg` | `var(--c-bg-soft)` | Message actions, execution cards, reasoning |
| `--c-chat-border` | `var(--c-border-soft)` | Conversation card edges |

Dark mode inherits these aliases so they resolve against dark surfaces. `--c-ink` is the raw RGB channel triplet used by UnoCSS opacity utilities; it follows `--c-text`, but an opacity utility does not inherit the opaque token's contrast guarantee.

`app/src/color-design_test.ts` checks both themes: normal text tokens at least (4.5:1) against all five normal surfaces; interaction blue at least (3:1); primary ink at least (4.5:1) on normal and selected surfaces; filled primary labels at least (4.5:1); semantic ink at least (4.5:1) on its own badge and normal surfaces; the compact-field `--c-control-border` token at least (3:1). The composer's intentionally subtle resting border is not covered by that boundary threshold; it retains readable placeholder text and a stronger blue focus state. Decorative dots stay between (1.15:1) and (1.4:1) against the canvas. Empty-state decoration and disabled treatments are outside these text-pair assertions. These are focused token/role checks, not all-app WCAG certification.

**The Color Has a Job Rule.** Routine activity and identity stay neutral; semantic color must describe an action, selection, or meaningful state.

## Typography

Inter with system sans-serif fallback is the UI family. The global monospace stack is `'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace`; tool payloads use the shorter IBM Plex Mono / UI monospace stack recorded above.

There is no newly imposed modular type scale. The frontmatter records actual component roles: the draft heading, project heading, navigation, shared buttons, conversation text, composer, activity labels, and tool payloads. The draft heading is (500 weight) with negative tracking; project headings are (600 weight). Navigation is (13px / 20px), conversation bubbles are (0.8rem / 1.5), and the composer is (14px / 1.6). Activity is (12px / 1.5); payloads are (12px / 1.6) monospace. Do not turn these observations into a fabricated global display hierarchy.

Keep the shared UnoCSS typography preset's prose measure (65ch). A specialized full-width preview may opt out locally; do not widen every Markdown surface. Long paths, identifiers, and payloads must wrap or scroll in their intended containers rather than stretching the workbench.

**The Readable Metadata Rule.** Reduce visual emphasis with neutral hierarchy and placement before adding opacity to text.

## Layout

Preserve the existing pane-based layout. `ProjectsWorkspace.vue` defaults the resizable project sidebar to (270px); its New conversation action is (40px) on desktop and (44px) on narrow or coarse-pointer layouts, and its compact toolbar is (44px). The floating sidebar stays within the available width minus (40px). These are source-backed component measurements, not a universal grid.

Sidebar tokens define a grouped rhythm:

| Measurement | Desktop | Narrow / coarse pointer |
| --- | --- | --- |
| Row minimum height | 32px | 44px |
| Project heading minimum height | 32px | 44px |
| Action size | 28px | 44px |
| Outer gutter / row inset | 8px / 4px | Same tokens |
| Indent / disclosure column | 16px / 20px | Same tokens |
| Icon gap / heading gap | 8px / 4px | Same tokens |
| Group gap / section gap | 12px / 16px | Same tokens |

The shared breakpoint is `max-width: 700px`; sidebar density and shared button targets also respond to `pointer: coarse`. Folders map their tree variables to these sidebar tokens. Generic `TreeRow.vue` retains local fallbacks (34px row, 6px inset, 12px indent); do not confuse those fallbacks with sidebar overrides.

Place **Go to session** first as a quiet search action, followed by one full-width, square-edged **New conversation** button. Align both icons with the Attention and Projects headings. Separate this action area from the scrollable sections with a full section gap. Do not repeat that row inside each Project. Start a global draft in a workbench tab with the same heading, `ReferenceComposer` and attachments as a Project draft. Show every Project above the editor in one horizontally scrollable row of equal-width cards (80px minimum). Keep the original catalog order when selecting or clearing a Project. Keep the heading, Project row and editor anchored independently of the optional Workspace list. Let the list scroll within the remaining pane height below the editor, with outer scrolling on short screens. Keep the model selector in the composer toolbar, available even before a destination is chosen. Enter sends to an explicit or sole Project; otherwise show the inline Project menu, let the user type to filter, move with arrow keys, and confirm with Enter. Escape returns to the message. Do not inherit the active tab's folder or show a placeholder chip for conversations without a folder. Retain the Project header’s **+** menu and folder-specific new-chat actions in folder view. Project creation belongs beside the Projects heading; deletion belongs in General settings.

**Attention** opens personal Home, a vertically scrolling document. Keep one contiguous chapter per Project. Let the first passage lead; short adjacent chapters may share a row. Compose ordinary Markdown, inline conversation references, notes, step sequences and status from the owning Project only. Small rotations belong only to static margin stickers, never to body text or the input. Keep reading anchors across live updates. Show actual pending questions separately from blocked notes. The top input opens a new draft; inline follow-up stages text for a cited conversation. Selecting a title opens a 340px source inspector (full pane below 740px); expanded reading stays in the same document.

The Agent type browser separates definition browsing from runtime inspection. A compact searchable navigation list groups Built-in and Workspace definitions with quiet mode labels and neutral selection. The selected definition owns one shared heading and Overview / Tools / System prompt tabs. Overview shows only metadata actually exposed by the catalog; do not infer spawning permissions or prompt inclusion flags from missing fields. Preview channel, raw/read format and copy actions belong to the inspection views. Tools use native disclosures without nested cards; prompts share the existing sanitized renderer and preserve exact raw text for inspection and copying. A stale preview always names its original role and channel. The browser fills its workbench pane, with one scroller per column and a list-to-detail transition below (700px) of available component width, not a viewport-height calculation. Knowledge uses the same detail view for `AGENT.md` and the root `BOT.md`, including the tab keyboard controls, Tools and System prompt views, and the original Markdown viewer. Bot details retain their deployed, read-only status and inspect a subscribed binding rather than an Agent preview channel. Other Bot Markdown files remain ordinary document views.

Desktop conversation rows form a centered column of `calc(100cqw - 112px)` with a (0.5rem) gap. Bubbles and message actions are content-fitting with a maximum of (80%); user bubbles align right, assistant/action rows align left. The shared `--conversation-item-max-width` caps assistant, system, compaction, tool, execution, and action rows. Some structural rows, including execution cards, request full available width **within** that cap; do not force every row to have identical intrinsic width.

Compacted-history navigation, unlinked execution traces, and the conversation summary share that same capped rail. Use transparent secondary navigation, (12px) disclosure labels, (40px) minimum rows, and (44px) touch targets on coarse pointers. Expanded execution lists use a one-pixel neutral guide; execution titles wrap in quiet full-width rows rather than filled primary buttons. Summaries use the same square action surface and one-pixel chat border as event cards, with a leading history icon, a trailing disclosure chevron and 12px header/body padding instead of an inset vertical guide. They remain collapsed and render Markdown only when opened, with no nested vertical scroller. Work title, goal, scope, and non-goals live in the session-title details popover (or mobile sheet), not in a second heading row; Project coordination guidance follows the same rule.

Work realignment events keep their agent-facing instructions and JSON in the shared tool payload renderer, mounted only when expanded: (12px) monospace, secondary text on a muted surface, token-based corners, and wrapping identifiers. Event metadata uses the same chevron disclosure as other trace details, not the browser's default marker. Preserve event content and behavior; these are read-only records, not adoption controls.

Automations use the ordinary conversation workbench, opening the latest run by default. Reuse the compacted-history Previous / Next / Current controls to navigate independent run sessions, loading older pages on demand. Do not introduce a runs explorer, per-run tab strip, or secondary conversation pane. Keep configuration and statistics in the workflow inspector, not above or below the conversation transcript. Do not add workflow-specific history-only explanation banners; retain actionable errors and actual read-only/permission notices. Preserve learning receipts separately from execution status. Saved execution results belong in the normal message timeline, never in the title-area metadata preview. Learning receipts are explicitly labelled as saved run metadata; other terminal runs project their existing final response in place, without persisting synthetic chat messages. Legacy receipts without a recorded result timestamp use completion order and show time unavailable, never the dispatch time. Full summaries remain readable and copyable without a nested scroller. Do not add a standalone File changes workbench: retain write history as data for future context-specific detail views, without turning every write into another navigation surface.

Workflow is the first-class Project automation concept. The sidebar has one
icon-bearing Workflows entry, visible even without saved conversation runs. It
opens or reuses the Project Workflow document tab in the current workbench,
beside Conversation, Knowledge and other open documents. Do not replace
the workspace with a standalone Workflow view or add a second tab strip. The same
document shell works before a conversation is created; entering Workflow never
prepares a session. Project changes retain independent workbench and inspection
context. Workflow/run deep links enter this shared tab shell. Individual automation
rows are not expanded in the sidebar. Ordinary conversation groups remain unchanged. Automation run
conversations and their existing history controls open from each workflow group.
The Project Workflow page uses one shared Vue Flow canvas for all definitions,
not a nested inventory sidebar or one canvas per selected flow. Each flow has
its own neutral section boundary, title and state; its source, optional observation
gate and action nodes connect only within that group. Render the gate only when
the selected definition snapshot actually contains it; this is a fixed leading
stage, not a source-kind display exception or arbitrary node placement. New
Schedule definitions connect their time signal directly to the real action. Shared zoom, fit and pan
controls affect the viewport only. Left- or middle-button drag on empty canvas
pans by default; clicking a node or flow title opens its inspector, without a
selection/hand mode switch. The focused canvas supports wheel pan, Ctrl/Cmd-wheel
zoom, Shift+1 fit-all, Shift+2 fit-selection and Escape to clear. These shortcuts
never intercept input fields or act as global editing/running shortcuts. The canvas,
including group interiors and the empty state, stays transparent over the same
20px body dot grid as chat; dots remain stationary during pan/zoom, with no second
graph background layer.
Schedule nodes show saved cron/interval and timezone when recorded; action nodes
show fixed targets, fresh-session policy, programs or actual task summaries from
the admitted definition, never guesses from names. Missing metadata is explicit;
current session destinations and timezones must not overwrite historical evidence. Initially show approximately three to four
flows at a readable 100% zoom rather than fitting the full inventory; Fit diagram
is an explicit overview action. Enabled groups have a solid boundary; paused
groups use a dashed boundary and muted node surfaces, with explicit text and icons.
Only recorded running execution animates edges, and reduced motion disables it.
Nodes cannot be dragged, connected, deleted or edited. Selecting a group or node
opens the existing resizable right-inspector pattern, including ordered native
Node details disclosures and bounded recent runs; it is not a second flow list.
The selected workflow inspector owns the associated automation's rolling 24-hour
statistics, reusing its profile endpoint and complete measurement limitations;
the legacy conversation page keeps history and navigation without duplicate metrics.
Associations use catalog workflow identity (plus the fixed host organizer identity),
not names or the latest 30 retained runs. Missing or ambiguous associations are
explicitly unavailable, never zero usage. Configuration authoring belongs to chat/Agent tools. Distinguish current configuration,
run configuration and Workflow/run/session identities without routine revision-number
labels; internal concurrency revisions remain intact. Only recorded session outputs
receive run-session links; explicit fixed destinations also receive target-session links.
Each group has upper-right pause/resume and conversation actions. Pause/resume
persists both the feature-owned configuration and Workflow runtime state for
managed schedules/controllers, shows pending/error feedback, and respects backend
authority. A global learning pause remains explicit and is not overridden by a
per-workflow preference. Conversation actions open the current fixed target, or
reuse the associated automation's existing latest-run/history/fallback route;
other sources can open their most recent recorded session receipt. Without an
association, keep the action unavailable with a keyboard-accessible explanation;
never create a conversation or execute a workflow. These actions do not pan the
canvas or open the inspector. Keyboard entry uses the visible canvas toolbar;
pointer-scoping focus on the canvas itself has no decorative outer outline.
Buttons, node actions and links retain their visible keyboard focus.
Dedicated fresh-run conversation headings use their persisted automation name, not
the first task prompt or a later catalog rename. Fixed delivery keeps ordinary session titles. Existing pause/resume and non-active
retry/cancel controls retain their authority boundaries. An uncertain retry
requires visible acknowledgement of possible duplicate effects. Narrow panes
keep one bounded, pannable canvas with an overlaid right inspector that can be
closed with its visible control or Escape, without forcing page overflow.

The composer is `calc(100% - 40px)` wide, capped at (860px), changing to `calc(100% - 24px)` on narrow viewports. It owns a measured trailing history allowance through `--composer-height`. Preserve stable scrollbar gutters and the scroll container's own geometry; do not use the prose measure as the workbench's outer width.

The composer toolbar keeps its send/stop action beside the model and attachment controls. When the submit area has at most (320px) available, visually hide the shortcut/status hint rather than wrapping the toolbar; keep its live status available to assistive technology. Use the available pane space, not the window width, so sidebars and long model labels do not push the action onto a second row.

### Phone navigation and composition

At widths up to (700px), the browser application replaces stacked app/project/document/session bars with one (56px) header, plus the top safe-area inset: navigation menu, current view title/chevron, and contextual actions. Native Electron window chrome is not replaced. Desktop retains its existing headers and document tabs.

The left menu opens a drawer no wider than `min(340px, 100vw - 40px)`. Global routes and theme/account actions share it with the existing project/session tree when Chat is active; they do not create another catalog or conversation store. The current-view title opens a bottom sheet listing Conversation, Knowledge and open files. The actions sheet exposes file browsing, document closing, session details, rename, diagnosis and child-conversation return. Metadata and diagnosis are available on demand rather than permanently consuming conversation height.

The menu also opens with a deliberate rightward swipe beginning anywhere in the left half of the viewport and closes with a leftward swipe inside the drawer. After (12px) of clearly horizontal movement, the drawer follows the held finger one-to-one and the backdrop darkens proportionally. Require (64px) travel to commit on release; shorter or cancelled drags settle back. Ignore initial vertical/diagonal scrolling, multi-touch, editing controls and code surfaces. Always retain the menu button: browsers may reserve an edge gesture for their own history navigation.

Phone conversation gutters are (8px) per side, enlarged only for safe areas; do not reserve desktop history-rail space or stable two-sided scrollbar gutters. Assistant/action cards may use the full column, while right-aligned user/peer bubbles cap at (92%) to retain directional distinction. The composer and working-status card use the same outer gutters. Message history remains available as a touch-sized list under contextual actions instead of overlaying the conversation.

Phone input starts at one row, with (16px) text and (44px) minimum input/control height. Keep only the message field, plus/options and send/stop visible. Attachments, model/effort and execution location remain available through Message options. Plain Enter inserts a newline on phones; Ctrl/Command+Enter retains explicit keyboard sending. Guidance while an agent runs remains in Message options. Attachment chips and actual progress/errors stay visible; the desktop keyboard-instruction line does not consume phone space.

The phone frame and sheets follow `visualViewport.height` when available, with dynamic viewport fallback, and account for safe areas. Sheets retain labels, Escape dismissal, keyboard traversal and focus return. Drawer movement has no transition lag while dragging; its (.18s) release/button transition is disabled for reduced motion, while direct finger tracking remains. These browser implementations still require real iOS/Android checks for browser-owned gestures and software-keyboard behavior; desktop emulation is not hardware certification.

Installed web apps use the same `shadow-logo.png` source as Electron, with 192/512px manifest icons and an opaque 180px Apple touch icon. The launch/background color is graphite (`#141414`); the manifest opens a standalone window at the root without adding another navigation layer. The worker's disconnected-page fallback uses the graphite palette, system fonts (no network font dependency), a (24px) title and (16px) body. It explicitly states that conversations are unavailable offline and provides a retry link; it never fabricates an offline workspace.

## Elevation & Depth

Use flat tonal hierarchy for the conversation. Chat bubbles have no shadow; the composer relies on an input boundary. The canvas retains its dot grid (1px dots on a 20px grid), with strongly subdued theme-specific contrast. It is background texture, not a competing information layer.

Overlays retain structural depth: `ComposerPopover.vue` uses `0 12px 36px var(--c-shadow)`; floating sidebars use `8px 0 24px var(--c-shadow-soft)`. `--c-shadow-softer` supplies a light backdrop treatment. Preserve theme-specific shadow alpha and `--c-frosted` where existing translucent surfaces require it. Do not claim that every component is shadow-free: legacy scoped chat buttons still have their own hover transform/shadow.

**The Flat Conversation Rule.** Separate ordinary message roles with neutral tone, alignment, and quiet borders, not ambient card shadows.

## Shapes

All six radius tokens (`--radius-sm`, `--radius-control`, `--radius-surface`, `--radius-overlay`, `--radius-pill`, `--radius-circle`) resolve to (0px). UnoCSS rounded utilities map into this square vocabulary. Buttons, composer send control, chips, cards, inputs, and overlays remain square; the token names do not authorize rounded pills.

Custom scrollbar thumbs follow `--radius-sm`, with a six-pixel width and height. Keep native `scrollbar-width` and `scrollbar-color` styling limited to browsers without `::-webkit-scrollbar` support; non-auto values override custom thumb geometry in Chromium/Electron. The native fallback cannot control corner radius.

The circular activity spinner and its small animated center are explicit animation geometry, not a general component-radius exception. The cursor highlight is another existing decorative exception. Preserve those targeted shapes without weakening the UI corner rule.

## Components

### Buttons

Shared buttons are compact and precise: minimum height (36px), padding (7px 14px), type (13px, 500, 1.4), a one-pixel border, and square corners. Small buttons use minimum height (32px), padding (5px 10px), and (12px) type. Shared controls grow to a minimum (44px) on narrow/coarse-pointer layouts.

Primary buttons use filled primary background plus on-primary text, with the dedicated hover fill. Neutral buttons use card surface and normal text, muted hover, then selection background on active. Ghost buttons keep a transparent resting surface and muted hover/active. Keep the shared focus outline (2px `--c-blue`, 2px offset). Disabled opacity/cursor treatment is a state, not a low-contrast default for enabled actions.

### Composer and fields

The composer has padding (12px 12px 9px), a quiet one-pixel `--c-border`, input surface, and a stronger blue border on focus-within or an expanded control. Its textarea is transparent, with padding (3px 4px 10px), minimum height (78px), and maximum `min(240px, 28dvh)`. Placeholder text is secondary ink. Border-color transitions take (.15s ease). Reserve the stronger outline for interaction rather than framing the entire conversation with a high-contrast resting box.

Rename fields and model search retain `--c-control-border`. Model search preserves its visible blue focus outline; desktop window controls likewise use `--c-blue` for keyboard focus. Do not generalize these targeted updates into a claim about all legacy fields.

Session details owns its identity actions: place rename beside the Session name inside the popup, not beside the heading trigger. Editing replaces that name in place with a full-width input and a Save/Cancel row below it; the heading and popup stay mounted. Enter saves, Escape cancels only the edit, and Tab navigates the form without dismissing the popup. Errors stay beside the input, and closing the popup discards the draft. Path and Session ID use trailing copy buttons with selectable, wrapping values; missing paths retain their unavailable text without a copy action. Reuse the shared copy success/error feedback. Identity actions use (32px) desktop and (44px) narrow/coarse-pointer targets. Saving or cancelling returns focus to the popup's rename action. The existing mobile contextual rename entry opens the same inline editor in the Session details sheet, not a separate rename sheet.

Use `UiInput.vue` for ordinary single-line settings text fields. Its root remains a native input, so labels, validation, autocomplete and input events remain native. `UiInput` and `UiSelect` share the square settings-field surface, blue focus outline, and 36px desktop / 44px narrow or coarse-pointer minimum heights. Callers own layout and width. Keep specialized controls such as composer fields, search with custom navigation, comboboxes and checkboxes in their existing components.

### Selectors

Use `UiSelect.vue` for single-choice fields instead of visible native `<select>` menus. It shares the square input and overlay surfaces, neutral option text, blue selected state, visible focus outline and 44px narrow/coarse-pointer targets. Keep the underlying option values, labels, disabled states and change semantics intact. Menus must remain inside the viewport and outside ancestor clipping; keyboard selection is immediate, with Escape dismissal and focus return. Model defaults use `UiCombobox.vue` for editable model suggestions rather than the browser's native datalist. Free-text model names remain valid.

UI craft reference: [Emil Kowalski's design engineering skill](https://github.com/emilkowalski/skills/blob/e8a175de22ae1e49370fc144c1f3bb9aeedf988d/skills/emil-design-eng/SKILL.md). Apply its high-frequency interaction, pointer-hover, reduced-motion and edge-case guidance within Shadow's Quiet Workbench tokens; it does not replace this design system or require React dependencies.

Markdown links in conversation, summaries, prompts, Knowledge and file previews use shared `HoverInfo` destination hints on pointer hover and keyboard focus. The hint shows the authored `href` (including relative paths and fragments), not a fetched page title. Remove native link `title` attributes; preserve the anchor and its existing navigation behavior. `vMarkdownLinkHints` manages DOM-rendered links and cleans up their tooltip hosts when the preview is removed.

### Navigation

Above Project groups, show only non-empty attention sections in this order: direct replies, local user pins, recent human turns, then a collapsed disclosure of optional suggested directions. Model output must not remove or reorder any of the first three sections. A pinned direction keeps its chosen membership, filtered by currently navigable chats. Concrete chats throughout the sidebar use the same FolderSessionList / SessionListItem row, including activity, Workspace and time. Cross-Project rows prefix the metadata line with the Project name and offer focus actions instead of deletion. Only aggregate directions use compact TreeRow disclosures. Do not turn background execution into a priority signal. Unified Project chat lists show up to ten recent chats directly, retaining the current chat within that limit. Reserve a stable scrollbar gutter on the shared sidebar scroller so overflowing the list does not shift labels or actions. Bot and automation trees are separate. Automation entries and execution metadata retain their existing behavior. Workbench tabs cap their total width at 240px; long labels truncate with an ellipsis while icons and close actions remain visible. Shared HoverInfo exposes the complete label on hover and keyboard focus.

Knowledge and Workflows sidebar entries follow the BOT group without an extra section gap. Their trailing keycaps use the same style as New conversation: Ctrl+K opens Knowledge and Ctrl+J opens Workflows in the current Project (Command is also supported on macOS). Shortcuts respect modal/menu overlays and inactive workspaces.

The Go to session entry opens a top-centered quick-open dialog, also available within the Project workbench with Ctrl+Shift+R (Command+Shift+R on macOS). It searches regular root conversation titles across Projects, independently of sidebar truncation; child sessions, spawned agents, task/call executions and automation runs are excluded. Results name their Project and navigate directly. Project groups follow the sidebar catalog order, with recent sessions first within each Project for blank queries; matching title prefixes take priority within each Project when searching. The shortcut hint uses the same bordered keycap styling as the Ctrl+N new-conversation hint. The dialog includes an All projects / single-Project button filter in sidebar order; it combines with title search and scopes loading/error feedback to the selected Project. Arrow keys in the search field select, Enter opens, and Escape dismisses with focus restored. Clicking the backdrop also dismisses; pressing inside the dialog and releasing outside must not dismiss it. Keep the dialog's neutral square surface and readable empty/loading/partial-error states; this is navigation, not a sidebar filter.

Tree rows use neutral ink and muted hover; selected rows use selection background and primary ink. The project name and chevron share one neutral disclosure button that expands or collapses the sidebar group without navigating. Reveal content downwards and fold it upwards, moving subsequent Projects with it. Allow immediate reversal, respect reduced motion and keep hidden controls out of keyboard navigation. Project names use 13px/500 on a 20px line and align with the Projects heading. Leave 2px after collapsed rows and 8px after expanded groups. Hover highlights the whole header. On fine-pointer desktops, reserve the settings and add slots but reveal them only on hover, keyboard focus or while the menu is open. Keep actions visible on touch devices. Keyboard focus retains the blue outline. Maintain the icon/text/disclosure columns rather than distributing extra space between siblings. Tree icons are normally (16px); labels truncate within the row. Focus remains a visible blue outline, including the tree row's focus-within treatment.

Selected automation rows and model options use the same primary-ink/selection-background pair. The history rail shows user messages as longer blue marks and assistant text replies as shorter neutral marks; current, hovered, previewed, and keyboard-focused markers use interaction blue.

### Context chips

Attached context uses a soft surface, structural border, secondary text, and padding (4px 5px 4px 8px), with a (6px) gap. These are square labels with explicit remove controls, not colored status pills. Preserve the remove control's focus treatment.

Session work controls form one compact row above the composer, aligned to its
width and gutters. Decision reporting and Work alignment are square disclosure
buttons, not rounded status pills or separate permanent heading rows. Use an
(8px) gap, (32px) desktop targets and (44px) narrow/coarse-pointer targets.
Only the expanded entry uses selection color; review-needed state uses warning
ink. Each entry opens a non-modal, square popover **above** its trigger, with
the existing overlay shadow. It is teleported out of the composer layout and
never changes the toolbar or input position. Its width is capped at (520px),
with viewport gutters; height is capped at (420px) and the available space
above the trigger. Long forms scroll inside it. Switching preserves unsaved
work. Clicking outside dismisses it; Escape closes it and returns focus to its
entry. Hidden chat panes dismiss their popover. Permission and session changes still reset their
appropriate state; the toolbar does not grant backend access.

### Work board

Board has its own Project sidebar entry alongside Knowledge and Workflows. It
opens or reuses a Project-scoped document in the shared editor groups, including
before any conversation exists. The document retains its filters and details
across tab switches; closing it releases that instance. Legacy Dashboard links
redirect to Board and preserve Work-detail links.

The Board canvas is transparent over the existing application dot background;
do not add another dot layer. Keep cards, fields, toolbars and
detail overlays on their readable theme surfaces. Top-level navigation has no
View completed tab: Done cards remain on the Board, while Newly completed opens
the unread result list with its existing read controls.

The board includes Done alongside Pending, In progress, Blocked and Cancelled;
completed parents and their descendants remain discoverable with the same Work,
search and assignee filters.
One bounded lane per status owns vertical scrolling, with Work group headings
inside each lane rather than a separate unbounded board per parent. Wide panes
allow horizontal lane overflow. Below 900px of available board width, a shared
selector shows one lane at a time: no stacked, nested vertical scroll regions.

Work lanes virtualize rows using measured card heights (including group headings,
wrapped blockers and links), not fixed-height clipping. ResizeObserver updates
geometry; a small overscan and at most one focused row bound mounted cards.
Arrow keys / Home / End navigate cards and Tab retains card action order across
virtual boundaries. Filtering and live status changes reset lane geometry.
Rendering a Done card never acknowledges completion: actual loaded details retain
the existing occurrence-aware read receipt behavior. Completed history remains
available for historical lookup and explicit bulk read actions.

### Work details

The Work detail pane uses one title, followed by a distinct objective only when
it differs from that title. Objectives over 240 characters use a three-line
preview and a native Goal disclosure; the full authored text remains available.
Progress status is a short line, while a blocking reason owns a separate readable
section. Manager and assignee appear once each in a compact, read-only metadata
group, with session names resolved from the full inventory. Their exact session
IDs are available through keyboard-focusable HoverInfo hints; Technical details
contains the Work identifier without repeating either role. There are no role
selectors or reporting-owner settings in this pane.

Notes remain read-only. The prominent Discuss in a new chat action uses the
existing new-conversation draft route and appends the Work key and title without
sending a message or navigating to the assignee's conversation. Progress,
acceptance criteria and work boundaries have separate reading groups; criteria
and boundaries use independent disclosures and lists. Use neutral dividers,
semantic state ink, existing square controls and 44px narrow/coarse-pointer
targets, not nested decorative cards.

### Connection and recovery

Bot sidebar entries come only from the current Project connection catalog,
including configured connections with no conversations yet. Persisted conversations
and observed groups cannot resurrect a removed connection. Sidebar navigation
summaries exclude those connections; explicit history remains available and no
persisted history is deleted. A transient catalog failure retains the last known
connection identities rather than treating the catalog as empty.

Sidebar conversation rows use a (200ms) ease-out transform transition when keyed
items reorder within a list. Initial rendering and entry/removal stay immediate;
reduced-motion preferences disable the reorder transition. Sorting and selection
behavior remain unchanged.

Sidebar hover details distinguish identity, state and technical metadata.
Bot names lead at (14px) semibold, followed by a labeled connection icon, then
Platform and Bot ID below a quiet divider. Conversation details show a
state-specific icon beside their status, including inactive and unknown states.
Sidebar conversation rows use the same 16px state icons instead of square
activity dots: information blue for active, pending, or call-blocked work;
amber for replies needed; green for completion; red for failure; and neutral
ink for ready, inactive, cancelled, or unavailable states. Icon shape and the
accessible state label carry the distinction as well as color.
A conversation with persisted failed-turn recovery keeps the red failure icon
while ready or inactive, including after reload. A new active turn or pending
reply takes precedence; an intentional stop is not a failure. Delegated activity
must not hide the foreground failure in the compact status slot.
Provider-failure recovery names the safe error category and states that the
request has stopped. A collapsed, keyboard-accessible retry-rules disclosure
explains bounded automatic retries and ambiguous-outcome safety; it is policy,
not a claim that those attempts occurred for this request. Keep upstream error
bodies and credentials out of recovery copy.
Session IDs have an adjacent copy icon with copied/error feedback; Bot IDs use
the same control. Copy the complete value even when its display is truncated.
Keep normal hover dismissal, keyboard entry and square controls.

Composer loading, session running, delegated-agent activity, folder-session
activity and bot connection-in-progress indicators share `WorkingWave`: three
square-ended vertical bars, (3px) wide and (13px) tall with (3px) gaps and a
(1.2s) staggered vertical-scale/opacity animation. Do not use a separate
scaling-square variant. Keep the sidebar's (16px) status slot fixed.
Other connection states retain their icons; reduced-motion preferences show
static bars instead of a continuous animation.

Browser connection forms use one full-width primary submit action beneath the
input and help text. Session checks and alternative pairing methods sit in a
separate, centered column of quiet text buttons below a structural divider.
All actions keep square corners and at least (44px) targets.

Live-update, Child connection and notification-sound failures share a
right-aligned status popover over the app content, below the window chrome.
New failures reveal their recovery actions without stealing focus; clicking
outside or pressing Escape collapses them to a persistent status entry.
Repeated updates to the same failure do not reopen it. Recovery removes the
entry. None of these states changes the route's height, scroll position or
composer position. Use neutral overlay surfaces and the standard overlay
shadow, reserving warning color for the status mark rather than a full-width
banner.

### Conversation and action cards

The live conversation is a continuous timeline. Older physical segments load on
approaching the top or using Load older messages; prepending preserves the reading
position and keeps the live composer available. The timeline does not add History / View previous segment disclosures at segment
boundaries; lazy loading and the heading history navigation provide access to
older messages. Persisted summary/event rows remain in chronological order,
without inferring a compact or handoff reason from the segment link. On initial
open, a current segment with fewer than 20 non-summary, non-event rows seeds one
recent segment above the current handoff, while continuing to follow latest. Return to latest resumes bottom following. Its icon-only square arrow control
floats inside the conversation pane above the measured composer allowance, with
space reserved for the history rail. Use shared HoverInfo and a localized accessible
label, not a visible text banner. Load older messages is a quiet centered text
action; a reached window limit is separate muted explanatory text, not a disabled
button. Targeted history navigation does not expose raw physical IDs as reading
content.
The first version loads one segment per request, stops manual/lazy loading after
eight older segments or 2,000 loaded messages, and does not virtualize messages
within a segment. A single fetched segment may exceed that soft message limit;
live rollover retains visible messages rather than evicting a reader's viewport.
Returning to latest prunes excess older segments; a reader's window may temporarily
exceed the limits during successive live rollovers.
The heading's History menu and search still support targeted read-only navigation.
Use three compact Git-style node controls: previous (prepend in the live view),
return to current, and next. In targeted history, next retraces visited segments
one at a time; the middle control jumps directly to the live session.
Automation run navigation retains its existing run semantics. If multiple physical
rollovers were missed, retained messages keep their known physical identity;
unloaded intervening segments remain reachable through targeted history navigation,
rather than being fabricated or eagerly fetched.
Keep all three slots stable, disable unavailable directions and navigation while
loading, and provide explicit hover/accessibility labels. On narrow or touch
layouts, targets grow to (44px); the controls remain above the conversation.

`ChatTab.vue` uses the chat aliases with a one-pixel border and padding (0.5rem 0.75rem) for ordinary bubbles. Main Agent replies are the primary reading content; primary here means hierarchy, not blue sender coloring. Incoming and outgoing session/agent messages use `SessionMessageDisclosure.vue` as secondary context: a soft action surface, transparent edge, (6px 12px) padding, (12px / 500) neutral heading and a maximum three-line preview without reserving empty lines. The existing disclosure reveals the complete content, attachments, copy controls and delivery/tool details without a height cap. Source navigation, timestamp, delivery status and keyboard disclosure remain available; source navigation uses shared HoverInfo and blue focus, with (44px) narrow/coarse-pointer targets. Body copy stays readable (13px / 1.6), not faded. Sender identity itself is not a semantic state.

User-specified Markdown structure accents are allowed within the existing workbench blue family, without changing sender hierarchy or implying semantic status. Shared Markdown quotes use a muted neutral surface, a (3px) restrained blue left rule (`--c-markdown-rule`), body ink and normal font style/weight, without generated quote punctuation. Existing heading divider lines may use that same rule color; do not add borders to headings that had none. Shared prose, knowledge/markdown-body and file-preview tables use near-neutral edges with a small blue contribution (`--c-markdown-table-rule`), transparent body backgrounds and a restrained blue header tint (`--c-markdown-table-header`). Body row hover remains neutral; blue fill is reserved for the header, not the reading background. Body and heading text remain neutral and existing link semantics are unchanged. Nested quotes use a smaller inset and transparent background instead of stacking gray panels. This baseline applies to conversation and file Markdown; explicit emphasis inside a quote remains meaningful. Bold text stays neutral, never automatically colored. Semantic color remains allowed for explicitly authored supported state/HTML content and existing UI status, not inferred from prose keywords; this refinement does not add a new Markdown alert syntax.

`MessageAction.vue` uses content-fit width, action surface, (12px) padding, a chat border, and (13px) text. Recipient navigation is neutral at rest, underlined on hover, and blue-outlined on focus. Delivery notes and tool details stay secondary; failed results use error ink. Tool groups, execution links, and background responses share transparent (40px) trace headers, the same capped conversation rail, and one-pixel detail guides; touch targets grow to (44px). Execution headers open the child conversation (or close it when already selected); separate chevron rows expand Tool details without navigating. Detail guides appear only alongside visible content. Recognized read/write file paths use the file tree's name/extension icons; unknown paths keep the operation icon. Routine trace labels remain neutral while completion and failure use semantic status ink. Reasoning uses neutral headers and a quiet action surface, not warning amber.

`ConversationEvent.vue` uses a square action surface and one-pixel chat border on that same capped rail, without nested vertical guides. Headers group a (13px) title above a (12px) neutral source line; timestamp and disclosure/navigation icons stay at the trailing edge. Source labels truncate with their full text available as a title, while event titles and bodies wrap. Headers and body use (12px) padding; body Markdown keeps a (72ch) reading measure. Completion icons use success ink, failed icons/titles use error ink, and cancellation stays neutral. Selected completion links use selection background and border. Completion headers inspect the linked execution; Event details expands content and metadata separately without navigating. Other events retain native disclosure and an explicit execution link when available. Metadata uses (12px) label/value columns, monospace values, and a single column below (440px) of event width. Actions and disclosures retain (44px) narrow/coarse-pointer targets. Execution completion never implies a verified learning outcome.

### Audio and video playback

Conversation attachments, file previews and recorded I/O results share
`MediaPlayer.vue`. Use a graphite playback surface with white line icons,
square controls and a thin seek track; audio uses the compact control strip,
while video adds a central play action and fullscreen. Keep the controls
keyboard-accessible and provide localized labels and shared `HoverInfo` hints.
Playing video hides its controls after about three idle seconds; pointer/touch
activity or keyboard focus reveals them. Paused/error states and active control
interaction retain the strip; audio never auto-hides. Single-click the picture
to toggle playback (briefly deferred to distinguish double-click fullscreen).
Holding the picture for 500ms temporarily selects 2× speed with a localized
status; release/cancellation restores the prior rate without toggling playback.
Controls and the central play action are separate from picture gestures. File
viewer video is centered on both axes, including inline document panes, without
changing the reading alignment of other file formats.
The dark media surface is intentional in both application themes, like video
content itself. Do not rely on browser-native pill-shaped audio controls for
these surfaces. Live camera/screen capture and the OTIO editing monitor retain
their specialized preview behavior.

A conversation's playable attachment and its file-details/download row are
separate groups, with 12px of vertical space between them. Preserve the file
name, preview, reveal and download actions beneath the player.

### Activity and tool details

`SessionActivity.vue` uses neutral secondary ink for routine LLM/tool/idle states, success for completed, error for failed, and warning for waiting on a human. Inactive/unknown uses muted ink. The spinner is (14px), inside a (16px) symbol slot, with a (.8s linear) rotation disabled by `prefers-reduced-motion: reduce`. Labels carry the state in words; color alone is not the explanation.

`ToolActivityGroup.vue` keeps running status and ordinary trace/payload information neutral; actual failures remain red. Global fade/slide helpers use (.3s ease), while existing local animations have their own durations. Do not introduce a new system-wide animation scale or claim every animation already has reduced-motion handling.

Successful file-edit batches show their distinct file count and aggregate line changes in the outer clickable disclosure header. Mixed batches also name the number of other tool calls; repeated edits to one file do not inflate the file count. Expanded content starts with individual tool entries, not a duplicate, noninteractive file summary.

Individual tool calls use one fixed (16px) icon slot: the tool/file icon at rest, a right chevron on hover or keyboard focus, and a down chevron while expanded. Icons crossfade over (140ms) without shifting the label; reduced motion disables the crossfade. The whole native summary remains the click/touch/keyboard target.

Tool disclosures retain native keyboard semantics and lazy payload mounting, with (220ms) expansion, (160ms) collapse and (200ms) chevron rotation. Interrupted toggles reverse from the current height; reduced-motion preferences disable these transitions. Read results use the file grammar and dual-theme syntax colors, preserving numbered source and original line breaks. Read and grep code never soft-wrap; long lines scroll horizontally. Recognized local and virtual grep results separate file paths, line-number gutters and highlighted matches, retaining pagination and coverage warnings. Unrecognized results remain verbatim rather than partially parsed; the backend search format is unchanged.

Regular tool calls, task/call Tool details and outgoing-message Tool details use the shared `ToolPayload` boxed variant: muted background, (10px 12px) padding, (12px / 1.6) monospace and a (300px) scroll limit. Task/call arguments and receipts appear in separate labeled boxes, mounted only while expanded; valid JSON uses the same dual-theme highlighting as other tool payloads.

Events originating from the displayed session retain their content and metadata but omit self-navigation controls, including the View conversation button on background-task results. Events from other sessions keep their conversation/execution navigation.

Sidebar tree and conversation rows, chat trace/disclosure headers and history rows ease hover background and text-color changes over (180ms) in both directions. The conversation delete action fades over the same interval. Reduced-motion preferences disable these hover transitions; focus outlines remain immediate.

Diagnosis opens in a square modal over the owning conversation, not as a workbench tab. The header and section controls stay visible while the selected section scrolls. Phone users enter through conversation actions.

Diagnosis USER, SESSION, ASSISTANT, TOOL, and CONTEXT badges are neutral text labels, not a role-color legend. Routine log trace/debug/info levels remain neutral; warn and error use their corresponding semantic colors. Background-task running indicators are neutral. Bot connectivity uses success green only for connected state and amber for restart-required state; connecting and running remain neutral.

The ten examples in `.impeccable/design.json` are dependency-free visual excerpts from these existing patterns, not replacement Vue implementations. They inherit live theme variables; interactive controls include hover/focus styles, while static cards do not acquire fake interaction.

### Device setup and pairing

Device setup is an **Operate** surface: reach a real connected execution
location with minimal ceremony. Main and Child remain explicit roles, not
decorative device types. Main's Nodes page introduces network configuration,
then a short-lived invitation, then a pending fingerprint comparison. Keep the
inventory available rather than replacing it with a full-page setup wizard.

Pairing uses one copy on Main and one paste on Child. The primary invitation
action copies the address, offer ID, PIN and expiry together; Child shows the
parsed Main address for review. Protocol fields belong behind manual-transfer
or manual-entry controls, not in the default form. Clipboard failure keeps a
selectable invitation available. Invitations remain private, short-lived and
single-use; pasting does not grant transport or execution consent.

Use the existing neutral card/input surfaces, quiet structural borders and
square controls. The next deliberate action uses interaction blue; an actual
authenticated connection uses success ink. Pending human approval and the
unencrypted-network warning use attention ink with explanatory text. Offline
is neutral, and failed setup is an explicit error with a retry path. Neither a
submitted PIN nor a locally started backend earns a green connected state.

Identity and invitation values use the existing monospace treatment and must
wrap without horizontal overflow. Fingerprint verification and execution trust
are explicit user decisions, never preselected checkboxes. Keep HTTP risk copy
adjacent to its opt-in, explain OS-user execution privileges, and distinguish
device pairing from browser login. Do not imply a sandbox or per-command
permission system. Controls preserve keyboard focus, labelled fields and the
shared narrow/coarse-pointer touch sizes.

## Do's and Don'ts

### Do
- Do use shared CSS variables and inherited chat aliases in both themes.
- Do reserve blue for interaction, selection, and information needing attention.
- Do reserve green for success, connection, or completion; amber for human attention or warnings; red for failures or destructive actions.
- Do preserve neutral source labels, routine tool activity, thinking outside compact sidebar status, idle state, and static trace information.
- Do retain the sidebar rhythm, square corners, content-fitting message cards, and the shared prose measure.
- Do verify actual foreground/background pairs and focus states when adding or changing a component.

### Don't
- Don't replace neutral reading surfaces with colored sender or tool-type panels.
- Don't use dark-mode primary link ink as a filled button background behind white text.
- Don't add shadows to ordinary chat bubbles or round controls because a token is named pill or circle.
- Don't treat muted/faint text or decorative border tokens as interchangeable with disabled content or input boundaries.
- Don't repurpose Git, syntax, graph-category, or legacy specialty colors as general interaction/status tokens.
- Don't infer app-wide accessibility certification or a complete legacy-style migration from focused palette tests.
