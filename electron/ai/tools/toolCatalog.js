const ops = require('@/electron/ai/tools/aiOps');

const GREP_MATCH_CAP = 200;
const FILE_LINE_CAP = 500;
const JOB_WAIT_DEFAULT_SEC = 30;
const JOB_WAIT_MAX_SEC = 120;

/**
 * 工具可见性元数据：集中声明「这个工具在什么环境下才该报给模型」，dispatch 与实现仍在各自函数里。
 * mode: terminal=仅内嵌终端面板；workspace=仅 AI 工作台；primary=主助手（子代理不报）；
 * read=只读工具（子代理只报这一类）；platform: posix=目标全是 Windows 主机时不报；
 * search=需要联网搜索配置；skills=需要至少发现一个技能。
 */
const TOOL_VIEW = {
  read_terminal_screen: { readScreen: true },
  read_file: { platform: 'posix' },
  grep: { platform: 'posix' },
  write_file: { platform: 'posix' },
  edit_file: { platform: 'posix' },
  web_search: { search: true },
  list_assets: { mode: 'workspace' },
  read_local_file: { mode: 'primary' },
  todowrite: { mode: 'primary' },
  explore: { mode: 'primary' },
  skill: { skills: true },
};

const DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: '在这台主机上执行一条命令并返回输出。命令走独立的 exec 通道，不会出现在用户终端屏幕上，也不继承交互 shell 的环境变量；非 Windows 主机由客户端注入当前目录，Windows 主机不会注入，请用绝对路径或自己 cd。',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: '要执行的完整命令行' },
          all_hosts: { type: 'boolean', description: '用户明确要求在全部目标上执行写操作时才传 true。与 host 互斥。' },
          rationale: { type: 'string', description: '一句话说明这条命令要做什么，会展示给用户确认' },
          cwd: { type: 'string', description: '可选：执行前先进入的目录' },
        },
        required: ['command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'wait',
      description: '等一个后台任务。run_command 超时后会转入后台并返回 job_id，用这个工具取它这段时间的新输出；任务结束时同时带回退出码。',
      parameters: {
        type: 'object',
        properties: {
          job_id: { type: 'string', description: '后台任务 id，run_command 超时后返回的那个' },
          timeout_sec: { type: 'integer', description: '最多等多少秒，默认 ' + JOB_WAIT_DEFAULT_SEC + '，最大 ' + JOB_WAIT_MAX_SEC },
        },
        required: ['job_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cancel',
      description: '请求停止仍在运行的后台任务。用 wait 查看远端是否确认退出。已结束的任务会直接返回结果。',
      parameters: {
        type: 'object',
        properties: {
          job_id: { type: 'string', description: '要停止的后台任务 id' },
        },
        required: ['job_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_terminal_screen',
      description: '读取用户终端当前可见的内容（含回滚缓冲），用于了解用户自己刚跑了什么。',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: '读取这台主机上文本文件的指定行窗口（POSIX 主机）。比 cat 更合适：按行窗口取，不会被输出上限从中间截断。start_line 从 1 开始，返回尾部会带上总行数与下一段的起始行号。正文每行行首是行号加一个制表符，只是给你定位用的，不属于文件内容——引用、替换时必须去掉，edit_file 的 old_string 里绝不能带行号。',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: '文件绝对路径' },
          start_line: { type: 'integer', description: '起始行号，默认 1' },
          lines: { type: 'integer', description: '读取行数，默认 200，最多 ' + FILE_LINE_CAP },
        },
        required: ['file_path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'grep',
      description: '在这台主机上按正则检索文件内容（POSIX 主机），返回「路径:行号:内容」。用来定位某个配置项、函数名或报错文本出现在哪些文件的哪几行，比 cat 再管道 grep 省得多。path 可以是目录（递归）或单个文件，必须是绝对路径。',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: '扩展正则（grep -E），如 listen\\s+80|server_name' },
          path: { type: 'string', description: '检索起点：目录（递归）或文件，绝对路径' },
          include: { type: 'string', description: '可选：只看这些文件名，支持通配，如 *.conf、*.log' },
          case_sensitive: { type: 'boolean', description: '是否区分大小写，默认不区分' },
          max_results: { type: 'integer', description: '最多返回多少条匹配，默认 100，最大 ' + GREP_MATCH_CAP },
        },
        required: ['pattern', 'path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: '新建或整份重写远端文本文件。覆盖已有文件必须传同一资产上 read_file 返回的 file_version。',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: '文件绝对路径' },
          file_version: { type: 'string', description: 'read_file 返回的文件版本，覆盖已有文件时必填' },
          content: { type: 'string', description: '要写入的完整文件内容' },
          rationale: { type: 'string', description: '确认卡片上给用户看的一句话：新建还是覆盖、文件会变成什么' },
          mkdir_parent: { type: 'boolean', description: '父目录不存在时是否创建，默认不创建' },
        },
        required: ['file_path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: '改这台主机上文本文件的局部内容（POSIX 主机），改几行就用它，不必重写整个文件。mode=append 把 content 追加到文件末尾，不需要先读全文（文件末尾缺换行会自动补一个，避免末行和新内容粘成一行）；mode=replace 用 old_string 逐字匹配文件里的一段原文并换成 new_string，出现多次时需要扩大上下文或改用 replace_all。replace 会先把整个文件读到本地改好再写回，所以超过大小上限的文件改不了。',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: '文件绝对路径' },
          file_version: { type: 'string', description: 'read_file 返回的文件版本，覆盖已有文件时必填' },
          mode: { type: 'string', enum: ['append', 'replace'], description: 'append 追加到文件末尾；replace 精确替换一段原文' },
          content: { type: 'string', description: 'append 模式要追加的文本' },
          old_string: { type: 'string', description: 'replace 模式要替换的原文，逐字来自当前文件' },
          new_string: { type: 'string', description: 'replace 模式换上的新文本，留空表示删掉这段原文' },
          replace_all: { type: 'boolean', description: 'replace 模式下 old_string 出现多次时是否全部替换，默认否' },
          replacements: {
            type: 'array', description: '多处修改一次提交，按顺序应用 1–20 项，代替单个 old_string/new_string',
            items: {
              type: 'object',
              properties: { old_string: { type: 'string' }, new_string: { type: 'string' }, replace_all: { type: 'boolean' } },
              required: ['old_string', 'new_string'],
            },
          },
          rationale: { type: 'string', description: '确认卡片上给用户看的一句话：这段改动把文件换成什么' },
          mkdir_parent: { type: 'boolean', description: 'append 到尚不存在的文件时是否创建父目录，默认不创建' },
        },
        required: ['file_path', 'mode'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description: '列出目录内容，传 host 就是那台资产上的目录，不传 host 就是用户本机电脑上的目录。path 必须是绝对路径。depth 控制递归层数（0 只列当前层，最大 3）；pattern 按文件名过滤（支持 * 和 ?，如 *.jar）。单次最多返回 200 项，超出会明确告诉你还有更多未显示。用户给的是一个文件夹地址、你要先看清里面有什么再决定传哪些时用它。注意 run_command 只能看远端主机，看不到用户本机目录——列本地目录只能用这个工具。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '目录绝对路径' },
          depth: { type: 'integer', description: '递归层数，0 表示只列当前层，最大 3' },
          pattern: { type: 'string', description: '文件名通配过滤，如 *.jar、app-?.tar' },
          limit: { type: 'integer', description: '本次最多返回多少项，默认 200，最大 500' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'upload_file',
      description: '把用户本机电脑上的文件或目录上传到指定资产。local_path 是本机绝对路径；remote_path 是资产上的绝对路径，目标是已存在的目录时按 scp 习惯把源的名字放进去，父目录会自动逐级创建。源是目录时必须先用 list_dir 看清内容并传 recursive=true。上传会覆盖目标端的同名文件，但不会删除目标目录里的其他文件。确认卡片会显示本地源路径、目标资产与路径、文件数和总大小，用户据此判断能不能传——rationale 要说明这次传什么、落到哪、是新建还是覆盖。',
      parameters: {
        type: 'object',
        properties: {
          local_path: { type: 'string', description: '本机绝对路径，文件或目录' },
          remote_path: { type: 'string', description: '资产上的绝对路径' },
          expected_sha256: { type: 'string', description: '单文件预期 SHA256。验证通过后才发布。' },
          recursive: { type: 'boolean', description: '源是目录时为 true，整目录递归上传' },
          rationale: { type: 'string', description: '确认卡片正文给用户看的一句话：传什么、落到哪、新建还是覆盖' },
        },
        required: ['local_path', 'remote_path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'download_file',
      description: '把指定资产上的文件或目录下载到用户本机。remote_path 是资产上的绝对路径；local_path 省略时落到应用的下载目录（工具会告诉你实际路径），指定时必须是本机绝对路径，且默认不覆盖已存在的文件，确实要覆盖才传 overwrite=true。源是目录时传 recursive=true。这个工具只能新建或覆盖（需显式确认）本地文件，不会删除或重命名用户已有的文件。',
      parameters: {
        type: 'object',
        properties: {
          remote_path: { type: 'string', description: '资产上的绝对路径' },
          local_path: { type: 'string', description: '本机绝对路径；省略则落到应用下载目录' },
          recursive: { type: 'boolean', description: '源是目录时为 true' },
          overwrite: { type: 'boolean', description: '是否允许覆盖已存在的本地文件，默认否' },
          expected_sha256: { type: 'string', description: '单文件的预期 SHA256。用于按交付清单校验，校验通过才落到目标路径。' },
          rationale: { type: 'string', description: '确认卡片正文给用户看的一句话：从哪台下什么、落到本地哪里' },
        },
        required: ['remote_path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'fetch_url',
      description: '从公网下载一个文件到用户本机（就是运行 NovoTerminal 的这台电脑），返回它的绝对路径。目标服务器不能上外网、而用户本机可以时，用它把安装包、依赖库、补丁先拉到本机，再用 upload_file 分发到各台资产——不要为了取一个公网文件去别的服务器上绕。落点固定在应用数据目录的 ai-downloads 下，只接受 http/https 地址并跟随重定向，文件名默认取地址最后一段。同名文件已在时不会覆盖，确实要覆盖才传 overwrite=true。给了 sha256 会校验，不匹配就丢弃文件。它只负责下载：不在本机解压或安装，把包传到目标机上用 yum localinstall、dpkg -i 或 tar 处理。',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '要下载的 http/https 地址' },
          filename: { type: 'string', description: '可选：保存成的文件名，只写名字不带目录；地址里取不到文件名时必填' },
          sha256: { type: 'string', description: '可选：下载完校验的 sha256，不匹配视为失败' },
          overwrite: { type: 'boolean', description: '同名文件已存在时是否覆盖，默认否' },
          rationale: { type: 'string', description: '确认卡片正文给用户看的一句话：下什么、为什么要下' },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'copy_between_hosts',
      description: '在两台资产之间直接搬文件或目录，数据从源主机流式传到目标主机，不经过用户本机磁盘。source_host 与 target_host 都必须在本次会话的目标范围内，可以相同也可以不同。源是目录时传 recursive=true。集群部署时把一台机器上已有的包直接分发到另一台，用它比「下载到本地再上传」快一倍且不占本地磁盘。',
      parameters: {
        type: 'object',
        properties: {
          source_host: { type: 'string', description: '源资产（资产名或主机名）' },
          source_path: { type: 'string', description: '源资产上的绝对路径' },
          target_host: { type: 'string', description: '目标资产（资产名或主机名）' },
          target_path: { type: 'string', description: '目标资产上的绝对路径' },
          recursive: { type: 'boolean', description: '源是目录时为 true' },
          rationale: { type: 'string', description: '确认卡片正文给用户看的一句话：从哪台搬什么到哪台' },
        },
        required: ['source_host', 'source_path', 'target_host', 'target_path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ask_user',
      description: '向用户提一个带候选项的问题。只在「信息不足以决定下一步，且选错方向代价明显」时使用，例如要清理哪些目录、重启哪个服务；用户可以选择某一项，也可以在候选项下面的输入框里自由回答。不要用它的结果代替命令执行结果。',
      parameters: {
        type: 'object',
        properties: {
          question: { type: 'string', description: '要问用户的问题，一句话' },
          options: { type: 'array', items: { type: 'string' }, description: '2~6 个候选项，每项一句话，按推荐顺序排列' },
        },
        required: ['question', 'options'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'web_search',
      description: '联网搜索公开网页，返回标题、链接与摘要。需要你知识截止之后的信息（新版本发布、近期公告、实时状态）或需要核对不确定的事实时使用；不要用它查这台主机本地的信息，本地信息用 run_command 或文件工具获取。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索关键词，一句话；必要时可带年份或版本号' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_assets',
      description: '列出本会话可见的资产（id、名称、主机、端口、SSH 可达状态 sshState）。sshState 取值：ready=SSH 通道已就绪可直接下发命令；connecting=连接中；failed=最近一次连接失败；unknown=尚未探测过，本轮范围没含它且执行时不可达会被跳过；none=未配置 SSH 访问方式。用户已限定目标时，本清单只含限定的资产——这就是本会话的全部执行范围，不得对清单外的机器执行或声称其在范围内；只有用户明确要求扩大范围时才引导用户点输入框旁的「+」追加资产。清单只包含「AI 控制」设为「允许」的资产。用户可以用资产名指代目标机器。',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_local_file',
      description: '读取用户本机（运行本应用的这台电脑）上的文本文件，按行窗口取，返回尾部带总行数与下一段起始行号。工具输出超长时会被截断并把完整内容转存成本机文件，用这个工具按路径去读那一份。不要用它读远端资产上的文件，远端用 read_file。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '本机文件的绝对路径' },
          start_line: { type: 'integer', description: '起始行号，默认 1' },
          lines: { type: 'integer', description: '读取行数，默认 200，最多 ' + FILE_LINE_CAP },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'todowrite',
      description: '维护当前任务的多步计划，用户会在对话里看到这张计划卡。任务有 3 个以上步骤、或用户一次给了多个目标时主动使用；每次调用提交完整清单（会整体替换上一次），只在清单真的变化时调用。步骤状态：pending 待办、in_progress 进行中、completed 已完成。',
      parameters: {
        type: 'object',
        properties: {
          todos: {
            type: 'array',
            description: '完整的任务清单，按执行顺序排列',
            items: {
              type: 'object',
              properties: {
                content: { type: 'string', description: '一句话描述这一步要做什么' },
                status: { type: 'string', enum: ['pending', 'in_progress', 'completed'], description: '这一步的状态' },
              },
              required: ['content', 'status'],
            },
          },
        },
        required: ['todos'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'skill',
      description: '加载一个技能的完整说明。技能清单在本轮系统提示里以 id、名称、描述给出；当任务与某个技能描述匹配时，先用这个工具取回说明再动手，不要凭印象操作。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '技能 id（清单里的 id 字段）' },
        },
        required: ['id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'explore',
      description: '把一个只读探查任务交给子代理：它在与本会话相同的资产范围内自行执行多条只读命令、读取文件，只把结论交回来，原始输出不会占用你的上下文。适合「在多台机器上找异常、对比配置差异、翻日志定位问题」这类会产生大量输出但只需要结论的工作。子代理不能写文件、不能执行写操作、不能向用户提问；任务描述要自包含（查什么、在哪查、交回什么）。'
        + '用户要求并行派出多个子代理时，为每个独立任务生成一次 explore 调用，并在同一条回复中只提交这批 explore 调用。',
      parameters: {
        type: 'object',
        properties: {
          task: { type: 'string', description: '交给子代理的完整任务描述：查什么、范围、要交回的结论' },
        },
        required: ['task'],
      },
    },
  },
];

function canReadScreen({ workspace, subagent, settings, readScreen }) {
  return !workspace && !subagent && !!settings.readScreen && typeof readScreen === 'function';
}

function toolDefinitions(ctx, hosts, hostLabel, hostListText) {
  const { settings } = ctx;
  // 可见性统一走 TOOL_VIEW：会话形态、平台、开关这几件事只在这里判一次，
  // 目录裁剪让模型看不到注定失败的工具（例如 Windows 主机上的 POSIX 文件工具）。
  const searchReady = !!(settings.search && settings.search.enabled && settings.search.apiKey);
  const allWindows = ctx.familyHint === 'windows';
  const visible = (name) => {
    const rule = TOOL_VIEW[name];
    if (!rule) return true;
    if (rule.readScreen && !canReadScreen(ctx)) return false;
    if (rule.mode === 'workspace') return !!ctx.workspace;
    if (rule.mode === 'primary') return !ctx.subagent;
    if (rule.platform === 'posix' && allWindows) return false;
    if (rule.search && !searchReady) return false;
    if (rule.skills && !ctx.skillsReady) return false;
    return true;
  };
  /** 子代理只保留只读工具；写类工具既不该出现在清单里，闸门也会再拦一次。 */
  const SUBAGENT_TOOLS = new Set(['run_command', 'read_file', 'grep', 'list_dir', 'list_assets', 'verify', 'run_checks']);
  let definitions = [...DEFINITIONS, ...ops.definitions].filter((d) => {
    const name = d.function.name;
    if (!visible(name) || (name === 'run_workflow' && !ctx.saveWorkflow)) return false;
    return !ctx.subagent || SUBAGENT_TOOLS.has(name);
  });
  // 多机文件工具要求明确目标，命令需符合广播范围规则。
  if (hosts.length > 1) {
    const hostParam = {
      type: 'string',
      description: '目标主机（主机名、资产名或会话 id）；只能取本轮范围内列出的目标',
    };
    const fileNote = ' 文件操作必须传 host 指定唯一资产；用同一 host 的读取版本提交修改。';
    definitions = definitions.map((d) => {
      const name = d.function.name;
      if (name === 'run_command') {
        return {
          ...d,
          function: {
            ...d.function,
            description: 'host 一次指定一台资产。只读命令在用户未点名单台时可以缺省在所有目标执行。'
              + '写操作必须指定 host；只有用户明确要求覆盖全部目标才能传 all_hosts=true。输出按资产区分。',
            parameters: {
              ...d.function.parameters,
              properties: { ...d.function.parameters.properties, host: hostParam },
            },
          },
        };
      }
      if (!['read_file', 'grep', 'write_file', 'edit_file'].includes(name)) return d;
      return {
        ...d,
        function: {
          ...d.function,
          description: d.function.description + fileNote,
          parameters: {
            ...d.function.parameters,
            properties: { ...d.function.parameters.properties, host: hostParam },
            required: [...d.function.parameters.required, 'host'],
          },
        },
      };
    });
  }
  // 列举与传输工具在任何会话形态下都要能指定主机：不传 host 表示用户本机目录，
  // 传 host 才是远端资产。单机内嵌面板也必须带这个参数，否则列不了远端目录。
  const xferHostParam = {
    type: 'string',
    description: '目标资产（资产名或主机名）；省略表示用户本机电脑上的目录，'
      + (hosts.length === 1
        ? '本会话只有 ' + hostLabel(hosts[0]) + ' 可选'
        : '可选：' + hostListText()),
  };
  definitions = definitions.map((d) => {
    const name = d.function.name;
    if (name !== 'list_dir' && name !== 'upload_file' && name !== 'download_file') return d;
    return {
      ...d,
      function: {
        ...d.function,
        parameters: {
          ...d.function.parameters,
          properties: { ...d.function.parameters.properties, host: xferHostParam },
        },
      },
    };
  });
  return definitions;
}

module.exports = { toolDefinitions, canReadScreen, GREP_MATCH_CAP, FILE_LINE_CAP, JOB_WAIT_DEFAULT_SEC, JOB_WAIT_MAX_SEC };
