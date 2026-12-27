import { defineConfig, normalizePath, type Plugin, type ProxyOptions } from 'vite'
import vue from '@vitejs/plugin-vue'
import UnoCSS from 'unocss/vite'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import type { EventEmitter } from 'node:events'
import type { ClientRequest, IncomingMessage } from 'node:http'
import { TLSSocket } from 'node:tls'
import { SCOPED_BACKEND_PATTERN } from '../src/gateway/route-kind.ts'
import { parseRuntimeEndpointMessage } from '../desktop/src/control/runtime-endpoint.ts'
import { pdfViewerAssets } from './pdf-viewer-assets.ts'
import { highlightingDeps } from './highlighting-deps.ts'

// Default backend gateway (the Shadow bot). Override with VITE_API_TARGET if
// you run the bot on a non-default host/port.
const API_TARGET = process.env.VITE_API_TARGET ?? 'http://localhost:3123'

export function desktopBackendRouting(
  enabled = process.env.SHADOW_DESKTOP_DEV_IPC === '1',
  messages: Pick<EventEmitter, 'on' | 'off'> = process,
): { plugin: Plugin; proxy: Record<string, ProxyOptions> } {
  // The shared URL object survives Vite's shallow copies of proxy options.
  const target = { protocol: 'http:', hostname: '127.0.0.1', host: '127.0.0.1:1', port: 1 }
  let ready = false
  const proxy = Object.fromEntries([
    SCOPED_BACKEND_PATTERN, '/v1', '/api', '/nodes/v1', '/local/v1',
    '/host/v1', '/pair/v1', '/debug',
  ].map((path) => [path, {
    target: enabled ? target : API_TARGET,
    changeOrigin: true,
    ws: path !== '/v1',
    configure(server) {
      const forwardBrowserOrigin = (proxyRequest: ClientRequest, request: IncomingMessage) => {
        const protocol = request.socket instanceof TLSSocket ? 'https:' : 'http:'
        // Only translate same-origin browser requests alongside changeOrigin's Host rewrite.
        // Missing, null and cross-origin values must still reach the backend's origin checks.
        if (request.headers.origin !== `${protocol}//${request.headers.host}`) return
        const backendProtocol = enabled ? target.protocol : new URL(API_TARGET).protocol
        proxyRequest.setHeader('Origin', new URL(`${backendProtocol}//${proxyRequest.getHeader('host')}`).origin)
      }
      server.on('proxyReq', forwardBrowserOrigin)
      server.on('proxyReqWs', forwardBrowserOrigin)
      if (!enabled) return
      const web = server.web
      const ws = server.ws
      Object.defineProperties(server, {
        web: { value: (...args: Parameters<typeof web>) => {
          if (ready) return web.apply(server, args)
          const response = args[1]
          response.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' })
          response.end(JSON.stringify({ error: 'Desktop backend is not ready. Retry shortly.' }))
        } },
        ws: { value: (...args: Parameters<typeof ws>) => {
          if (ready) return ws.apply(server, args)
          args[1].end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nRetry-After: 1\r\n\r\n')
        } },
      })
    },
  } satisfies ProxyOptions]))
  return {
    proxy,
    plugin: {
      name: 'shadow-desktop-backend',
      configureServer(server) {
        if (!enabled) return
        const receive = (value: unknown) => {
          const message = parseRuntimeEndpointMessage(value)
          if (!message) return
          ready = message.type === 'shadow:runtime-ready'
          if (message.type === 'shadow:runtime-ready') {
            const url = new URL(message.apiBase)
            Object.assign(target, {
              protocol: url.protocol, hostname: url.hostname.replace(/^\[|\]$/gu, ''), host: url.host, port: Number(url.port || 80),
            })
          }
        }
        const disconnected = () => { ready = false }
        messages.on('message', receive)
        messages.on('disconnect', disconnected)
        server.httpServer?.once('close', () => {
          messages.off('message', receive)
          messages.off('disconnect', disconnected)
        })
      },
    },
  }
}

const routing = desktopBackendRouting()
const privateWorkspace = normalizePath(resolve(fileURLToPath(new URL('../workspace', import.meta.url))))

function archiveLicenses(): Plugin {
  const require = createRequire(import.meta.url)
  return {
    name: 'shadow-archive-licenses',
    generateBundle() {
      for (const name of ['License.txt', 'unRarLicense.txt']) {
        this.emitFile({ type: 'asset', fileName: `assets/7zip/${name}`, source: readFileSync(require.resolve(`7z-wasm/${name}`)) })
      }
      this.emitFile({ type: 'asset', fileName: 'assets/7zip/SOURCE.txt', source:
        '7z-wasm 1.2.0 (7-Zip 24.09), used without modifications.\n'
        + 'WASM wrapper, build scripts and patches: https://github.com/use-strict/7z-wasm/tree/v1.2.0\n'
        + '7-Zip source: https://www.7-zip.org/a/7z2409-src.tar.xz\n'
        + 'GNU LGPL 2.1: https://www.gnu.org/licenses/old-licenses/lgpl-2.1.html\n'
        + 'The unRAR code must not be used to develop a RAR-compatible archiver.\n' })
    },
  }
}

export default defineConfig({
  base: './',
  // Component tests that use configFile:false may rebuild Vite's default cache.
  // Keep the running app's optimized modules out of that shared directory.
  cacheDir: 'node_modules/.vite-shadow-app',
  plugins: [routing.plugin, {
    // The bundled WebView must boot on LAN even when public DNS or Google
    // Fonts is unreachable. A stylesheet blocks the module that opens Iroh.
    name: 'shadow-offline-mobile-entry',
    apply: (_config, env) => env.mode === 'mobile',
    transformIndexHtml(html) {
      return html.replace(/<link\b[^>]*\bhref=["']https:\/\/fonts\.(?:googleapis|gstatic)\.com(?:\/[^"']*)?["'][^>]*>/gi, '')
    },
  }, {
    // Bundle only the trusted browser worker, even when pnpm skipped postinstall.
    name: 'shadow-playground-worker-source', buildStart() {
      execFileSync(process.execPath, [fileURLToPath(new URL('../packages/three-playground/generate.mjs', import.meta.url))])
    },
  }, pdfViewerAssets(), archiveLicenses(), vue(), UnoCSS({
    configFile: fileURLToPath(new URL('./unocss.config.ts', import.meta.url)),
  })],
  // Lazy Shiki entrypoints must be in the initial optimizer batch, not discovered
  // while a file preview is opening (which invalidates already served import URLs).
  optimizeDeps: { include: highlightingDeps, exclude: ['emf-converter'] },
  worker: { format: 'es' },
  build: { rollupOptions: { external: ['@napi-rs/canvas'] } },
  server: {
    host: process.env.VITE_DEV_HOST ?? '127.0.0.1',
    port: 5273,
    strictPort: true,
    proxy: routing.proxy,
    fs: {
      deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/.pin', '**/bot.config.json', `${privateWorkspace}/**`],
    },
  },
})
