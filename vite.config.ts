import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The dev server proxies API + WebSocket traffic to the Express/Socket.IO relay
// on :8787. In production the relay serves the built dist/ folder itself.
export default defineConfig({
  plugins: [react()],
  server: {
    host: true,
    port: 5173,
    strictPort: false,
    proxy: {
      '/api': {
        target: 'http://localhost:8787',
        changeOrigin: false,
      },
      '/socket.io': {
        target: 'http://localhost:8787',
        ws: true,
        changeOrigin: false,
      },
    },
  },
  preview: {
    host: true,
    port: 4173,
  },
  build: {
    target: 'es2022',
    sourcemap: false,
    cssCodeSplit: true,
    // Keep fonts and images as real files so the strict CSP (font-src 'self')
    // never has to allow data: URIs.
    assetsInlineLimit: 0,
  },
});
