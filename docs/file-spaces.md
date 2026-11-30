# File explorer sources

The document workbench starts with its file explorer collapsed, including on wide screens. Opening a conversation or switching tabs or Projects leaves the file explorer's open or closed state unchanged. Knowledge navigation opens independently and does not change file explorer visibility.

On desktop, drag the right edge of the file explorer to resize it. You can also focus the divider and use Left/Right or Home/End. The toolbar icon still opens and closes the explorer, and reopening keeps the adjusted width. On phones the explorer remains a drawer.

When an OpenTimelineIO file is the active document, the open desktop file explorer shows its collapsible Outline below the file roots. The same outline drives selection in both Monitor and Storyboard. With the explorer closed, on mobile, or in a standalone preview, the Outline remains available in Monitor (under the Outline panel on narrow layouts).

The explorer distinguishes two sources:

- **Project files**: the selected registered Folder, using its registry-backed API and owning device. Drafts use their selected Folder; existing conversations use the persisted `folderId` from the scoped session graph, including after reload. Without a selected Folder this root is omitted. Folder identity is never inferred from a local or remote workdir display path. Project Home is not a file resource and is never substituted here.
- **Session files**: the current session's managed storage directory (respecting its workspace owner), on Main. This is separate from its effective execution directory, including when execution is remote. The visible heading is localized; the physical path remains available in workspace details. No directory is renamed.

Session storage reads use the explicit `/api/sessions/:key/workspace/` namespace for directory listings, path searches, previews, raw/media bytes, static HTML assets and Git reads. These routes retain session existence and Folder-access authorization. Static assets retain the namespace in their path, rather than relying on a query parameter that relative asset URLs would lose. They resolve only the known session storage directory, never a renderer-provided absolute root.

Legacy `/api/sessions/:key/{files,preview,raw,static,git}` endpoints remain compatible: they browse effective execution directories, with the Home override for learning views. The new workbench does not use that compatibility override.

Video previews pause when their tab is hidden and retain playback position for that open tab, including when archive bytes are loaded again. Returning leaves the video paused at that position; closing the tab discards it. The video toolbar's fullscreen action requests browser/system fullscreen on the video itself (not an enlarged workbench panel); native playback controls remain available. Fullscreen depends on the host/browser allowing it. Electron allows it only for the trusted Main document, not embedded file previews or external pages.

Project tab groups keep their opening order when a different Project becomes active. Open file tabs remain listed across Project switches; selecting one returns to its source workbench without reopening its view. Switching Projects does not close those documents or release their retained state; closing the tab does.

Open documents retain their originating source independently from the selected explorer root. Identical relative paths in Project files and Session files therefore have independent tabs, previews, archive reads and diffs. Context-menu paths and file-reference drags use the listing's verified workspace metadata. Explicit session storage never participates in the legacy shared-Home tree cache.

Ordinary UTF-8 text files open in Monaco when the browser and the owning backend support safe source editing. Use **Find in file** to search and **Save** to write changes explicitly. **Back to source preview** keeps the document in preview until you reopen the editor or close the document. Use it to change the preview encoding or quote selected lines where quoting is available. If the editor cannot load (including on Windows backends without safe source editing), the ordinary preview remains available. Remote files, archive entries, attachments, and text over the editor’s 256 KiB limit also retain their read-only previews, with a truncation notice when only part of the text is shown. Markdown, HTML, and specialized media and document viewers keep their existing rendering defaults.

Use **Reload preview** in the file preview toolbar to reread Markdown and other text previews (including HTML source) without switching between Preview and Source or resetting the selected encoding. Interactive HTML retains its own reload behavior. The action does not reload editable visual previews such as image annotations or 3D scenes.
