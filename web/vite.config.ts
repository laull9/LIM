import tailwindcss from '@tailwindcss/vite'
import react, { reactCompilerPreset } from '@vitejs/plugin-react'
import babel from '@rolldown/plugin-babel'
import { defineConfig, type ProxyOptions } from 'vite'

const target = process.env.LIM_SERVER_URL ?? 'http://127.0.0.1:7400'
const socketProxy: ProxyOptions = {
  target,
  ws: true,
  configure(proxy) {
    proxy.on('proxyReqWs', (request, _incoming, client) => {
      request.once('upgrade', (_response, upstream) => {
        // A late browser close acknowledgement cannot be written to an upstream that sent FIN.
        upstream.once('end', () => {
          if (!upstream.allowHalfOpen) {
            client.unpipe(upstream)
            client.resume()
          }
        })
      })
    })
  },
}
const proxy = { '/rpc': target, '/lim.rpc.v1.Chat/': target, '/v1/': socketProxy }

export default defineConfig(({ command, isPreview }) => {
  const bundledDev = command === 'serve' && !isPreview && process.env.VITEST !== 'true'
  return {
    plugins: [
      react(),
      ...(command === 'build' ? [babel({ presets: [reactCompilerPreset()] })] : []),
      tailwindcss(),
    ],
    experimental: { bundledDev },
    build: {
      // Compile dynamic imports at startup too. The browser still fetches their chunks on demand.
      rolldownOptions: bundledDev ? { experimental: { devMode: { lazy: false } } } : {
        output: {
          codeSplitting: {
            groups: [
              { name: 'react', test: /node_modules[/\\](react|react-dom|react-router|scheduler)[/\\]/ },
              { name: 'mls', test: /node_modules[/\\](ts-mls|@hpke)[/\\]/ },
              { name: 'storage-validation', test: /node_modules[/\\](dexie|dexie-react-hooks|zod)[/\\]/ },
              { name: 'ui', test: /node_modules[/\\](@radix-ui|react-virtuoso|lucide-react)[/\\]/ },
            ],
          },
        },
      },
    },
    server: { proxy },
    preview: { proxy },
  }
})
