<div align="center">

<img src="src/assets/logo.svg" alt="NovoTerminal" width="96" />

# NovoTerminal v1.0.0

会思考的运维终端 · SSH / Telnet / RDP / VNC / SFTP · An ops terminal that thinks

[![license](https://img.shields.io/badge/license-Apache--2.0-green)](./LICENSE)
![platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey)
![release](https://img.shields.io/badge/release-GitHub-blue)

</div>

---

## 中文

### 一、简介

平时项目开发过程中各种类型的服务器资源杂乱，需要用多种工具协同管理，一直想做一个能够统一管理的终端工具，于是便有了 NovoTerminal，支持个性化资产管理，凭证管理，访问方式灵活配置，目前支持 SSH、Telnet、RDP、VNC、SFTP 五种访问方式，SSH内置Agent运维助手、服务器监控面板，同时支持个性化调色盘，与服务器有关的一切都可以交给它。后续会增加更多新的协议支持与功能，敬请期待。

**技术栈**

| 分类 | 选型 |
| --- | --- |
| 运行时 | Electron · Node.js |
| 前端 | Vue 3 · Element Plus |
| 构建 | Vite |
| AI 引擎 | Pi |
| SSH 终端 | xterm.js · ssh2 |
| RDP 引擎 | IronRDP (WASM) |
| VNC 引擎 | noVNC |

### 二、功能介绍

#### 1. 首页与个性化

首页是可拖拽、可缩放的看板，默认摆放资产总览、最近连接、本机信息、模型用量统计与资产性能监控五个卡片，卡片库另有操作审计可随时加入；支持浅色和深色两种主题自由切换，内置多种字体可供选择。

<div align="center">
  <img src="screenshots/home-dark.png" alt="深色主题首页" width="49%" />
  <img src="screenshots/home-light.avif" alt="浅色主题首页" width="49%" />
</div>

#### 2. 凭证管理

支持维护账号密码和私钥两种凭据，维护后资产中引用即可使用，编辑查看密码需要经过系统认证，凭据加密落库，安全性可靠。

<div align="center">
  <img src="screenshots/credentials-1.png" alt="凭证管理" width="49%" />
  <img src="screenshots/credentials-2.png" alt="系统认证" width="49%" />
</div>

#### 3. 自定义分组与资产树

支持维护多级分组，随心管理资产，支持分组与资产拖动排序。

<div align="center">
  <img src="screenshots/asset-tree.png" alt="分组与资产树" width="309" />
</div>

#### 4. 资产管理

资产凭据支持手动输入、引用凭据管理中的凭据，访问方式随心配置。

<div align="center">
  <img src="screenshots/asset.png" alt="资产管理" width="45%" />
</div>

#### 5. SSH 协议

支持自定义终端配色，内置监控面板及 Agent 运维助手。Telnet 与 SSH 共用同一套终端视图与配色。

<div align="center">
  <img src="screenshots/ssh-2.png" alt="SSH 监控面板" width="49%" />
  <img src="screenshots/ssh-3.avif" alt="SSH Agent 运维助手" width="49%" />
  <img src="screenshots/ssh-1.avif" alt="SSH 终端配色" width="49%" />
</div>

#### 6. RDP 协议

支持多种引擎可选，内置 IronRDP 引擎，支持 mstsc、wfreerdp 客户端访问，多平台随心配。

<div align="center">
  <img src="screenshots/rdp-1.avif" alt="RDP 内置引擎桌面" width="49%" />
  <img src="screenshots/rdp-2.png" alt="RDP 外部客户端桌面" width="40%" />
  <img src="screenshots/rdp-3.png" alt="RDP 客户端程序配置" width="49%" />
</div>

#### 7. VNC 协议

Linux 共享桌面。

<div align="center">
  <img src="screenshots/vnc-1.avif" alt="VNC 远程桌面" width="49%" />
  <img src="screenshots/vnc-2.png" alt="VNC 高级设置" width="33%" />
</div>

#### 8. SFTP 文件管理

支持在线文件编辑，文件及文件夹传输，目标服务器多页签管理。

<div align="center">
  <img src="screenshots/sftp.avif" alt="SFTP 文件管理" width="80%" />
</div>

#### 9. 百变页签栏

浏览器式页签治理，可随心拖出任意页签，多屏幕协同好帮手。

<div align="center">
  <img src="screenshots/tabs.png" alt="页签拖出独立窗口" width="80%" />
</div>

#### 10. 运行日志

所有操作均有记录，日志数据脱敏处理，密码及凭据绝不进入日志。

<div align="center">
  <img src="screenshots/logs.png" alt="运行日志" width="80%" />
</div>

#### 11. 设置

- 支持双语切换，主题切换，字体切换，等个性化设置
- 备份导出与导入，迁移无忧
- AI 助手由 Pi 驱动，支持 OpenAI Chat Completions 和 Anthropic Messages 兼容服务，也支持 Ollama 等本地模型
- Pi 管理模型消息窗口、自动与手动压缩及会话恢复，聊天记录包含完整的可回看内容

<div align="center">
  <img src="screenshots/settings-1.png" alt="通用设置" width="32%" />
  <img src="screenshots/settings-2.png" alt="数据与备份" width="32%" />
  <img src="screenshots/settings-3.png" alt="AI 助手设置" width="32%" />
</div>

### 三、运行环境与构建

**运行环境**

| 项目 | 要求 |
| --- | --- |
| Node.js | 22.19 或更高的 22.x 版本，或 24 及以上 |
| 包管理 | npm（随 Node.js 发行） |
| 操作系统 | Windows 10 及以上、macOS 13 及以上、主流 Linux 发行版；x64 与 arm64 |
| macOS 额外 | Xcode Command Line Tools（编译系统身份认证组件） |
| Linux 认证额外 | 查看凭证、导入/导出备份需 polkit / pkexec 及可用的认证代理 |
| Linux 打包额外 | `apt-get install -y binutils`；打 AppImage 还需 `mksquashfs` |

**本地运行**

```bash
# 1. 安装依赖
npm install

# 2. 开发：开两个终端，先起 Vite 再起 Electron
npm run dev          # Vite @ http://127.0.0.1:5173
npm run electron     # 另一个终端，连接 dev server

# 3. 生产预览：先构建渲染层，再启动 Electron
npm start
```

**外部 SSH 唤起**

安装打包版后，在「设置 → 常规」底部打开「SSH 默认终端」开关。系统及浏览器允许打开外部应用后，可通过 `ssh://user@gateway.example.com:2222` 唤起。Linux 需要桌面环境已集成应用的 `.desktop` 文件，直接解压的便携版本可能需要先完成桌面集成。

也可以直接传入命令行参数（将程序路径替换为实际安装路径）：

```text
NovoTerminal.exe ssh://user@gateway.example.com:2222
NovoTerminal.exe user@gateway.example.com -p 2222
NovoTerminal.exe -ssh gateway.example.com -P 2222 -l user
NovoTerminal.exe -i "C:\keys\example_key" -l user gateway.example.com
```

支持 `-p` / `-P`、`-l`、`-i`、`-pw`，以及 `-p2222`、`-luser` 等紧凑参数；`-ssh`、`-2`、`-t` 可作为 SSH 终端标记。`-pw` 仅用于兼容调用工具，命令行密码可能被本机进程查看，建议省略并在客户端输入。URL 不接受密码、查询参数或远程命令；不支持的命令行参数会拒绝整次请求，不执行远程命令或本地脚本。

外部连接仅作为内存临时会话，关闭页签后释放；不写入资产、凭据、最近连接及首页统计/连接动态，不开放 SFTP、监控和 AI。正常主机密钥校验与技术日志保留，日志不记录完整唤起参数或凭据。

**打包发布**

```bash
npm run pack:win     # Windows：nsis，x64 与 arm64 各一份
npm run pack:mac     # macOS：dmg + zip（arm64 / x64），需在 macOS 执行
npm run pack:linux   # Linux：AppImage + tar.xz（x64 / arm64），需在 Linux 执行
```

产物输出到 `release/`（已 gitignore，不入库）。CI（`.github/workflows/ci.yml`）在每次 push 与 PR 时用 Node 24 + `npm ci` 跑 `npm run lint` 与 `npm test`；三个平台的安装包仍由维护者在对应物理机或虚拟机上手工打包并人工验证，CI 不打包、不发布。发新版时在 GitHub 创建发行版、上传安装包，标签用 `x.y.z`，同时把 `package.json` 的 `version` 升到同一版本。

国内网络安装 Electron 或 electron-builder 二进制慢时，先设置镜像：

```bash
export ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
export ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/
```

**其他命令**

| 命令 | 说明 |
| --- | --- |
| `npm run build:renderer` | 生产渲染构建，会生成 `dist/`，不是轻量语法检查 |
| `npm run build:auth:mac` | 仅在 macOS 编译认证组件到 `build/auth` |
| `npm run lint` | ESLint 10 静态检查，覆盖 `.js`/`.cjs`/`.mjs`（`.vue` 不在范围内，其语法由 `vue/compiler-sfc` 在构建时检查） |
| `npm test` | Vitest 单元测试，覆盖渲染端纯函数与主进程的 AI、资产存储模块 |

改代码前请阅读根目录 [`AGENTS.md`](./AGENTS.md)；本 README 与代码不一致时以代码为准。

---

## English

### 1. Introduction

Server resources scattered across projects are messy and usually need several tools side by side. We wanted one terminal that manages them all, so NovoTerminal was born: personalised asset management, credential management, flexibly configured access methods, and five ways in today — SSH, Telnet, RDP, VNC and SFTP. SSH ships with a built-in Agent ops assistant and a server monitoring panel, plus a customisable colour palette, so anything related to a server can be handed over to it. More protocols and features are coming — stay tuned.

**Technology stack**

| Category | Choice |
| --- | --- |
| Runtime | Electron · Node.js |
| Frontend | Vue 3 · Element Plus |
| Build | Vite |
| AI engine | Pi |
| SSH terminal | xterm.js · ssh2 |
| RDP engine | IronRDP (WASM) |
| VNC engine | noVNC |

### 2. Features

#### 1. Home & personalisation

The home screen is a draggable, resizable dashboard that starts with five widgets — asset overview, recent connections, local machine info, model usage and asset performance monitoring — plus an audit-log widget available from the card library. Switch freely between light and dark themes, with several built-in fonts to choose from.

<div align="center">
  <img src="screenshots/home-dark.png" alt="Home, dark theme" width="49%" />
  <img src="screenshots/home-light.avif" alt="Home, light theme" width="49%" />
</div>

#### 2. Credential management

Keep password and private-key credentials in one place and reference them from your assets. Viewing or editing a password requires system authentication, and credentials are encrypted before they are stored.

<div align="center">
  <img src="screenshots/credentials-1.png" alt="Credentials" width="49%" />
  <img src="screenshots/credentials-2.png" alt="System authentication" width="49%" />
</div>

#### 3. Custom groups & asset tree

Maintain multi-level groups, organise assets however you like, and drag groups or assets to reorder them.

<div align="center">
  <img src="screenshots/asset-tree.png" alt="Groups and asset tree" width="309" />
</div>

#### 4. Asset management

An asset's credential can be entered manually or referenced from credential management, and every access method is configured per asset.

<div align="center">
  <img src="screenshots/asset.png" alt="Asset management" width="45%" />
</div>

#### 5. SSH

Custom terminal colour schemes, plus a built-in monitoring panel and the Agent ops assistant. Telnet shares the same terminal view and colour schemes.

<div align="center">
  <img src="screenshots/ssh-2.png" alt="SSH monitoring panel" width="49%" />
  <img src="screenshots/ssh-3.avif" alt="SSH Agent assistant" width="49%" />
  <img src="screenshots/ssh-1.avif" alt="SSH terminal theme" width="49%" />
</div>

#### 6. RDP

Several engines to pick from: the built-in IronRDP engine together with the mstsc and wfreerdp clients — configure freely on every platform.

<div align="center">
  <img src="screenshots/rdp-1.avif" alt="Built-in RDP desktop" width="49%" />
  <img src="screenshots/rdp-2.png" alt="External RDP client window" width="40%" />
  <img src="screenshots/rdp-3.png" alt="RDP client settings" width="49%" />
</div>

#### 7. VNC

Shared Linux desktops.

<div align="center">
  <img src="screenshots/vnc-1.avif" alt="VNC desktop" width="49%" />
  <img src="screenshots/vnc-2.png" alt="VNC advanced settings" width="33%" />
</div>

#### 8. SFTP file management

Edit files online, transfer files and whole folders, and manage several target servers through tabs.

<div align="center">
  <img src="screenshots/sftp.avif" alt="SFTP file management" width="80%" />
</div>

#### 9. Flexible tab bar

Browser-style tab management: drag any session tab out of the bar into its own window — a great companion for multi-monitor work.

<div align="center">
  <img src="screenshots/tabs.png" alt="Detached session window" width="80%" />
</div>

#### 10. Runtime logs

Every operation is recorded, and log data is scrubbed — passwords and credentials never enter the logs.

<div align="center">
  <img src="screenshots/logs.png" alt="Runtime logs" width="80%" />
</div>

#### 11. Settings

- Bilingual UI, theme and font switching, and other personalisation
- Backup export and import, so migrating is easy
- Pi-powered AI assistant with OpenAI Chat Completions and Anthropic Messages compatibility, including local providers such as Ollama

<div align="center">
  <img src="screenshots/settings-1.png" alt="General settings" width="32%" />
  <img src="screenshots/settings-2.png" alt="Data and backup" width="32%" />
  <img src="screenshots/settings-3.png" alt="AI assistant settings" width="32%" />
</div>

### 3. Environment & build

**Requirements**

| Item | Requirement |
| --- | --- |
| Node.js | 22.19 or later in the 22.x line, or 24 and above |
| Package manager | npm (ships with Node.js) |
| OS | Windows 10+, macOS 13+, mainstream Linux distros; x64 and arm64 |
| macOS extra | Xcode Command Line Tools (builds the system authentication helper) |
| Linux authentication extra | polkit / pkexec with an available authentication agent to reveal credentials or import/export backups |
| Linux packaging extra | `apt-get install -y binutils`; `mksquashfs` for AppImage |

**Run locally**

```bash
# 1. Install dependencies
npm install

# 2. Development — two terminals: Vite first, then Electron
npm run dev          # Vite @ http://127.0.0.1:5173
npm run electron

# 3. Production preview: build the renderer, then run Electron
npm start
```

**External SSH launch**

After installing a packaged build, turn on **Default SSH terminal** at the bottom of **Settings → General**. Links such as `ssh://user@gateway.example.com:2222` can then open NovoTerminal, subject to the system and browser's external application settings. Linux requires desktop integration, and extracted portable builds may need their `.desktop` entry installed first.

The executable also accepts `user@host -p 2222`, `-ssh host -P 2222 -l user`, and `-i identity_file -l user host`. Supported options are `-p` / `-P`, `-l`, `-i`, `-pw`, including compact forms such as `-p2222`; `-ssh`, `-2` and `-t` identify an SSH terminal session. Prefer entering passwords in the client: `-pw` is provided for launcher compatibility and command-line secrets may be visible to local processes. URLs containing passwords, query parameters or remote commands, and unsupported command-line options, are rejected.

External connections remain in memory until their tabs close. They do not enter assets, credentials, recent connections, dashboard counts/activity or AI history. SFTP, monitoring and AI are unavailable for these sessions. Normal host-key verification and technical logging remain enabled; full launch arguments and credentials are not logged.

**Package**

```bash
npm run pack:win     # Windows: nsis, one per arch (x64 and arm64)
npm run pack:mac     # macOS: dmg + zip per arch — must run on macOS
npm run pack:linux   # Linux: AppImage + tar.xz, x64 and arm64 — must run on Linux
```

Artifacts land in the git-ignored `release/` directory. CI (`.github/workflows/ci.yml`) runs `npm run lint` and `npm test` with Node 24 + `npm ci` on every push and PR; it does not package or publish. Installers for each platform are still packaged by hand on the maintainer's own physical machine or VM and verified manually. To ship a release, create it on GitHub with a plain `x.y.z` tag, attach the installers and bump `package.json`'s `version` to match.

**Other commands**

| Command | Notes |
| --- | --- |
| `npm run build:renderer` | Production renderer build, generates `dist/`; not a syntax check |
| `npm run build:auth:mac` | Compiles the authentication helper into `build/auth`, macOS only |
| `npm run lint` | ESLint 10 static checks over `.js`/`.cjs`/`.mjs` (`.vue` is out of scope; its syntax is checked by `vue/compiler-sfc` at build time) |
| `npm test` | Vitest unit tests covering renderer pure functions plus the main-process AI and asset-store modules |

Read [`AGENTS.md`](./AGENTS.md) in the repository root before changing code; where this README and the code disagree, the code wins.

## License

Apache-2.0 — see [LICENSE](./LICENSE).
