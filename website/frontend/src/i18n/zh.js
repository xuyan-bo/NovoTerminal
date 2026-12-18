export default {
  meta: {
    title: 'NovoTerminal — 会思考的运维终端',
    description: 'NovoTerminal 是开源桌面运维终端：SSH、Telnet、SFTP、RDP、VNC 五种访问方式共用一套资产与凭证，内置 AI 运维助手、实时性能监控与可编排看板，数据保存在本机。',
  },
  nav: {
    features: '核心能力',
    tour: '功能一览',
    security: '安全',
    faq: '常见问题',
    changelog: '更新日志',
    download: '下载',
    docs: '使用文档',
    github: 'GitHub 仓库',
    menu: '打开导航菜单',
    language: '切换语言',
    themeToLight: '切换到浅色主题',
    themeToDark: '切换到深色主题',
  },
  hero: {
    badge: 'v{version} 已发布 · Apache-2.0 开源',
    rot: ['[[会思考]]的运维终端', '[[多种协议]]尽在掌握', 'AI [[多资产协同管理]]', '高效运维从[[这里]]开始'],
    sub: '终端 / AI 双模式自由切换，SSH、Telnet、SFTP、RDP、VNC 五种访问方式一站管理',
    primary: '立即下载',
    tour: '功能详情',
    meta: ['Windows · macOS · Linux', 'x64 / arm64'],
    shotAlt: 'NovoTerminal 实机界面：{alt}',
    shots: {
      home: { label: '首页', alt: '首页看板与资产总览' },
      ai: { label: 'AI 模式', alt: 'AI 模式运维会话' },
      terminal: { label: '终端', alt: 'SSH 终端与自定义配色' },
      rdp: { label: 'RDP', alt: 'RDP 内置引擎远程桌面' },
      vnc: { label: 'VNC', alt: 'VNC 远程桌面' },
    },
  },
  features: {
    eyebrow: 'CORE CAPABILITIES',
    title: '核心能力',
    items: [
      {
        title: '终端 / AI 双模式',
        body: '终端与 AI 一键切换，AI 工作台托管全部资产：并行探查、批量执行并复核',
        tag: '多资产 AI 托管',
        more: '三档命令审批 · 子代理并行 · 技能扩展 · 跨机传输',
      },
      {
        title: '五种访问方式统一接入',
        body: 'SSH、Telnet、SFTP、RDP、VNC 共用资产树与凭证库',
        tag: '五种协议',
        more: '独立端口与高级参数 · 内置 IronRDP / mstsc / FreeRDP · VNC 基于 noVNC',
      },
      {
        title: '凭证库与系统认证',
        body: '密码与私钥加密落盘，查看或修改需通过系统认证',
        tag: 'safeStorage',
        more: '主凭证 / 引用凭证 / 手动输入 · 连接前测试端口与认证 · 私钥仅加密存储',
      },
      {
        title: '可编排的首页看板',
        body: '六类组件自由摆放，拖动调整位置与大小，最近连接一键重连',
        tag: '6 类组件',
        more: '深浅主题 · 多资产监控轮播 · 本机资源与用量同屏',
      },
      {
        title: '会话内的实时性能监控',
        body: 'CPU、内存、磁盘与网络实时采样，与终端同屏显示',
        tag: 'Linux · macOS · Windows',
        more: '核心 / 负载 / 分区 / 磁盘读写 · 采样间隔可调 · 断线自动暂停',
      },
      {
        title: 'SFTP 文件管理',
        body: '双栏面板与传输队列，支持递归传输与在线编辑',
        tag: '双栏 · 队列',
        more: '并发 / 分块 / 压缩可调 · 覆盖策略可选 · 多服务器页签并行',
      },
      {
        title: '页签、分屏与独立窗口',
        body: '页签可拖出独立窗口、跨窗口搬运，窗口内可自由分屏',
        tag: '跨窗口 · 任意分屏',
        more: '左右 / 上下递归分屏 · 拖动分隔条调整比例 · 重复打开只激活不重建连接',
      },
      {
        title: '自定义快捷键',
        body: '四组键位可自由修改，保存前自动检测冲突',
        tag: '四组键位',
        more: '终端 / 应用 / 分屏 / 窗口快捷键 · 一键切换终端与 AI 模式',
      },
      {
        title: '运行日志与脱敏',
        body: '操作分级记录、关键字检索，敏感字段自动脱敏',
        tag: '分级检索 · 脱敏',
        more: '密码与私钥不入日志 · 容量上限可调 · 连接与传输全程记录',
      },
    ],
  },
  tour: {
    eyebrow: 'PRODUCT TOUR',
    title: '功能一览',
    shotAlt: 'NovoTerminal 界面截图：{name} · {label}',
    items: {
      home: {
        nav: '首页看板',
        points: { dark: '深色主题', light: '浅色主题', layout: '自定义看板' },
      },
      ai: {
        nav: 'AI 模式',
        points: { chat: '对话与命令执行', multi: '多资产协同', plan: '计划模式与子 Agent', approval: '三档命令审批' },
      },
      ssh: {
        nav: 'SSH 终端',
        points: { terminal: '终端与配色', search: '查找与选区', jump: '跳板机与转发' },
      },
      remote: {
        nav: '远程桌面',
        points: { rdp: 'RDP 内置引擎', rdpConfig: 'RDP 客户端配置', vnc: 'VNC 桌面', vncConfig: 'VNC 高级设置' },
      },
      sftp: {
        nav: 'SFTP 文件',
        points: { panel: '双栏文件面板', queue: '传输队列', edit: '在线编辑' },
      },
      monitor: {
        nav: '性能监控',
        points: { panel: '性能监控面板', rotate: '多资产监控轮播' },
      },
      assets: {
        nav: '资产与凭证',
        points: { tree: '分组与资产树', asset: '资产与访问方式', credentials1: '凭证管理', credentials2: '系统身份认证' },
      },
      tabs: {
        nav: '页签与分屏',
        points: { split: '页签拆分', detach: '独立窗口' },
      },
      personalize: {
        nav: '个性化',
        points: { colors: '配色盘', font: '字体与缩放', scroll: '回滚行数' },
      },
      shortcuts: {
        nav: '快捷键',
        points: { groups: '四组键位', conflict: '冲突检测' },
      },
      settings: {
        nav: '设置',
        points: { general: '通用设置', data: '数据与备份', ai: 'AI 助手设置' },
      },
      logs: {
        nav: '日志',
        points: { logs: '运行日志' },
      },
    },
  },
  security: {
    eyebrow: 'SECURITY & PRIVACY',
    title: '安全',
    lead: '资产、凭据、会话与日志全部本地存储，连接直连目标主机',
    items: [
      { title: '凭据加密落盘', body: '只以系统级加密写入，加密不可用时拒绝保存，不落明文' },
      { title: '敏感操作需系统认证', body: '查看密码、API Key 与导入导出备份均需系统认证' },
      { title: '备份文件强加密', body: 'scrypt 派生密钥、AES-256-GCM 加密，按类别导出' },
      { title: '日志脱敏', body: '连接、传输与 AI 调用全程记录，密码与私钥不入日志' },
      { title: '主机密钥校验', body: '首次询问、自动接受、严格校验三档，拒绝静默信任' },
      { title: '模型与数据边界', body: 'API Key 仅主进程使用；接本地模型时对话不出本机' },
    ],
  },
  download: {
    eyebrow: 'DOWNLOAD',
    title: '选择你的平台',
    versionLabel: '最新版本',
    loading: '正在读取最新版本…',
    failed: '未能读取 Releases 信息，可前往发布页手动选择',
    assetsLabel: '全部安装包',
    current: '当前系统',
    fallbackBtn: '前往发布页',
    fallbackGithub: 'GitHub 发布页',
    fallbackGitee: 'Gitee 发布页',
    os: {
      win: {
        name: 'Windows',
        button: '下载 Windows 版',
      },
      mac: {
        name: 'macOS',
        button: '下载 macOS 版',
      },
      linux: {
        name: 'Linux',
        button: '下载 Linux 版',
      },
    },
  },
  faq: {
    eyebrow: 'FAQ',
    title: '常见问题',
    items: [
      {
        q: '资产、凭据和日志存在哪里？会上传吗？',
        a: '保存在本机应用数据目录（路径可在「设置 → 数据」修改），由系统级加密保护。会话直连目标主机；AI 请求只发往你配置的模型服务。',
      },
      {
        q: '是否免费？有没有功能限制？',
        a: 'Apache-2.0 开源，全部已发布功能免费，没有订阅、席位或连接数限制。',
      },
      {
        q: 'RDP 需要自己装客户端吗？',
        a: '不需要。内置 IronRDP（WASM）可直接连接，支持多屏、剪贴板、/admin 与 NLA；也可切换 mstsc 或 FreeRDP（wfreerdp / xfreerdp，需自行安装）。',
      },
      {
        q: 'AI 会不会擅自执行危险命令？',
        a: '默认「询问审批」，每条命令都需你允许；「自动审批」只放行只读命令；「完全访问」需二次确认。执行记录保留在会话中，可回看。',
      },
      {
        q: '支持哪些模型服务？',
        a: '任何兼容 OpenAI 标准协议的服务商，以及 Ollama 等本地模型。可为模型设置上下文窗口、图片输入与思考模式，用量在界面实时可见。',
      },
      {
        q: '监控面板对服务器有什么要求？',
        a: '账户需具备远程命令执行权限，系统需为 Linux、macOS 或 Windows。采样间隔可调，断线自动暂停，重连后继续。',
      },
      {
        q: '如何更新到新版本？',
        a: '启动时自动检查（可关闭），也可在「设置 → 关于」手动检测，或从本页进入发布页下载。更新不会清空资产与凭据。',
      },
    ],
  },
  cta: {
    eyebrow: 'OPEN SOURCE',
    title: '开源、免费，欢迎一起打磨',
    body: 'Apache-2.0 开源，遇到问题欢迎提 Issue',
    github: '访问 GitHub 仓库',
    gitee: '访问 Gitee 仓库',
    releases: '查看全部版本',
  },
  footer: {
    copyright: '© {year} NovoTerminal · 保留所有权利',
    tagline: '会思考的运维终端',
    icp: '京ICP备2023023711号-1',
    backTop: '回到顶部',
  },
  changelog: {
    title: '更新日志',
    close: '关闭更新日志',
    loading: '正在读取发布记录…',
    offline: '当前无法读取 GitHub API，联网后重新打开即可获取真实版本',
    count: '共 {count} 条',
    latest: 'LATEST',
    empty: '暂无发布记录',
    emptyBody: '暂无更新说明',
    viewRelease: '查看发布详情',
    truncated: '…（完整内容请查看 GitHub）',
  },
};
