import { defineConfig } from 'vite';

// Node side: Electron main process + a headless agent (no Electron) used for
// tests and browser-only demos.
export default defineConfig({
  build: {
    ssr: true,
    target: 'node22',
    outDir: 'dist-electron',
    emptyOutDir: true,
    rolldownOptions: {
      input: { main: 'electron/main.ts', headless: 'agent/headless.ts' },
      output: { format: 'es', entryFileNames: '[name].js', chunkFileNames: 'chunks/[name]-[hash].js' },
      external: ['electron'],
    },
  },
});
