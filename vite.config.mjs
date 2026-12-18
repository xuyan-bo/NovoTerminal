import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import path from 'path';
import { readFileSync } from 'fs';

const pkg = JSON.parse(readFileSync(path.resolve(import.meta.dirname, 'package.json'), 'utf-8'));

export default defineConfig({
  plugins: [
    vue(),
    {
      name: 'boot-theme',
      // 保持经典脚本在样式与应用加载前同步执行。
      transformIndexHtml: {
        order: 'post',
        handler: (html) => html.replace('</title>', '</title>\n    <script src="./boot-theme.js"></script>'),
      },
    },
  ],
  base: './',
  root: path.resolve(import.meta.dirname),
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname),
    },
  },
  publicDir: 'public',
  define: {
    'import.meta.env.VITE_APP_VERSION': JSON.stringify(pkg.version),
    'import.meta.env.VITE_HOMEPAGE': JSON.stringify(pkg.homepage),
    'import.meta.env.VITE_GITEE': JSON.stringify(pkg.gitee || ''),
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    assetsDir: 'assets',
    target: 'es2022',
    chunkSizeWarningLimit: 1500,
    rollupOptions: {
      output: {
        // Vite 8 起 manualChunks 的函数形式已弃用，改用 Rolldown 的分组语法：
        // 命中分组的模块进独立 chunk，没有命中的走默认拆分（与原来的函数等价）
        codeSplitting: {
          groups: [
            { name: 'element-plus', test: /node_modules[\\/](?:@element-plus|element-plus)[\\/]/ },
            { name: 'echarts', test: /node_modules[\\/]echarts[\\/]/ },
            { name: 'xterm', test: /node_modules[\\/]@xterm[\\/]/ },
            { name: 'novnc', test: /node_modules[\\/](?:@novnc|novnc)[\\/]/ },
            { name: 'ironrdp', test: /node_modules[\\/]ironrdp/ },
            { name: 'marked', test: /node_modules[\\/]marked[\\/]/ },
          ],
        },
      },
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
  },
  // 只跑 tests/ 下的单测：references/ 是本地克隆的第三方仓库（已 gitignore），
  // 它的 bun:test 用例不能进 Vitest 的扫描范围。
  test: {
    include: ['tests/**/*.test.js'],
    setupFiles: ['tests/setup.js'],
    environment: 'node',
  },
});
