import { defineConfig } from 'vite';
import { resolve } from 'node:path';

// index.html = Google 3D 版 / world.html = 自作ワールド版(API キー不要)
export default defineConfig({
  build: {
    chunkSizeWarningLimit: 900, // three.js が約640KB(gzip 164KB)
    rollupOptions: {
      input: { main: resolve(__dirname, 'index.html'), world: resolve(__dirname, 'world.html') },
    },
  },
});
