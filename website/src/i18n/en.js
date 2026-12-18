export default {
  meta: {
    title: 'NovoTerminal — A terminal that thinks',
    description: 'NovoTerminal is an open-source desktop operations terminal: SSH, Telnet, SFTP, RDP and VNC share one asset and credential library, with a built-in AI assistant, live performance monitoring and a customizable dashboard. Data stays on your machine.',
  },
  nav: {
    features: 'Features',
    tour: 'Feature tour',
    security: 'Security',
    faq: 'FAQ',
    changelog: 'Changelog',
    download: 'Download',
    docs: 'Documentation',
    github: 'GitHub repository',
    menu: 'Open navigation',
    language: 'Switch language',
    themeToLight: 'Switch to light theme',
    themeToDark: 'Switch to dark theme',
  },
  hero: {
    badge: 'v{version} released · Apache-2.0',
    rot: ['A terminal that [[thinks]]', 'All protocols, [[one app]]', 'AI [[multi-asset ops]]', 'Efficient ops start [[here]]'],
    sub: 'Switch freely between Terminal and AI modes, with SSH, Telnet, SFTP, RDP and VNC managed in one place',
    primary: 'Download now',
    tour: 'Feature details',
    meta: ['Windows · macOS · Linux', 'x64 / arm64'],
    shotAlt: 'NovoTerminal screenshot: {alt}',
    shots: {
      home: { label: 'Dashboard', alt: 'Dashboard with assets and status overview' },
      ai: { label: 'AI mode', alt: 'AI mode session' },
      terminal: { label: 'Terminal', alt: 'SSH terminal with a custom color scheme' },
      rdp: { label: 'RDP', alt: 'RDP remote desktop on the built-in engine' },
      vnc: { label: 'VNC', alt: 'VNC remote desktop' },
    },
  },
  features: {
    eyebrow: 'CORE CAPABILITIES',
    title: 'Core capabilities',
    items: [
      {
        title: 'Terminal / AI dual mode',
        body: 'Switch in one click. The AI workspace manages all assets: parallel agents, batch commands, verified results.',
        tag: 'Multi-asset AI',
        more: 'Three approval levels · Parallel sub-agents · Skills · Cross-host transfer',
      },
      {
        title: 'Five access methods, one entry',
        body: 'SSH, Telnet, SFTP, RDP and VNC share one asset tree and credential store.',
        tag: 'Five protocols',
        more: 'Per-method ports and options · Built-in IronRDP / mstsc / FreeRDP · VNC via noVNC',
      },
      {
        title: 'Credential vault and system auth',
        body: 'Passwords and keys are encrypted on disk; viewing or editing requires system auth.',
        tag: 'safeStorage',
        more: 'Primary / referenced / manual credentials · Test port and auth before connect · Keys stored encrypted',
      },
      {
        title: 'A dashboard you arrange',
        body: 'Six widget types, drag to place and resize; reconnect to recent sessions in one click.',
        tag: '6 widget types',
        more: 'Dark, light and system themes · Multi-asset monitoring rotation · Local usage in view',
      },
      {
        title: 'Live monitoring beside the terminal',
        body: 'CPU, memory, disk and network sampled live right next to your session.',
        tag: 'Linux · macOS · Windows',
        more: 'Cores, load, partitions, disk I/O · Adjustable interval · Pauses on disconnect',
      },
      {
        title: 'SFTP file manager',
        body: 'Dual panes with a transfer queue, recursive folders and online editing.',
        tag: 'Dual panes · Queue',
        more: 'Concurrency, chunk size and compression · Overwrite policy · Parallel tabs',
      },
      {
        title: 'Tabs, split view and separate windows',
        body: 'Drag tabs into their own windows, move them across windows, or split freely.',
        tag: 'Cross-window · Split',
        more: 'Nested left/right and top/bottom splits · Drag dividers to resize · Reopening a tab only activates it',
      },
      {
        title: 'Custom shortcuts',
        body: 'Four shortcut groups, editable and conflict-checked before saving.',
        tag: 'Four groups',
        more: 'Terminal / app / split / window shortcuts · Toggle Terminal and AI modes in one key',
      },
      {
        title: 'Runtime logs and masking',
        body: 'Graded operation logs with keyword search and automatic sensitive-field masking.',
        tag: 'Filtered · Masked',
        more: 'Passwords and keys never logged · Configurable size limit · Connections and transfers recorded',
      },
    ],
  },
  tour: {
    eyebrow: 'PRODUCT TOUR',
    title: 'Feature tour',
    shotAlt: 'NovoTerminal screenshot: {name} · {label}',
    items: {
      home: {
        nav: 'Dashboard',
        points: { dark: 'Dark theme', light: 'Light theme', layout: 'Custom layout' },
      },
      ai: {
        nav: 'AI mode',
        points: { chat: 'Chat and commands', multi: 'Multi-asset', plan: 'Plan mode & sub-agents', approval: 'Three approvals' },
      },
      ssh: {
        nav: 'SSH terminal',
        points: { terminal: 'Terminal & colors', search: 'Search & selection', jump: 'Jump host & forwarding' },
      },
      remote: {
        nav: 'Remote desktop',
        points: { rdp: 'Built-in RDP', rdpConfig: 'RDP settings', vnc: 'VNC desktop', vncConfig: 'VNC advanced settings' },
      },
      sftp: {
        nav: 'SFTP files',
        points: { panel: 'Dual-pane files', queue: 'Transfer queue', edit: 'Online editing' },
      },
      monitor: {
        nav: 'Monitoring',
        points: { panel: 'Performance panel', rotate: 'Multi-asset rotation' },
      },
      assets: {
        nav: 'Assets & credentials',
        points: { tree: 'Groups & asset tree', asset: 'Asset & access methods', credentials1: 'Credential manager', credentials2: 'System authentication' },
      },
      tabs: {
        nav: 'Tabs & split',
        points: { split: 'Tab split', detach: 'Detached window' },
      },
      personalize: {
        nav: 'Personalization',
        points: { colors: 'Palette', font: 'Font & zoom', scroll: 'Scrollback' },
      },
      shortcuts: {
        nav: 'Shortcuts',
        points: { groups: 'Four key groups', conflict: 'Conflict check' },
      },
      settings: {
        nav: 'Settings',
        points: { general: 'General', data: 'Data & backups', ai: 'AI assistant' },
      },
      logs: {
        nav: 'Logs',
        points: { logs: 'Runtime logs' },
      },
    },
  },
  security: {
    eyebrow: 'SECURITY & PRIVACY',
    title: 'Security',
    lead: 'Assets, credentials, sessions and logs are stored locally; sessions connect straight to the host',
    items: [
      { title: 'Credentials encrypted on disk', body: 'Written only with system-level encryption; saving is refused when encryption is unavailable.' },
      { title: 'System auth for sensitive actions', body: 'Viewing passwords, API keys and importing or exporting backups requires system authentication.' },
      { title: 'Strongly encrypted backups', body: 'scrypt-derived keys and AES-256-GCM, exported by category.' },
      { title: 'Masked logs', body: 'Connections, transfers and AI calls are logged; passwords and keys never are.' },
      { title: 'Host key verification', body: 'Ask on first use, auto-accept or strict verification — never silent trust.' },
      { title: 'Model and data boundaries', body: 'The API key is used only in the main process; with local models the conversation never leaves the machine.' },
    ],
  },
  download: {
    eyebrow: 'DOWNLOAD',
    title: 'Choose your platform',
    versionLabel: 'Latest version',
    loading: 'Reading the latest version…',
    failed: 'Release information is unavailable. Use the releases page to pick a build.',
    assetsLabel: 'All installers',
    current: 'Your system',
    fallbackBtn: 'Go to releases',
    fallbackGithub: 'GitHub releases',
    fallbackGitee: 'Gitee releases',
    os: {
      win: {
        name: 'Windows',
        button: 'Download for Windows',
      },
      mac: {
        name: 'macOS',
        button: 'Download for macOS',
      },
      linux: {
        name: 'Linux',
        button: 'Download for Linux',
      },
    },
  },
  faq: {
    eyebrow: 'FAQ',
    title: 'Frequently asked',
    items: [
      {
        q: 'Where do assets, credentials and logs live? Are they uploaded?',
        a: 'In the local application data directory (configurable under Settings → Data) and protected by system-level encryption. Sessions connect directly to the host; AI requests go only to the model service you configure.',
      },
      {
        q: 'Is it free? Are any features limited?',
        a: 'Open source under Apache-2.0. Every released feature is free — no subscription, seat or connection limits.',
      },
      {
        q: 'Do I need to install an RDP client?',
        a: 'No. The built-in IronRDP (WASM) engine connects directly with multi-monitor, clipboard, /admin and NLA. You can switch to mstsc or FreeRDP (wfreerdp / xfreerdp) if you prefer; those need a separate install.',
      },
      {
        q: 'Can the AI run dangerous commands on its own?',
        a: 'The default is “ask”, so every command needs your approval. “Auto” only passes read-only commands. “Full access” requires double confirmation. Every action stays in the conversation for review.',
      },
      {
        q: 'Which model providers are supported?',
        a: 'Any OpenAI-compatible provider and local models such as Ollama. Context window, image input and thinking mode are configurable, and usage is visible in the UI.',
      },
      {
        q: 'What does the monitoring panel need on the server?',
        a: 'An account allowed to run remote commands, on Linux, macOS or Windows. The sampling interval is configurable; sampling pauses on disconnect and resumes after reconnect.',
      },
      {
        q: 'How do I update?',
        a: 'It checks on launch (can be disabled), or run a manual check under Settings → About, or download from the releases page. Updates never clear assets or credentials.',
      },
    ],
  },
  cta: {
    eyebrow: 'OPEN SOURCE',
    title: 'Open source, free, and open to contributions',
    body: 'Apache-2.0 licensed. File an issue when something breaks.',
    github: 'Visit the GitHub repository',
    gitee: 'Visit the Gitee repository',
    releases: 'All releases',
  },
  footer: {
    copyright: '© {year} NovoTerminal · All rights reserved',
    tagline: 'A terminal that thinks',
    icp: '京ICP备2023023711号-1',
    backTop: 'Back to top',
  },
  changelog: {
    title: 'Changelog',
    close: 'Close changelog',
    loading: 'Loading releases…',
    offline: 'GitHub API is unreachable right now. Reopen this panel once you are back online.',
    count: '{count} entries',
    latest: 'LATEST',
    empty: 'No releases yet.',
    emptyBody: 'No release notes.',
    viewRelease: 'View release',
    truncated: '… (see GitHub for the full notes)',
  },
};
