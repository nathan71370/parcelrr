import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { inkrr } from '@azrodorza/inkrr/vite';

export default defineConfig({
  // Inkrr sets the theme and the language before first paint (inline script in <head>).
  plugins: [react(), inkrr({ app: 'parcelrr' })],
  server: {
    port: 5192,
    strictPort: true,
    host: true,
    proxy: { '/api': 'http://localhost:3012' },
  },
  build: { sourcemap: false },
  test: { environment: 'node', include: ['src/**/*.test.ts'] },
});
