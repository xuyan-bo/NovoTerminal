/**
 * ESLint 只负责「机器能判死的低级错误」，不承载格式风格（仓库没有 Prettier，也不打算引入）。
 * 三条规则都是 warn：存量代码里本就有一批未用变量与空 catch，先把清单跑出来，
 * 不让 lint 因为历史欠账直接红掉；新代码里的这三类问题应在评审时清零。
 * .vue 文件需要 vue-eslint-parser，未引入，因此不在 lint 范围内，语法检查仍走 vue/compiler-sfc。
 */
export default [
  {
    ignores: [
      'node_modules/**',
      'dist/**',
      'tmp/**',
      'release/**',
      'website/frontend/dist/**',
      'build/**',
      'screenshots/**',
      // 本地克隆的第三方参考仓库（已 gitignore），它自带 ESLint 配置与未安装的插件
      'references/**',
      '**/*.vue',
    ],
  },
  {
    files: ['**/*.js', '**/*.cjs', '**/*.mjs'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
    },
    rules: {
      // 未使用的变量/参数/导入：忽略剩余项解构（`const { a, ...rest } = x`）
      'no-unused-vars': ['warn', { args: 'after-used', ignoreRestSiblings: true, caughtErrors: 'none' }],
      // 空 catch 是仓库里最多的历史写法（大量「尽力而为」的清理），这里允许带注释与空 catch
      'no-empty': ['warn', { allowEmptyCatch: true }],
      // 一条语句拆成两行那种事故的反面：两个语句挤在同一行
      'no-multi-spaces': ['warn', { ignoreEOLComments: true }],
    },
  },
  {
    // 主进程与脚本是 CommonJS；tests/ 下的 vitest 测试文件是 ESM，不在这条覆盖范围内
    files: ['scripts/**/*.cjs'],
    languageOptions: { sourceType: 'commonjs' },
  },
  {
    files: ['electron/**/*.js'],
    languageOptions: {
      sourceType: 'commonjs',
      globals: {
        require: 'readonly',
        module: 'writable',
        exports: 'writable',
        process: 'readonly',
        Buffer: 'readonly',
        console: 'readonly',
        __dirname: 'readonly',
        __filename: 'readonly',
        URL: 'readonly',
        AbortController: 'readonly',
        AbortSignal: 'readonly',
        fetch: 'readonly',
        Headers: 'readonly',
        Request: 'readonly',
        Response: 'readonly',
        queueMicrotask: 'readonly',
        structuredClone: 'readonly',
        TextDecoder: 'readonly',
        TextDecoderStream: 'readonly',
        TextEncoder: 'readonly',
        TransformStream: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        setInterval: 'readonly',
        clearInterval: 'readonly',
        setImmediate: 'readonly',
        clearImmediate: 'readonly',
      },
    },
    rules: { 'no-undef': 'error' },
  },
  {
    files: ['src/**/*.js'],
    languageOptions: {
      globals: {
        window: 'readonly', document: 'readonly', self: 'readonly', navigator: 'readonly',
        location: 'readonly', localStorage: 'readonly', console: 'readonly', crypto: 'readonly',
        performance: 'readonly', getComputedStyle: 'readonly', ResizeObserver: 'readonly',
        setTimeout: 'readonly', clearTimeout: 'readonly', setInterval: 'readonly', clearInterval: 'readonly',
        requestAnimationFrame: 'readonly', cancelAnimationFrame: 'readonly',
        TextDecoder: 'readonly', FileReader: 'readonly', AbortController: 'readonly', URL: 'readonly',
      },
    },
    rules: { 'no-undef': 'error' },
  },
  {
    linterOptions: { reportUnusedDisableDirectives: 'off' },
  },
];
