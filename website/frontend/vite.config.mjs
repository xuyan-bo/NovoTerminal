import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 官网前端是独立工程：root 指向本目录，产物为 website/frontend/dist，由后端一体托管。
// 截图素材在官网根目录之外，开发期需显式监听新增和移除。
const websiteRoot = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = path.resolve(websiteRoot, '../..');

export default defineConfig({
  plugins: [
    vue(),
    {
      name: 'watch-tour-assets',
      configureServer(server) {
        server.watcher.add(path.join(repoRoot, 'screenshots'));
      },
    },
  ],
  root: websiteRoot,
  resolve: {
    alias: {
      '@': repoRoot,
    },
  },
  base: './',
  publicDir: 'public',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    assetsDir: 'assets',
    target: 'es2020',
    chunkSizeWarningLimit: 900,
  },
  server: {
    host: '127.0.0.1',
    port: 5174,
    strictPort: true,
    fs: { allow: [repoRoot] },
  },
});
