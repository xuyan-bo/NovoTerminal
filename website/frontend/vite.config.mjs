import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 官网前端是独立工程：root 指向本目录，产物为 website/frontend/dist，由后端一体托管。
// 截图素材位于仓库根 screenshots/，开发期需要把文件访问范围放宽到仓库根。
const websiteRoot = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = path.resolve(websiteRoot, '../..');

export default defineConfig({
  plugins: [vue()],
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
