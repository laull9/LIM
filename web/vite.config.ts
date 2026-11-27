import tailwindcss from '@tailwindcss/vite'
import react, { reactCompilerPreset } from '@vitejs/plugin-react'
import babel from '@rolldown/plugin-babel'
import { defineConfig } from 'vite'

const target = process.env.LIM_SERVER_URL ?? 'http://127.0.0.1:7400'
const proxy = { '/rpc': target, '/v1/': { target, ws: true } }

export default defineConfig({
  plugins: [
    react(),
    babel({ presets: [reactCompilerPreset()] }),
    tailwindcss(),
  ],
  build: {
    rolldownOptions: {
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
})
