// Load editor commands (including Find) without the language-service bundle.
import 'monaco-editor/esm/vs/editor/edcore.main.js'
import { editor, languages, Uri, KeyCode, KeyMod } from 'monaco-editor/esm/vs/editor/editor.api.js'
import 'monaco-editor/esm/vs/basic-languages/javascript/javascript.contribution.js'
import 'monaco-editor/esm/vs/basic-languages/typescript/typescript.contribution.js'
import 'monaco-editor/esm/vs/basic-languages/python/python.contribution.js'
import 'monaco-editor/esm/vs/basic-languages/html/html.contribution.js'
import 'monaco-editor/esm/vs/basic-languages/css/css.contribution.js'
import 'monaco-editor/esm/vs/basic-languages/markdown/markdown.contribution.js'
import 'monaco-editor/esm/vs/basic-languages/shell/shell.contribution.js'
import 'monaco-editor/esm/vs/basic-languages/yaml/yaml.contribution.js'
import 'monaco-editor/esm/vs/basic-languages/xml/xml.contribution.js'
import { createTokenizationSupport } from 'monaco-editor/esm/vs/language/json/tokenization.js'
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker.js?worker'

self.MonacoEnvironment = { getWorker: () => new EditorWorker() }

// Register only JSON highlighting; the JSON contribution also needs a dedicated language-service worker.
languages.register({ id: 'json', extensions: ['.json'], aliases: ['JSON'] })
languages.setTokensProvider('json', createTokenizationSupport(false))

let nextModelId = 0

export function createSourceEditor(host: HTMLElement, path: string, content: string, ariaLabel: string, save: () => void) {
  const name = path.split('/').at(-1)?.toLowerCase() ?? ''
  const language = languages.getLanguages().find(item =>
    item.extensions?.some(ext => name.endsWith(ext)) || item.filenames?.some(file => file.toLowerCase() === name))
  const model = editor.createModel(content, language?.id ?? 'plaintext', Uri.from({
    scheme: 'shadow-source', authority: String(++nextModelId), path: '/source',
  }))
  try {
    const instance = editor.create(host, {
      model, ariaLabel, automaticLayout: true, minimap: { enabled: false },
      scrollBeyondLastLine: false, stickyScroll: { enabled: false },
      fontFamily: 'IBM Plex Mono, ui-monospace, monospace', fontSize: 13,
      links: false, quickSuggestions: false, wordBasedSuggestions: 'off',
    })
    instance.addCommand(KeyMod.CtrlCmd | KeyCode.KeyS, save)
    return { model, instance, setDark: (dark: boolean) => editor.setTheme(dark ? 'vs-dark' : 'vs') }
  } catch (error) {
    model.dispose()
    throw error
  }
}
