import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Web UIs served by the agent: phone app (/), desktop window (/desk.html),
// hidden screen streamer (/streamer.html).
export default defineConfig({
  plugins: [react()],
  build: {
    target: 'es2020',
    outDir: 'dist',
    rolldownOptions: {
      input: { index: 'index.html', desk: 'desk.html', streamer: 'streamer.html' },
    },
  },
  test: { environment: 'node', include: ['test/**/*.test.ts'] },
} as Parameters<typeof defineConfig>[0]);
