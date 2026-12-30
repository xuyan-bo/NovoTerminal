export default {
  meta: {
    title: 'NovoTerminal · 会思考的运维终端',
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
    titles: ['[[会思考]]的运维终端', '[[多种协议]]尽在掌握', 'AI [[多服务器协同运维]]', '高效运维从[[这里]]开始'],
    sub: '终端 / AI 双模式自由切换，SSH、Telnet、SFTP、RDP、VNC 五种访问方式一站管理',
    primary: '立即下载',
    tour: '功能详情',
    meta: ['Windows · macOS · Linux', 'x64 / arm64'],
    shotAlt: 'NovoTerminal 实机界面：{alt}',
    carousel: { label: '功能演示轮播', previous: '上一张', next: '下一张', goTo: '切换到{label}' },
    shots: {
      home: { label: '首页看板', detail: '多种组件自定义编排，模型用量，资产监控一屏掌握', alt: '首页看板与资产总览' },
      ai: { label: 'AI 模式', detail: '多资产协同控制，集群部署、运维轻松搞定', alt: 'AI 模式运维会话' },
      terminal: { label: '终端模式', detail: 'SSH终端，内置侧栏AI助手，快捷监控', alt: 'SSH 终端与实时性能监控' },
      rdp: { label: 'RDP', detail: '直接连接 Windows 桌面，支持自选RDP客户端', alt: 'RDP 内置引擎远程桌面' },
      vnc: { label: 'VNC', detail: 'VNC远程桌面，图形化桌面快捷操作', alt: 'VNC 远程桌面' },
      sftp: { label: 'SFTP', detail: '双栏浏览本机与服务器文件，高效文件传输', alt: 'SFTP 本机与服务器文件面板' },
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
        body: '六类组件自由摆放，拖动调整位置与大小，定制属于你的首页',
        tag: '6 类组件',
        more: '深浅主题 · 多资产监控轮播 · 本机资源与用量同屏',
      },
      {
        title: '个性化',
        body: '切换深浅主题，自定义主题色和背景',
        tag: '自定义外观',
        more: '界面字体与缩放可调 · 外观设置即时预览',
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
        body: '四组键位可自由修改，快捷操作一键切换',
        tag: '四组键位',
        more: '应用与窗口 / 页签与会话 / 内容操作 / 分屏布局快捷键 · 一键切换终端与 AI 模式',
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
    shotAlt: 'NovoTerminal 界面截图 · {name}',
    items: {
      home: {
        nav: '首页看板',
        points: {
          layout: {
            label: '自定义看板',
            description: '长按鼠标右键，自定义添加组件，拖拽调整位置和大小，定制自己的首页。',
          },
          monitor: {
            label: '多资产监控',
            description: '把多台资产加入看板，在首页查看各主机的实时性能。',
          },
          widgets: {
            label: '其他组件',
            description: '从组件库添加模型用量、本机资源等组件，按需组合首页。',
          },
        },
      },
      credentials: {
        nav: '凭证管理',
        points: {
          manage: {
            label: '凭证管理',
            description: '在凭证库集中保存常用凭证，配置资产时直接引用。',
          },
          auth: {
            label: '系统认证',
            description: '查看密码或私钥等敏感信息时，通过操作系统验证身份。',
          },
        },
      },
      assets: {
        nav: '资产管理',
        points: {
          groups: {
            label: '多级分组',
            description: '按环境、项目或用途建立多级分组，组织资产树。',
          },
          sort: {
            label: '拖动排序',
            description: '在资产树中拖动资产或分组，调整排列顺序。',
          },
          access: {
            label: '资产管理',
            description: '为同一资产配置 SSH、RDP 等多种访问方式。',
          },
        },
      },
      ssh: {
        nav: 'SSH 终端',
        points: {
          translate: {
            label: 'AI 翻译',
            description: '选中终端文本，右键选择「AI 翻译」，对照查看原文与译文。',
          },
          explain: {
            label: 'AI 释义',
            description: '选中命令或报错，右键选择「AI 释义」，查看解释。',
          },
          search: {
            label: '全局搜索',
            description: '按关键词搜索当前终端的输出，在匹配结果之间跳转。',
          },
          assistant: {
            label: '侧栏 AI',
            description: '在终端旁向 AI 提问，结合当前会话排查问题。',
          },
          monitor: {
            label: '侧栏监控',
            description: '在 SSH 会话旁查看 CPU、内存、磁盘和网络指标。',
          },
        },
      },
      ai: {
        nav: 'AI 模式',
        points: {
          multi: {
            label: '多资产协同管理',
            description: '在一个会话中选择多台服务器，并行排查或执行批量任务。',
          },
          ask: {
            label: 'AI 提问',
            description: '围绕当前资产提问，在对话中查看 AI 的分析与回答。',
          },
          plan: {
            label: '计划模式',
            description: '在计划卡中查看任务步骤，以及待办、进行中和已完成的状态。',
          },
          agent: {
            label: '子 Agent 代理',
            description: '让子代理并行执行只读排查，在对话中查看各自的结果。',
          },
        },
      },
      remote: {
        nav: 'VNC 与 RDP',
        points: {
          vnc: {
            label: 'VNC 远程桌面',
            description: '在应用内查看和操作图形桌面，按需切换全屏。',
          },
          rdp: {
            label: 'RDP 远程桌面',
            description: '在应用页签中连接并操作 Windows 桌面。',
          },
          rdpConfig: {
            label: 'RDP 客户端选择',
            description: '在 RDP 高级设置中选择内置客户端，或按平台切换到 mstsc 或 FreeRDP。',
          },
        },
      },
      sftp: {
        nav: 'SFTP 文件管理',
        points: {
          transfer: {
            label: '双栏传输与任务队列',
            description: '在本机和服务器面板之间拖拽文件或目录，在队列中管理传输。',
          },
          edit: {
            label: '远程文件在线编辑',
            description: '用本机编辑器打开远程文件，保存后将修改传回服务器。',
          },
        },
      },
      workspace: {
        nav: '分屏与页签拆分',
        points: {
          split: {
            label: '多会话分屏',
            description: '把多个会话排在同一窗口，上下或左右分屏。',
          },
          detach: {
            label: '页签拖出与合回',
            description: '将会话页签拖到独立窗口，也可以拖回原窗口。',
          },
        },
      },
      models: {
        nav: 'AI 设置',
        points: {
          model: {
            label: '模型配置',
            description: '按接口类型添加模型服务，填写服务地址与 API Key，保存多个模型服务商。',
          },
          search: {
            label: '联网搜索',
            description: '开启联网搜索并选择搜索服务商，填写对应服务商的 API Key。',
          },
          approval: {
            label: '审批规则',
            description: '按操作与匹配资源自定义放行、询问或拒绝规则，并内置敏感文件的只读保护规则。',
          },
        },
      },
      personalize: {
        nav: '个性化',
        points: {
          theme: {
            label: '应用主题',
            description: '切换深色、浅色或跟随系统的界面主题，调整页面缩放与界面字体，自定义主题色、背景色和背景图片。',
          },
          terminal: {
            label: '终端配色',
            description: '从 Xshell 经典、Dracula、Solarized、Nord 等配色中挑选，也可自定义终端配色。',
          },
        },
      },
      shortcuts: {
        nav: '自定义快捷键',
        points: {
          shortcuts: {
            label: '自定义快捷键',
            description: '按应用与窗口、页签与会话、内容操作和分屏布局分组自定义键位，支持搜索与冲突检测。',
          },
        },
      },
      backup: {
        nav: '备份与恢复',
        points: {
          export: {
            label: '导出加密备份',
            description: '选择要备份的数据类别，设置密码并导出加密备份。',
          },
          restore: {
            label: '从备份恢复',
            description: '选择备份文件，输入备份密码并按导入流程恢复数据。',
          },
        },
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
        q: 'AI 助手支持接入哪些模型？',
        a: '支持使用 OpenAI Chat Completions 或 Anthropic Messages 接口的云端服务，也可通过兼容接口连接 Ollama 等本地服务。在 AI 设置中选择接口类型、填写服务地址并添加模型。',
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
