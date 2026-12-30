export default {
  meta: {
    title: 'NovoTerminal · A terminal that thinks',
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
    titles: ['A terminal that [[thinks]]', 'All protocols, [[one app]]', 'AI [[multi-server operations]]', 'Efficient ops start [[here]]'],
    sub: 'Switch freely between Terminal and AI modes, with SSH, Telnet, SFTP, RDP and VNC managed in one place',
    primary: 'Download now',
    tour: 'Feature details',
    meta: ['Windows · macOS · Linux', 'x64 / arm64'],
    shotAlt: 'NovoTerminal screenshot: {alt}',
    carousel: { label: 'Product demo carousel', previous: 'Previous screenshot', next: 'Next screenshot', goTo: 'Show {label}' },
    shots: {
      home: { label: 'Dashboard', detail: 'Arrange widgets to see AI model usage and asset metrics on one screen.', alt: 'Dashboard with assets and status overview' },
      ai: { label: 'AI mode', detail: 'Coordinate multiple assets to deploy and manage clusters with ease.', alt: 'AI mode session' },
      terminal: { label: 'Terminal mode', detail: 'SSH terminal with a built-in AI sidebar and quick access to monitoring.', alt: 'SSH terminal with live performance monitoring' },
      rdp: { label: 'RDP', detail: 'Connect directly to Windows desktops with your choice of RDP client.', alt: 'RDP remote desktop on the built-in engine' },
      vnc: { label: 'VNC', detail: 'Quickly access and control a remote graphical desktop over VNC.', alt: 'VNC remote desktop' },
      sftp: { label: 'SFTP', detail: 'Browse local and remote files side by side for efficient transfers.', alt: 'SFTP local and remote file panels' },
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
        body: 'Make the dashboard your own with six widget types you can drag into place and resize.',
        tag: '6 widget types',
        more: 'Dark, light and system themes · Multi-asset monitoring rotation · Local usage in view',
      },
      {
        title: 'Personalization',
        body: 'Switch between light and dark themes and customize the accent color and background.',
        tag: 'Custom appearance',
        more: 'Adjust interface fonts and zoom · Preview appearance changes instantly',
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
        body: 'Customize four shortcut groups and switch modes with a single keystroke.',
        tag: 'Four groups',
        more: 'App and window / tab and session / content / split layout shortcuts · Toggle Terminal and AI modes in one key',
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
    shotAlt: 'NovoTerminal screenshot · {name}',
    items: {
      home: {
        nav: 'Dashboard',
        points: {
          layout: {
            label: 'Arrange dashboard widgets',
            description: 'Hold the right mouse button to customize and add widgets, then drag to position or resize them on your dashboard.',
          },
          monitor: {
            label: 'Multi-asset monitoring',
            description: 'Add multiple assets to the dashboard and track each host’s live performance.',
          },
          widgets: {
            label: 'Other widgets',
            description: 'Add model usage, local resources, and other widgets from the widget library.',
          },
        },
      },
      credentials: {
        nav: 'Credential management',
        points: {
          manage: {
            label: 'Manage credentials',
            description: 'Store frequently used credentials in the vault and reference them from assets.',
          },
          auth: {
            label: 'System authentication',
            description: 'Verify your identity through the operating system when viewing sensitive data such as passwords or private keys.',
          },
        },
      },
      assets: {
        nav: 'Asset management',
        points: {
          groups: {
            label: 'Nested groups',
            description: 'Organize the asset tree into nested groups by environment, project, or purpose.',
          },
          sort: {
            label: 'Drag to reorder',
            description: 'Drag assets or groups within the asset tree to change their order.',
          },
          access: {
            label: 'Manage assets',
            description: 'Configure access methods such as SSH and RDP for the same asset.',
          },
        },
      },
      ssh: {
        nav: 'SSH terminal',
        points: {
          translate: {
            label: 'AI translation',
            description: 'Select terminal text and use AI translation to read the original and translated text side by side.',
          },
          explain: {
            label: 'AI explanations',
            description: 'Select a command or error and use AI explanations to understand it.',
          },
          search: {
            label: 'Search terminal output',
            description: 'Find keywords throughout the current terminal output and jump between matches.',
          },
          assistant: {
            label: 'AI sidebar',
            description: 'Ask the AI assistant questions beside the terminal while troubleshooting the current session.',
          },
          monitor: {
            label: 'Monitoring sidebar',
            description: 'See CPU, memory, disk, and network metrics beside an SSH session.',
          },
        },
      },
      ai: {
        nav: 'AI mode',
        points: {
          multi: {
            label: 'Multi-asset management',
            description: 'Select multiple servers in one session to run parallel diagnostics or batch tasks.',
          },
          ask: {
            label: 'Ask AI',
            description: 'Ask about the current asset and see the analysis and answers in the conversation.',
          },
          plan: {
            label: 'Plan mode',
            description: 'Review task steps and see what is pending, in progress, or complete.',
          },
          agent: {
            label: 'Subagents',
            description: 'Delegate read-only diagnostics to parallel subagents and review their findings in the conversation.',
          },
        },
      },
      remote: {
        nav: 'VNC and RDP',
        points: {
          vnc: {
            label: 'VNC remote desktop',
            description: 'View and control a graphical desktop and switch to fullscreen when needed.',
          },
          rdp: {
            label: 'RDP remote desktop',
            description: 'Connect to a Windows desktop and control it in an app tab.',
          },
          rdpConfig: {
            label: 'Choose an RDP client',
            description: 'In advanced RDP settings, choose the built-in client or switch to mstsc or FreeRDP where available.',
          },
        },
      },
      sftp: {
        nav: 'SFTP file management',
        points: {
          transfer: {
            label: 'Dual-pane transfers and queue',
            description: 'Drag files or folders between local and remote panes and manage transfers in one queue.',
          },
          edit: {
            label: 'Edit remote files',
            description: 'Open a remote file in a local editor and upload changes when you save.',
          },
        },
      },
      workspace: {
        nav: 'Split views and detachable tabs',
        points: {
          split: {
            label: 'Split session views',
            description: 'Arrange several sessions side by side or stacked in one window.',
          },
          detach: {
            label: 'Detach and dock tabs',
            description: 'Drag session tabs into separate windows or dock them back into the original window.',
          },
        },
      },
      models: {
        nav: 'AI settings',
        points: {
          model: {
            label: 'Model configuration',
            description: 'Add model services by API type with their service URL and API key, and keep several providers configured.',
          },
          search: {
            label: 'Web search',
            description: 'Turn on web search, pick a search provider, and enter that provider\'s API key.',
          },
          approval: {
            label: 'Approval rules',
            description: 'Define allow, ask or deny rules by operation and matched resource, with built-in read-only protection for sensitive files.',
          },
        },
      },
      personalize: {
        nav: 'Personalization',
        points: {
          theme: {
            label: 'App theme',
            description: 'Switch the interface between dark, light or system, adjust page zoom and UI font, and customize the accent color, background color and background image.',
          },
          terminal: {
            label: 'Terminal colors',
            description: 'Pick a scheme such as Xshell, Dracula, Solarized or Nord, or define your own terminal colors.',
          },
        },
      },
      shortcuts: {
        nav: 'Custom shortcuts',
        points: {
          shortcuts: {
            label: 'Custom shortcuts',
            description: 'Customize keys by group — app and windows, tabs and sessions, content, and split layout — with search and conflict detection.',
          },
        },
      },
      backup: {
        nav: 'Backup and recovery',
        points: {
          export: {
            label: 'Export an encrypted backup',
            description: 'Choose what to back up, set a password, and export the encrypted file.',
          },
          restore: {
            label: 'Restore from a backup',
            description: 'Select a backup file, enter its password, and follow the import steps to restore your data.',
          },
        },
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
        q: 'Which models can I connect to the AI assistant?',
        a: 'Connect to cloud services that use OpenAI Chat Completions or Anthropic Messages, or to local services such as Ollama through a compatible API. In AI settings, choose the API type, enter the service URL, and add your model.',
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
