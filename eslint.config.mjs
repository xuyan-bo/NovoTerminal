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
      'website/dist/**',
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
    // 主进程与脚本是 CommonJS；vitest 的测试文件仍是 ESM，用 ignores 排除这条覆盖
    files: ['electron/**/*.js', 'scripts/**/*.cjs'],
    ignores: ['electron/**/*.test.js'],
    languageOptions: { sourceType: 'commonjs' },
  },
  {
    // electron/ipc/ 的模块只通过 ctx 拿主进程状态：漏写一项就是运行期的 ReferenceError，
    // 这里用 no-undef 兜住（其它老文件暂不开启，避免一次性刷出大量历史遗留）
    files: ['electron/ipc/**/*.js'],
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
    // 只开了 3 条规则，存量代码里针对其它规则的 eslint-disable 注释不应变成噪声
    linterOptions: { reportUnusedDisableDirectives: 'off' },
  },
];
