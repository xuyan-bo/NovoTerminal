/**
 * AI 能调用的工具，以及「什么算只读」的判定。
 *
 * 判定分三层：先扫一眼就要拦的构造（命令替换、反引号、重定向、破坏性命令名），
 * 再按未加引号的 `;` `&&` `||` `|` 换行断句，最后逐段查表。表里 BARE 是任意参数都只读，
 * SCOPED 必须匹配参数形状——因为 `env`、`ip`、`hostname`、`git branch`、`mount -a`
 * 这类命令裸用是读、带特定参数就是写。
 *
 * 表按 shell 分派：POSIX（Linux，以及 DefaultShell 是 Git-bash/Cygwin 的 Windows 主机）、
 * macOS（BSD 方言，`date 100512002026`、`log stream` 与 Linux 同名不同义）、
 * Windows（cmd 的 `/switch` 与 PowerShell 的 `Verb-Noun`）：同名命令在 Windows 上就是另一个
 * 程序，参数形状与 Linux 完全不同，所以命中 Windows 表即以它为准，不再回落到 POSIX 表。
 * 平台靠 `uname -s` + `cmd /c ver` 探测并缓存在 target 上；探测不到时按 POSIX 判，
 * 但形如 `/q` 这种一两个字母的斜杠参数一律要确认，避免 cmd 的写开关（`sort /O`）漏过去。
 *
 * `;` 这类控制符本身不再是写操作的证据（与 Codex/opencode/Gemini CLI 一致），
 * 但每一段都要独立通过判定；断句器遇到无法可靠解析的结构（子 shell 括号、裸 `&`、
 * `|&`、未闭合引号）直接放弃判定按写处理。判不出来宁可多弹一次确认。
 *
 * 有意不进白名单：包装执行类（`env <cmd>`、`chroot`、`nsenter`、`xargs`、`parallel`、`nice`、
 * `nohup`、`strace`、`perf`、`watch`、`time`）会把参数当命令跑；常驻或交互式（`less`、`more`、
 * `vi`、`top`、`htop`、`dstat`、`mtr`）等不到结束标记；`ldd` 实际会拿目标二进制跑
 * 一遍动态链接器；`mysql`/`psql`/`redis-cli` 的语句直接写在 argv 里，判不了。
 * `curl`/`wget`/`nc`/`nmap` 会对外发起请求，metadata 地址还能钓出临时凭证，全部保持要确认。
 * Windows 自带 curl.exe，PowerShell 里 `curl`/`wget` 还是 Invoke-WebRequest 的别名，同样不在表里。
 */

const iconv = require('iconv-lite');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const { exec, spawn, platformOf } = require('@/electron/ssh/exec');
const { redactToolOutput } = require('@/electron/logs/logStore');
const ops = require('@/electron/ai/aiOps');
const { searchWeb } = require('@/electron/ai/webSearch');
const {
  evaluate: evaluatePermission, shellPattern, urlPattern, pathRule,
} = require('@/electron/ai/aiPermission');
const {
  listDir, transfer, inspectSource, resolveTargetPath, openSftp, publishLocalFile, fmtSize, posixBase,
} = require('@/electron/ai/aiTransfer');

/** 日志只记命令名与长度：整条命令行常带明文口令（mysql -p…、curl -u…），不能进持久化日志。 */
function commandBrief(text) {
  const raw = String(text || '');
  const first = raw.trim().split(/\s+/)[0] || '';
  return (first.slice(0, 40) || '(empty)') + ' len=' + raw.length;
}

/** 探测平台要在判定之前拿到，但不能把用户等确认的时间拖长。 */
const PLATFORM_PROBE_TIMEOUT_MS = 4000;

/** 无害的重定向噪声：模型很爱写 2>/dev/null 与 2>&1，它们不改动任何东西；`&>` 要整块剥，留下裸 `&` 会被断句器判成后台执行。 */
const REDIRECT_NOISE = /(?:&>>?|\d*>>?)\s*\/dev\/null|\d*>&\d+/g;
/** Windows 的丢弃黑洞是 `nul`；POSIX 下 `nul` 是普通文件名，所以这张噪声表只在 windows 族用。 */
const REDIRECT_NOISE_WIN = /(?:&>>?|\d*>>?)\s*nul\b|\d*>&\d+/gi;
/** 命中任意一条就直接算写操作（在剥掉无害重定向之后再判）。 */
const UNSAFE = [
  /\$\(/, /\$['"]/, /`/, /[<>]/,
  /\b(rm|rmdir|mv|cp|dd|tee|touch|mkdir|ln|install|truncate|shred)\b/,
  /\b(chmod|chown|chgrp|setfacl)\b/,
  /\b(sudo|su|doas)\b/,
  /\b(kill|pkill|killall|skill)\b/,
  /\b(reboot|shutdown|halt|poweroff|init|mkfs|fdisk|parted|wipefs|umount)\b/,
  /\b(eval|exec|source)\b/,
];

/** 任意参数都只读的命令：既不落盘，也不会常驻。带输出文件选项的工具（tree/uniq/jq…）都放 SCOPED。 */
const BARE = new Set([
  'ls', 'll', 'cat', 'tac', 'zcat', 'bzcat', 'xzcat', 'wc', 'nl', 'head', 'cut', 'tr',
  'column', 'df', 'du', 'free', 'uptime', 'uname', 'id', 'whoami', 'who', 'w', 'ps', 'pgrep',
  'pidof', 'pwdx', 'pwd', 'ss', 'netstat', 'lsof', 'grep', 'egrep', 'fgrep', 'zgrep', 'stat',
  'file', 'realpath', 'basename', 'dirname', 'readlink', 'which', 'whereis', 'type', 'nproc',
  'lscpu', 'lsmem', 'lsblk', 'lspci', 'lsusb', 'findmnt', 'blkid', 'getent', 'last', 'lastlog', 'lastb',
  'groups', 'locale', 'strings', 'od', 'hexdump', 'dig', 'host', 'nslookup', 'printenv', 'echo',
  'printf', 'dpkg-query', 'apt-cache', 'ipcs', 'rpcinfo', 'nstat',
  // 比对与文本加工：只能读到标准输出，没有落盘入口
  'diff', 'cmp', 'comm', 'seq', 'paste', 'fold', 'rev', 'locate',
  // 内核模块与 SELinux/ACL/属性读取（对应的写命令 setfacl/chattr 已在 UNSAFE 或不在表里）
  'lsmod', 'modinfo', 'getenforce', 'sestatus', 'getfacl', 'lsattr',
  // 二进制与符号查看
  'readelf', 'objdump', 'nm', 'size', 'addr2line', 'c++filt',
  // JVM 快照：jmap 会 dump 堆、jinfo 能改 flag，都另立 SCOPED
  'jps', 'jstat', 'jstack',
  // 网络探测：与 ping 同一档，只发包不改主机
  'traceroute', 'tracepath',
]);

/** 只允许这些词出现在子命令位置（第一个非选项参数）。 */
const subs = (...allowed) => (args) => {
  if (!args.length) return false;
  const first = args.find((a) => !a.startsWith('-'));
  return !!first && allowed.includes(first);
};
/** 裸用本身就是「列出/看状态」的控制器：无参数、只带版本或帮助 flag，或子命令在白名单内。 */
const statusOnly = (...allowed) => (args) => !args.length || versionOnly(args) || subs(...allowed)(args);
/** 单个 token 是否命中某个 flag：长选项看前缀（`--output=x`），短选项要拆开簇并跳过反斜杠。 */
function flagHit(token, bad) {
  if (bad.length > 2) return token === bad || token.startsWith(bad);
  if (token.startsWith('--')) return false;
  if (!token.startsWith('-')) return false;
  // token 是选项簇或「选项+贴身值」（`-c5`、`-t5`）：反斜杠转义的下一个字符不参与簇匹配
  const letters = token.slice(1).replace(/\\./g, '\\');
  return /^[\w-]+$/.test(token.slice(1)) && letters.includes(bad.slice(1));
}
/** 短选项簇也要查：`-qa` 里含 `a` 这种组合按命中处理。 */
const noFlags = (...bad) => (args) => !args.some((a) => bad.some((b) => flagHit(a, b)));
/** 反过来用：动作全藏在选项里的命令（tar -t、tcpdump -c）必须命中一个读动作才算只读。 */
const hasAny = (...wanted) => (args) => args.some((a) => wanted.some((w) => flagHit(a, w)));
const positional = (args) => args.filter((t) => !t.startsWith('-'));
/** `vmstat 1`、`iostat 1`、`mpstat -P ALL 1` 给了间隔却不给次数就永远不返回，只能拦下。 */
const needsCount = (args) => positional(args).filter((t) => /^\d+(\.\d+)?$/.test(t)).length !== 1;
const noVerb = (...verbs) => (args) => !args.some((a) => verbs.includes(a));
const versionOnly = (args) => args.length > 0 && args.every((t) => ['-v', '-V', '--version', '-version', '-h', '--help'].includes(t));

const DPKG_READ = ['-l', '--list', '-s', '--status', '-L', '--listfiles', '-S', '--search', '--get-selections', '--print-architecture'];const DPKG_WRITE = ['-i', '--install', '--unpack', '-r', '--remove', '-P', '--purge', '--configure',
  '-x', '--extract', '-e', '--control', '-b', '--build', '-G', '--add-architecture',
  '--remove-architecture', '--set-selections', '--clear-selections', '--register'];

/** nginx 只在这些开关下是纯查询：-v/-V 报版本与编译参数，-h 用法，-t/-T 检查并转储配置。 */
const NGINX_READ = ['-v', '-V', '-t', '-T', '-h', '--version', '--help'];

const SCOPED = {
  // -f/-F 会常驻，等不到命令结束标记
  tail: { check: (a) => !a.some((t) => t === '--follow' || (/^-[0-9a-zA-Z]+$/.test(t) && /[fF]/.test(t))) },
  history: { check: noFlags('-c', '-w', '-d') },
  sort: { check: noFlags('-o', '--output', '--compress-program', '--random-source') },
  // tree 的 -o 会把目录树写成文件
  tree: { check: noFlags('-o', '--output') },
  // `uniq a b` 的第二位置参数是输出文件，只有至多一个输入文件才纯读
  uniq: { check: (a) => positional(a).length <= 1 },
  // awk 的脚本在引号内，断句器不会把 `print x | "cmd"` 的管道拆出来，`|` 与 `>` 都要在这里挡；
  // getline 与 -i/--in-place 会改文件，system() 直接起进程。
  awk: {
    check: (a) => !a.some((t) => /system\s*\(/.test(t) || /getline/.test(t) || t.startsWith('-f') || t.startsWith('--file') || t.startsWith('-i') || /[|<>]/.test(t)),
  },
  sed: {
    check: (a) => {
      if (a.some((t) => t.startsWith('-i') || t.startsWith('--in-place') || t.startsWith('-f') || t.startsWith('--file'))) return false;
      if (!a.some((t) => t === '-n' || t === '--quiet' || t === '--silent')) return false;
      const script = a.find((t) => !t.startsWith('-'));
      return !!script && /^[^;|&`$]*p\s*\/?$/.test(script);
    },
  },
  find: { check: noFlags('-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprintf', '-fls') },
  env: { check: (a) => a.length === 0 },
  hostname: { check: (a) => !positional(a).length && noFlags('-F', '--file', '-b', '--bootproto')(a) },
  hostnamectl: { check: statusOnly('status', 'describe', 'hoststat') },
  timedatectl: { check: statusOnly('status', 'show', 'list-timezones') },
  loginctl: { check: statusOnly('status', 'show-user', 'user-status', 'list-sessions', 'list-users', 'show-session', 'session-status') },
  systemctl: {
    check: statusOnly('status', 'is-active', 'is-enabled', 'is-failed', 'show', 'cat', 'get-default',
      'list-units', 'list-unit-files', 'list-timers', 'list-jobs', 'list-dependencies', 'list-machines'),
  },
  journalctl: { check: noFlags('--rotate', '--vacuum', '--flush', '--sync', '--setup-keys', '-f', '--follow') },
  // nginx 裸跑就是起服务（常驻前台/写 pid），必须带纯查询开关；-s 发信号、-c/-g/-p/-e 改运行参数都算写
  nginx: { check: (a) => a.length > 0 && a.every((t) => NGINX_READ.includes(t)) },
  mount: {
    check: (a) => a.every((t) => t.startsWith('-'))
      && noFlags('-a', '--all', '-B', '--bind', '-L', '--label', '-U', '--uuid', '-M', '--move', '-o')(a),
  },
  route: { check: noVerb('add', 'del', 'delete', 'change', 'flush') },
  arp: { check: (a) => a.every((t) => ['-n', '-a', '-v', '-H'].includes(t)) },
  ifconfig: {
    check: (a) => a.filter((t) => !t.startsWith('-')).length <= 1
      && noVerb('up', 'down', 'promisc', 'multicast', 'allmulti', 'alias')(a),
  },
  ip: {
    check: (a) => subs('addr', 'address', 'a', 'route', 'r', 'link', 'l', 'neigh', 'n', 'tcp', 'rule', 'maddr', 'tunnel', 'vrf')(a)
      && noVerb('add', 'del', 'delete', 'set', 'change', 'replace', 'flush', 'append', 'prepend', 'new', 'modify', 'up', 'down')(a),
  },
  date: { check: noFlags('-s', '--set', '-f') },
  sysctl: { check: (a) => !a.some((t) => t === '-w' || t === '--write' || t === '-p' || t === '--load' || /=/.test(t)) },
  xxd: { check: noFlags('-r', '--recover') },
  sar: { check: (a) => noFlags('-o', '--output')(a) && needsCount(a) },
  vmstat: { check: (a) => noFlags('-d')(a) && needsCount(a) },
  iostat: { check: (a) => noFlags('-o')(a) && needsCount(a) },
  mpstat: { check: needsCount },
  pidstat: { check: needsCount },
  // 不计时就永远发下去，必须给 -c 或 -w 才能自动放行
  ping: { check: (a) => hasAny('-c', '--count', '-w', '--timeout', '--deadline')(a) && noFlags('-f', '--flood')(a) },
  git: {
    check: (a) => {
      if (!subs('status', 'log', 'diff', 'show', 'rev-parse', 'describe', 'ls-files', 'rev-list', 'cat-file', 'shortlog', 'blame', 'grep', 'remote', 'branch', 'tag', 'config')(a)) return false;
      const sub = a.find((t) => !t.startsWith('-'));
      if (sub === 'branch') return noFlags('-d', '-D', '-m', '-c', '-M', '-C', '--delete', '--move', '--copy', '--edit-description')(a);
      // 造 tag 的参数一个都不许出现：-a/-A/-s 生成对象，-u/-F/-c/-e 签名与编辑，-d 才是删
      if (sub === 'tag') {
        if (!noFlags('-a', '-A', '-s', '-d', '-u', '-F', '-c', '-e', '--delete', '--sign', '--cleanup', '--create-reflog')(a)) return false;
        return positional(a.slice(1)).length === 0 || hasAny('-l', '--list')(a);
      }
      if (sub === 'config') {
        if (!noFlags('--unset', '--add', '--remove-section', '--rename-section', '--replace-all', '-f', '--file')(a)) return false;
        return a.slice(1).filter((t) => !t.startsWith('-')).length <= 1;
      }
      if (sub === 'remote') return noFlags('add', 'remove', 'rename', 'set-url', 'set-head', 'prune', 'update')(a);
      // diff/log/show 的 --output 会把正文写成文件，其余只读子命令不带这个选项
      if (sub === 'diff' || sub === 'log' || sub === 'show') return noFlags('--output')(a);
      return true;
    },
  },
  docker: {
    check: (a) => {
      // `docker compose` 是二级命令，第一个非选项词是 compose，得单独看它的动作
      if (a[0] === 'compose') return subs('ps', 'images', 'config', 'top', 'version')(a.slice(1)) && noFlags('-f', '--follow')(a);
      if (!subs('ps', 'images', 'inspect', 'logs', 'version', 'info', 'top', 'history', 'stats', 'diff', 'port')(a)) return false;
      // stats 不加 --no-stream 就常驻刷新
      if (a[0] === 'stats') return hasAny('--no-stream')(a);
      return noFlags('-f', '--follow', '--stream')(a);
    },
  },
  podman: {
    check: (a) => subs('ps', 'images', 'inspect', 'logs', 'version', 'info', 'top', 'history')(a)
      && noFlags('-f', '--follow')(a),
  },
  'docker-compose': {
    check: (a) => subs('ps', 'images', 'config', 'top', 'version')(a) && noFlags('-f', '--follow')(a),
  },
  kubectl: {
    check: (a) => subs('get', 'describe', 'logs', 'explain', 'version', 'api-resources', 'api-versions')(a)
      // --watch 会一直挂着等事件，与 tail -f 同类；--raw 直接打 API Server 任意路径，能取到 Secret 正文
      && noFlags('-f', '--follow', '-w', '--watch', '--watch-only', '--raw')(a),
  },
  rpm: {
    check: (a) => a.some((t) => /^-q/.test(t) || t === '--query')
      && !a.some((t) => t.startsWith('-') && !/^-q/.test(t) && t !== '--query')
      && !a.some((t) => ['--install', '--upgrade', '--erase', '--import', '--rebuilddb', '--initdb'].includes(t)),
  },
  // dpkg 的动作藏在选项里（-l 列、-i 装），所以判「必须带读动作、且不带任何写动作」。
  // -x/-e 会把包解到目录，-b 造包，--set-selections/--add-architecture 改状态文件，都算写。
  dpkg: { check: (a) => a.some((t) => DPKG_READ.includes(t)) && noFlags(...DPKG_WRITE)(a) },
  // dpkg-deb 看包内容（-c 列目录、-I 看 control）；-x/-X 解包、-e 抽 control、-b 造包都要确认
  'dpkg-deb': { check: (a) => hasAny('-c', '--contents', '-I', '--info')(a) && noFlags('-x', '-X', '-e', '-b', '--extract', '--vextract', '--control', '--build')(a) },
  // 校验和工具带 --write 会把摘要写回文件（coreutils 8.3+）
  md5sum: { check: noFlags('-w', '--write') },
  sha1sum: { check: noFlags('-w', '--write') },
  sha224sum: { check: noFlags('-w', '--write') },
  sha256sum: { check: noFlags('-w', '--write') },
  sha384sum: { check: noFlags('-w', '--write') },
  sha512sum: { check: noFlags('-w', '--write') },
  b2sum: { check: noFlags('-w', '--write') },
  dnf: { check: (a) => subs('list', 'search', 'info', 'show', 'provides', 'whatprovides', 'repoinfo', 'repolist', 'repoquery', 'needs-restarting', 'version', 'history')(a) && noVerb('undo', 'rollback', 'redo')(a) },
  yum: { check: (a) => subs('list', 'search', 'info', 'show', 'provides', 'whatprovides', 'repolist', 'repoquery', 'history', 'version')(a) && noVerb('undo', 'rollback', 'redo')(a) },
  apt: { check: subs('list', 'show', 'search', 'depends', 'policy', 'madison') },
  'apt-get': { check: subs('changelog') },
  // `pip cache` 是子命令树，list/dir/info 只读、purge/remove 会删缓存
  pip: {
    check: (a) => {
      if (!subs('list', 'show', 'freeze', 'check', 'version', 'cache')(a)) return false;
      if (positional(a)[0] !== 'cache') return noVerb('install', 'uninstall', 'purge', 'remove')(a);
      return ['list', 'dir', 'info'].includes(positional(a)[1]);
    },
  },
  pip3: {
    check: (a) => {
      if (!subs('list', 'show', 'freeze', 'check', 'version', 'cache')(a)) return false;
      if (positional(a)[0] !== 'cache') return noVerb('install', 'uninstall', 'purge', 'remove')(a);
      return ['list', 'dir', 'info'].includes(positional(a)[1]);
    },
  },
  npm: { check: subs('ls', 'list', 'view', 'outdated', 'why') },
  pnpm: { check: subs('ls', 'list', 'view', 'outdated', 'why') },
  yarn: { check: subs('list', 'info', 'why') },
  node: { check: versionOnly },
  python: { check: versionOnly },
  python3: { check: versionOnly },
  java: { check: versionOnly },
  go: { check: subs('version', 'env') },
  crontab: { check: (a) => a.includes('-l') && a.every((t, i) => t === '-l' || t === '-u' || a[i - 1] === '-u') },
  nvm: { check: subs('ls', 'list', 'current', 'version', 'which', 'alias') },

  // 语言与包管理的查询子命令（安装/卸载类动词一律不进表）
  'apt-config': { check: subs('dump', 'shell') },
  gem: { check: subs('list', 'search', 'info', 'specification', 'query', 'which', 'environment', 'env') },
  conda: { check: (a) => subs('list', 'info', 'search', 'env')(a) && noVerb('install', 'remove', 'update', 'create', 'clean')(a) },
  cargo: { check: subs('tree', 'metadata', 'version', 'locate-project', 'help') },

  // 归档与压缩：只有「列目录/校验」模式算读，解包与压包都会落盘
  tar: {
    check: (a) => hasAny('-t', '--list')(a) && noFlags(
      '-x', '-c', '-r', '-u', '--get', '--extract', '--create', '--append', '--update', '--delete',
      '--to-command', '--checkpoint', '--checkpoint-action', '--use-compress-program')(a),
  },
  gzip: { check: (a) => hasAny('-l', '--list', '-t', '--test')(a) && noFlags('-d', '-z', '-f', '-k', '--decompress', '--uncompress', '--compress', '--force', '--keep')(a) },
  bzip2: { check: (a) => hasAny('-l', '--list', '-t', '--test')(a) && noFlags('-d', '-z', '-f', '-k', '--decompress', '--compress', '--force', '--keep')(a) },
  xz: { check: (a) => hasAny('-l', '--list', '-t', '--test')(a) && noFlags('-d', '-z', '-f', '-k', '--decompress', '--compress', '--force', '--keep')(a) },
  zstd: { check: (a) => hasAny('-l', '--list', '-t', '--test')(a) && noFlags('-d', '-z', '-f', '-o', '--decompress', '--compress', '--force', '--output', '--rm')(a) },
  unzip: { check: (a) => hasAny('-l', '--list', '-t', '--test', '-Z', '--zipinfo')(a) && noFlags('-d', '--directory', '-DD')(a) },

  // 只往标准输出写内容的工具：出现输出文件选项就要确认
  jq: { check: noFlags('-o', '--output-file') },
  base64: { check: noFlags('-o', '--output') },
  iconv: { check: noFlags('-o', '--output') },

  // 内核与硬件
  dmesg: { check: noFlags('-C', '-c', '-n', '-w', '--clear', '--read-clear', '--console-level', '--console-off', '--console-on', '--follow') },
  dmidecode: { check: noFlags('--dump-bin', '--lock-memory') },
  lshw: { check: noFlags('-dump', '--output') },
  smartctl: { check: noFlags('-t', '-s', '-o', '-S', '--test', '--set', '--write', '--smartdisable', '--smartenable') },
  'nvidia-smi': {
    check: noFlags('-l', '-r', '-c', '-e', '-f', '-pm', '-lgc', '-rgc', '-pl', '--loop', '--loop-until',
      '--gpu-reset', '--reset', '--persistencemode', '--compute-mode', '--ecc-setting', '--drain',
      '--lock-gpu-clocks', '--reset-gpu-clocks', '--power-limit'),
  },
  lvs: { check: noFlags('--config', '--generate-config', '-f', '--force') },
  pvs: { check: noFlags('--config', '--generate-config', '-f', '--force') },
  vgs: { check: noFlags('--config', '--generate-config', '-f', '--force') },

  // 网络配置查看：写动作全在子命令或 -A/-I/-D 这类选项里
  iptables: {
    check: (a) => hasAny('-L', '-S', '--list', '--list-rules')(a)
      && noFlags('-A', '-I', '-D', '-F', '-N', '-X', '-Z', '-R', '-P', '--append', '--insert',
        '--delete', '--flush', '--new-chain', '--delete-chain', '--zero', '--policy', '--replace')(a),
  },
  'iptables-save': { check: noFlags('-f', '-o', '--output') },
  nft: { check: (a) => subs('list')(a) && noFlags('-f', '--file', '-i')(a) },
  ufw: { check: (a) => subs('status', 'show', 'version')(a) && positional(a).length <= 2 },
  'firewall-cmd': {
    check: (a) => hasAny('--list', '--get', '--state', '--info', '--query')(a)
      && noFlags('--add', '--remove', '--change', '--new', '--delete', '--set', '--reload')(a),
  },
  // nmcli 的模块名前面常跟着 `-t -f 字段`，所以模块名不要求出现在首个非选项位
  nmcli: {
    check: (a) => a.some((t) => ['device', 'dev', 'connection', 'con', 'network', 'net', 'general', 'g'].includes(t))
      && noVerb('connect', 'reconnect', 'disconnect', 'reapply', 'edit', 'delete', 'add', 'modify', 'set',
        'up', 'down', 'reload', 'apply', 'checkpoint', 'on', 'off')(a),
  },
  tcpdump: { check: (a) => hasAny('-c', '--count')(a) && noFlags('-w', '--write', '-W', '-C', '-z', '--post-command')(a) },

  // 证书与摘要：openssl x509 不带 -out 只往标准输出打印；s_client 会挂住交互，不在子命令里
  openssl: {
    check: (a) => subs('x509', 'ciphers', 'dhparam', 'dgst', 'mac', 'version', 'list')(a)
      && noFlags('-out', '-keyout', '-passout', '-CAcreateserial', '-newkey', '-certout', '-out_file')(a),
  },

  // 虚拟化、集群与运行时诊断的只读子命令
  virsh: {
    check: (a) => subs('list', 'dominfo', 'domstate', 'dumpxml', 'netlist', 'nodenames', 'capabilities', 'version')(a)
      && noVerb('destroy', 'shutdown', 'reboot', 'start', 'undefine', 'define', 'setmaxmem', 'attach', 'detach')(a),
  },
  helm: { check: subs('list', 'ls', 'status', 'version', 'history', 'show') },
  'systemd-analyze': { check: subs('blame', 'time', 'critical-chain', 'calendar', 'verify') },
  localectl: { check: statusOnly('status', 'list-x11', 'list-x11-printable', 'list-keymaps', 'list-locales') },
  faillock: { check: noFlags('--reset', '-r') },
  jmap: { check: (a) => hasAny('-histo')(a) && noFlags('-dump', '-F')(a) },
};

/**
 * macOS 专有只读命令。同名的 BSD 工具与 Linux 不同义（`date` 带位置参数是设时钟，
 * `log`/`say`/`open` 在 Linux 表里根本不存在），所以这张表先查，命中即以它为准，
 * 没命中的名字才落回 POSIX 表。
 */
const MAC_BARE = new Set([
  'sw_vers', 'mdfind', 'mdls', 'kextstat', 'otool',
]);

const MAC_SCOPED = {
  // BSD date：位置参数是「设时钟」，`-v`/`-a` 这类调整型 flag 同样落时钟（flagHit 拆不开 `-v+1d`，只能自己扫）；
  // 带 `-j` 的写法只打印换算结果，可以放行。
  date: {
    check: (a) => {
      if (hasAny('-j')(a)) return true;
      if (a.some((t) => /^-[aAcdehmvy]/.test(t))) return false;
      return !positional(a).some((t) => /^\d/.test(t)) && noFlags('-s', '--set')(a);
    },
  },
  // vm_stat 给了间隔却不带 `-c 次数` 就永远不返回（`vm_stat 5`、`vm_stat -s 5` 都会挂着）
  vm_stat: { check: (a) => hasAny('-c')(a) || (noFlags('-s')(a) && !positional(a).some((t) => /^\d/.test(t))) },
  ioreg: { check: noFlags('-w', '-W') },
  launchctl: {
    check: (a) => statusOnly('list', 'print', 'print-cache', 'procinfo', 'info', 'explain', 'version', 'help')(a)
      && noFlags('-w', '--wait')(a),
  },
  // networksetup 的读动作全在 `-get*` / `-list*` 里，`-set*`、`-copyNetworkSettings` 都会写 plist
  networksetup: { check: (a) => a.length > 0 && /^-(get|list)[a-z]/i.test(a[0]) && positional(a).length <= 2 },
  dscl: {
    check: (a) => hasAny('-read', '-list', '-search')(a)
      && noFlags('-create', '-delete', '-change', '-append', '-merge', '-passwd', '-f', '--file')(a),
  },
  pmset: {
    check: (a) => (hasAny('-g')(a) && noFlags('-a', '-b', '-i', '-o', '-u', '-F', '-x')(a))
      || (a[0] === 'log' && a.length === 1),
  },
  diskutil: {
    check: statusOnly('list', 'info', 'infoDisk', 'infoPartition', 'infoPlists', 'description',
      'verifyDisk', 'verifyVolume', 'findMedia', 'help'),
  },
  defaults: { check: (a) => subs('read', 'read-type', 'domains')(a) && positional(a).length <= 3 },
  // log stream 会一直挂着，log collect/erase 写归档或删日志
  log: { check: (a) => subs('show', 'stats')(a) },
  nvram: {
    check: (a) => !a.some((t) => t.includes('=')) && noFlags('-d', '-f', '-u', '-w', '--delete', '--file', '--write')(a)
      && positional(a).length <= 3,
  },
  softwareupdate: {
    check: (a) => hasAny('-l', '--list', '--history')(a)
      && noFlags('-i', '-I', '--install', '--reinstall', '--erase-install', '--fetch-full-installer')(a),
  },
  csrutil: { check: statusOnly('status') },
  // scutil 裸用是交互 REPL；--set 写配置，都得确认
  scutil: {
    check: (a) => hasAny('--nwi', '--get', '--show', '--list', '--version')(a)
      && noFlags('--set', '--persistent', '--comment')(a),
  },
  codesign: {
    check: (a) => hasAny('-d', '--display', '--verify', '-v', '--verbose')(a)
      && noFlags('-s', '--sign', '--remove', '-f', '--force', '--preserve-metadata', '--entitlements', '--generate-entitlement-der')(a),
  },
  brew: {
    check: (a) => {
      if (!a.length || !positional(a).length) return true; // brew / brew --version / brew --prefix
      if (positional(a)[0] === 'services') return a[1] === 'list';
      if (!subs('list', 'info', 'home', 'deps', 'missing', 'config', 'doctor', 'search', 'cat', 'leaves', 'outdated')(a)) return false;
      return noVerb('install', 'uninstall', 'reinstall', 'upgrade', 'update', 'tap', 'untap', 'cleanup',
        'link', 'unlink', 'pin', 'unpin', 'remove')(a);
    },
  },
  system_profiler: { check: noFlags('-outputFilePath', '-jsonFilePath', '-catalog') },
  pkgutil: {
    check: (a) => hasAny('--pkgs', '--files', '--check', '--volume-info', '--history')(a)
      && noFlags('--expand', '--cleanup', '--forget', '--install', '--flatten', '--rebuild', '--register')(a),
  },
  spctl: {
    check: (a) => hasAny('--assess', '--status')(a)
      && noFlags('--add', '--remove', '--enable', '--disable', '--save', '--load')(a),
  },
};

/** 同名命令在两个 shell 里含义相反（POSIX `open` 是 GNU coreutils 的找文件，macOS `open` 启动 App）。 */
const MAC_DENY = new Set(['open', 'say']);

/** Windows 侧选项匹配：cmd 用 `/x`、PowerShell 用 `-Name`，两者都大小写不敏感。 */
function winHit(token, wanted) {
  const t = String(token).toLowerCase();
  const w = String(wanted).toLowerCase();
  return t === w || t.startsWith(w);
}
const winNo = (...bad) => (args) => !args.some((a) => bad.some((b) => winHit(a, b)));
const winHas = (...wanted) => (args) => args.some((a) => wanted.some((b) => winHit(a, b)));

/** cmd 里任意参数都只读的工具。 */
const WIN_BARE = new Set([
  'ver', 'vol', 'systeminfo', 'tasklist', 'driverquery', 'quser', 'qwinsta', 'getmac',
  'dir', 'fc', 'findstr', 'tree', 'where', 'tracert', 'pathping',
]);

const WIN_SCOPED = {
  // cmd 的 date/time 裸用会反过来提示输入新值，只有 /t 是打印；PowerShell 用 Get-Date
  date: { check: (a) => winHas('/t')(a) },
  time: { check: (a) => winHas('/t')(a) },
  chcp: { check: (a) => !positional(a).length },
  set: { check: (a) => !positional(a).length },
  path: { check: (a) => !positional(a).length },
  // cmd 的 sort 用 /O 把结果写成文件，PowerShell 的 Sort-Object 用 -OutputPath
  sort: { check: winNo('/o', '-o', '-outputpath') },
  ipconfig: { check: winNo('/release', '/renew', '/flushdns', '/registerdns', '/setclassid', '/showclassid') },
  route: { check: (a) => a.length > 0 && winHit(a[0], 'print') && winNo('-f', '/f')(a) },
  arp: { check: (a) => winHas('-a', '/a', '-g', '/g')(a) && winNo('-d', '/d', '-delete', '/delete')(a) },
  nslookup: { check: (a) => positional(a).length >= 1 && positional(a).length <= 3 },
  ping: { check: (a) => winHas('-n', '/n')(a) && winNo('-t', '/t')(a) },
  // icacls/cacls 裸用是查看 ACL，写动作全藏在 /grant /p /setowner 这类开关里
  icacls: {
    check: winNo('/grant', '/g', '/d', '/deny', '/setowner', '/so', '/inheritance', '/i',
      '/remove', '/r', '/reset', '/save', '/from', '/chop', '/override', '/ov'),
  },
  cacls: { check: winNo('/p', '/r', '/e', '/d') },
  attrib: { check: (a) => !a.some((t) => /^[+-]/.test(t)) },
  net: {
    check: (a) => subs('share', 'user', 'localgroup', 'globalgroup', 'config', 'session',
      'statistics', 'stats', 'view', 'time', 'help', 'accounts', 'domain', 'sent', 'files')(a)
      && winNo('/add', '/delete', '/del')(a)
      && noVerb('start', 'stop', 'pause', 'continue', 'use', 'disconnect', 'rename')(a),
  },
  // cmd 的 sc 是服务控制，只读动作是 query 一族；PowerShell 里 sc 是 Set-Content，
  // 带这些子命令过去只会因为缺参数报错，两边都不会写东西
  sc: { check: (a) => subs('query', 'queryex', 'qc', 'qs', 'enumdepend', 'showsids', 'help')(a) },
  reg: { check: (a) => subs('query', 'compare')(a) },
  schtasks: {
    check: (a) => a.length > 0 && winHit(a[0], '/query') && winNo('/create', '/delete', '/change', '/run', '/end', '/xml', '/ru', '/rp')(a),
  },
  vssadmin: { check: (a) => /^list/i.test(a[0] || '') && winNo('/quiet', '/forcerestart', '/noprompt')(a) },
  // wmic 的 /output:/append: 会把查询结果写成文件，比 call/create 更隐蔽
  wmic: {
    check: (a) => winHas('get', 'list')(a)
      && noVerb('call', 'create', 'delete', 'set', 'associate', 'put', 'subscribe')(a)
      && winNo('/output', '/append', '/failfast', '/trace')(a),
  },
  gpresult: { check: (a) => winNo('/h', '/x', '/f', '/force', '/report')(a) && winHas('/r', '/v', '/scope')(a) },
  powercfg: {
    check: (a) => winHas('/list', '/query')(a)
      && winNo('/change', '/setactive', '/delete', '/setac', '/setdc', '/import', '/restoredefaultschemes', '/name', '/duplicatescheme')(a),
  },
};

/**
 * cmd/PowerShell 里名字本身就带破坏性、或裸用会挂住等输入的命令，判 false 后不再落回 POSIX 表
 * （POSIX 表里没有 `more`/`start`，落回去反而要确认，这里明确列出来是为了让口径写在纸面上）。
 */
const WIN_DENY = new Set([
  'open', 'say', 'start', 'control', 'msiexec', 'regsvr32', 'cscript', 'wscript', 'more', 'tracecert',
]);

/** PowerShell 里动词本身只读的 cmdlet；Out/Format/Write 有会落盘或弹交互的特例，单独列。 */
const PS_READ_VERBS = ['Get', 'Test', 'Measure', 'Compare', 'Select', 'Where', 'Group', 'Sort', 'ConvertTo', 'ConvertFrom', 'Resolve', 'Split', 'Join'];
const PS_READ_NAMES = [
  'Format-List', 'Format-Table', 'Format-Custom', 'Format-Wide',
  'Write-Host', 'Write-Output', 'Write-Verbose', 'Write-Warning', 'Write-Information', 'Write-Debug',
];
/** 明确写文件、执行代码或弹窗/常驻的 cmdlet（小写比对，PowerShell 大小写不敏感）。 */
const PS_DENY_NAMES = new Set([
  'out-file', 'out-gridview', 'out-printer', 'tee-object', 'add-content', 'set-content', 'clear-content',
  'get-credential', 'format-volume', 'format-filerecord', 'convertto-securestring',
]);
const PS_READ_ALIASES = new Set([
  'gci', 'gi', 'gp', 'gt', 'gps', 'gcm', 'gm', 'gmo', 'gl', 'sls', 'select', 'measure', 'ps',
  'ls', 'dir', 'cat', 'type', 'echo', 'write', 'compare', 'group',
  // `help`/`man` 是 Get-Help 的包装函数，会走 Out-Host -Paging 等按键，等不到命令结束
]);

/** 名字里带路径与扩展名的可执行文件取裸名，cmd/PowerShell 都大小写不敏感。 */
function winBaseName(token) {
  return String(token).replace(/^.*[\\/]/, '').replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();
}

/** 把结果导向文件的选项：cmd 的 `/O` 与 PowerShell 的 `-OutputPath` 都藏在参数里。 */
const WIN_WRITE_FLAGS = ['-outputpath', '-outfile', '/o', '-o'];
function winArgsWrite(args) {
  return args.some((t) => WIN_WRITE_FLAGS.some((f) => winHit(t, f)));
}

/**
 * PowerShell 侧判定（动词表 + 少量内置别名）。返回 null 表示这个名字不是 cmdlet/别名，
 * 交给 cmd 表或 POSIX 表——`git`、`docker`、`node` 在 PowerShell 里就是同名可执行文件，参数形状一致。
 */
function psReadOnlySegment(parts) {
  const [cmd, ...args] = parts;
  const name = winBaseName(cmd);
  if (name.indexOf('-') < 0) {
    if (!PS_READ_ALIASES.has(name)) return null;
    return !winArgsWrite(args);
  }
  if (PS_DENY_NAMES.has(name)) return false;
  if (winArgsWrite(args)) return false;
  const verb = name.slice(0, name.indexOf('-'));
  if (PS_READ_VERBS.some((v) => v.toLowerCase() === verb)) return true;
  return PS_READ_NAMES.some((n) => n.toLowerCase() === name);
}

function winReadOnlySegment(rawSegment) {
  const parts = tokenize(rawSegment);
  if (!parts.length) return null;
  const ps = psReadOnlySegment(parts);
  if (ps !== null) return ps;
  const name = winBaseName(parts[0]);
  const args = parts.slice(1);
  if (WIN_DENY.has(name)) return false;
  if (name === 'powershell' || name === 'pwsh') return psCommand(args);
  if (name === 'cmd') return cmdInvoke(args);
  if (WIN_BARE.has(name)) return true;
  const scoped = Object.prototype.hasOwnProperty.call(WIN_SCOPED, name) ? WIN_SCOPED[name] : null;
  if (!scoped) return null;
  try {
    return scoped.check(args);
  } catch (_) {
    return false;
  }
}

/** `powershell -Command "…"`：只放行 -Command 后面那一串，-File/-EncodedCommand 能跑任意脚本。 */
function psCommand(args) {
  if (args.some((t) => /^-(f|fi|fil|file|e|en|enc|encodedcommand)$/i.test(t))) return false;
  const idx = args.findIndex((t) => /^-(c|co|com|comm|comman|command)$/i.test(t));
  if (idx < 0) return false;
  if (args.slice(0, idx).some((t) => !t.startsWith('-'))) return false;
  const inner = args.slice(idx + 1);
  if (!inner.length) return false;
  return winStatements(inner.join(' '));
}

/** `cmd /c dir /w`：内层再走一次 Windows 判定；内层的 `&` 断句器已经先一步否掉了。 */
function cmdInvoke(args) {
  if (!/^\/(c|k)$/i.test(args[0] || '')) return false;
  const inner = args.slice(1);
  if (!inner.length) return false;
  return winStatements(inner.join(' '));
}

function winStatements(text) {
  const segs = splitStatements(text, 'windows');
  if (!segs || !segs.length) return false;
  return segs.every((s) => readOnlySegment(s, 'windows') === true);
}

/** 探测结果 -> 用哪张表。Git-bash/Cygwin/WSL 的 uname 先判，那上面的 shell 是 POSIX。 */
function shellFamily(info) {
  const uname = String((info && info.uname) || '');
  if (/MINGW|MSYS|CYGWIN|WSL/i.test(uname)) return 'posix';
  const p = info && info.platform;
  if (p === 'darwin') return 'darwin';
  if (p === 'windows') return 'windows';
  if (p === 'linux') return 'posix';
  return 'unknown';
}

/** 绝对路径的常见 bin 前缀不改变判定：`/bin/ls`、`/usr/sbin/ip`、`/usr/local/bin/node` 与裸名字同等待遇。 */
function stripBinPrefix(cmd) {
  return cmd.replace(/^\/(?:usr\/)?(?:local\/)?s?bin\//, '');
}

function macReadOnlySegment(rawSegment) {
  const parts = tokenize(rawSegment);
  if (!parts.length) return null;
  const name = stripBinPrefix(parts[0]);
  if (MAC_DENY.has(name)) return false;
  if (MAC_BARE.has(name)) return true;
  const scoped = Object.prototype.hasOwnProperty.call(MAC_SCOPED, name) ? MAC_SCOPED[name] : null;
  if (!scoped) return null;
  try {
    return scoped.check(parts.slice(1));
  } catch (_) {
    return false;
  }
}

/**
 * 按未加引号的控制符断句：`;` `&&` `||` `|` 与换行。
 * 返回 null 表示无法可靠断句（后台 `&`、`|&`、子 shell 括号、引号未闭合、结尾悬空反斜杠），
 * 调用方一律按写操作处理。引号内的反斜杠语义照 bash：单引号内不转义，
 * 双引号内只转义 `$ ` " \ 与续行——`echo 'don\'t; rm -rf /'` 就靠这条不会误判成只读。
 * `shell === 'windows'` 时反引号按 PowerShell 语义处理：双引号内是转义符，裸用是定界字符串，
 * 里面不能插 `` `; ``（`Get-Date` 这类连字符会被误断）。
 */
function splitStatements(text, shell = 'posix') {
  const btick = shell === 'windows';
  const out = [];
  let cur = '';
  let quote = '';
  let i = 0;
  const flush = () => { if (cur.trim()) out.push(cur); cur = ''; };
  while (i < text.length) {
    const ch = text[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && '$`"\\\n'.includes(text[i + 1] || '')) {
        cur += ch + text[i + 1];
        i += 2;
        continue;
      }
      if (btick && quote === '"' && ch === '`' && text[i + 1] && text[i + 1] !== '\n') {
        cur += ch + text[i + 1];
        i += 2;
        continue;
      }
      cur += ch;
      i += 1;
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; i += 1; continue; }
    if (ch === '`') {
      if (!btick) return null;
      quote = '`';
      cur += ch;
      i += 1;
      continue;
    }
    if (ch === '\\') {
      if (i + 1 >= text.length) return null;
      cur += ch + text[i + 1];
      i += 2;
      continue;
    }
    const pair = text.slice(i, i + 2);
    if (pair === '&&' || pair === '||') { flush(); i += 2; continue; }
    if (ch === ';' || ch === '\n') { flush(); i += 1; continue; }
    if (ch === '|') {
      if (text[i + 1] === '&') return null;
      flush();
      i += 1;
      continue;
    }
    if (ch === '&' || ch === '(' || ch === ')') return null;
    cur += ch;
    i += 1;
  }
  if (quote) return null;
  flush();
  return out;
}

/** 按未加引号的空白切词，并丢掉引号本身（反引号是 PowerShell 的定界符，也当引号处理）。 */
function tokenize(segment) {
  const out = [];
  let cur = '';
  let quote = '';
  let started = false;
  const flush = () => { if (started) { out.push(cur); cur = ''; started = false; } };
  for (const ch of segment) {
    if (quote) {
      if (ch === quote) quote = '';
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; started = true; continue; }
    if (/\s/.test(ch)) { flush(); continue; }
    cur += ch;
    started = true;
  }
  flush();
  return out;
}

function readOnlySegment(rawSegment, family = 'posix') {
  if (family === 'darwin') {
    const mac = macReadOnlySegment(rawSegment);
    if (mac !== null) return mac;
  }
  if (family === 'windows') {
    const win = winReadOnlySegment(rawSegment);
    if (win !== null) return win;
  }
  const parts = tokenize(rawSegment);
  if (!parts.length) return false;
  const [cmd, ...args] = parts;
  const name = stripBinPrefix(cmd);
  if (name === 'timeout') {
    const inner = parts.slice(1).filter((t, i) => !t.startsWith('-') && !(i === 0 && /^\d+(\.\d+)?[smhd]?$/.test(t)));
    return inner.length > 0 && readOnlySegment(inner.join(' '), family);
  }
  if (BARE.has(name)) return true;
  const scoped = Object.prototype.hasOwnProperty.call(SCOPED, name) ? SCOPED[name] : null;
  if (!scoped) return false;
  try {
    return scoped.check(args);
  } catch (_) {
    return false;
  }
}

function isReadOnly(command, family = 'posix') {
  const text = String(command || '');
  if (!text.trim()) return false;
  const stripped = text.replace(family === 'windows' ? REDIRECT_NOISE_WIN : REDIRECT_NOISE, ' ');
  if (UNSAFE.some((re) => re.test(stripped))) return false;
  // 平台没探出来时按 POSIX 判，但 cmd 的短开关（`/q`、`/O`、`/O:out.txt`）长得像路径，一律要确认
  if (family === 'unknown' && stripped.split(/\s+/).some((t) => /^\/\w{1,2}$/.test(t) || /^\/[\w-]+:/.test(t))) return false;
  const segments = splitStatements(stripped, family === 'windows' ? 'windows' : 'posix');
  if (!segments || !segments.length) return false;
  return segments.every((segment) => readOnlySegment(segment, family));
}

const TOOL_OUTPUT_LIMIT = 4000;
/** 文件工具的行窗口与整文件上限：读窗口对齐 clip() 的体量；写上限要给 base64 留出 Linux 单参数 128KB（MAX_ARG_STRLEN）的空间。 */
const FILE_LINE_CAP = 500;
const FILE_MAX_BYTES = 80 * 1024;
/** 内容检索返回的匹配条数上限与单行截断：压缩后的 JS/CSS 一行几万字符，整行返回等于把窗口烧光。 */
const GREP_MATCH_CAP = 200;
const GREP_LINE_CLIP = 400;
/**
 * 后台任务：run_command 超时后不销毁通道，命令继续在远端跑，由 wait / cancel 工具接手。
 * 表按会话归并且跨回合保留——部署往往在上一轮超时、下一轮才等到结果；会话结束时统一清掉。
 */
const JOB_MAX = 6;
const JOB_WAIT_DEFAULT_SEC = 30;
const JOB_WAIT_MAX_SEC = 120;
const jobsBySession = new Map();
const reservedJobSlots = new Map();
let jobSeq = Date.now() * 100 + crypto.randomInt(100);
/** 探针标记：存在与非空各带一个回来，不靠退出码猜——sed/tail 读不到（没权限）和文件不存在都是非零。 */
/** 路径只收安全字符集：引号、反斜杠、`$` 与反引号一律排除，跳不出单引号；空格是安全的。 */
const FILE_PATH_RE = /^[\w./~+:@\- ]+$/;

/** 联网下载是本机唯一「从公网落盘」的入口：只放 http/https，单文件封顶，超时按空闲算。 */
const FETCH_MAX_REDIRECTS = 5;
const FETCH_MAX_BYTES = 512 * 1024 * 1024;
const FETCH_IDLE_TIMEOUT_MS = 30000;
const FETCH_PROGRESS_MS = 250;

function aiToolError(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * 当前工具调用的局部上下文：并行执行时多个工具同时在跑，不能用闭包变量区分，
 * 这里用 AsyncLocalStorage 把 callId 与落盘函数带进 clip()。
 */
const callScope = new AsyncLocalStorage();
const fileWrites = new Map();

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

async function serializeFileWrite(host, file, signal, work) {
  const key = JSON.stringify([host.target?.assetId || host.sessionId, path.posix.normalize(String(file ?? '').trim())]);
  const previous = fileWrites.get(key) || Promise.resolve();
  let release;
  const done = new Promise((resolve) => { release = resolve; });
  const tail = previous.then(() => done);
  fileWrites.set(key, tail);
  tail.then(() => { if (fileWrites.get(key) === tail) fileWrites.delete(key); });
  let cancel;
  try {
    if (signal && !signal.aborted) {
      await Promise.race([previous, new Promise((resolve) => {
        cancel = resolve;
        signal.addEventListener('abort', cancel, { once: true });
      })]);
    } else if (!signal) {
      await previous;
    }
    if (signal?.aborted || callScope.getStore()?.batch?.halted) {
      return { channel: 'file', canceled: true, text: '已停止，文件没有写入。' };
    }
    return await work();
  } finally {
    if (cancel) signal.removeEventListener('abort', cancel);
    release();
  }
}

function remoteWriteLock(host, signal) {
  return async (file, write) => {
    const result = await serializeFileWrite(host, file, signal, write);
    if (result?.canceled) throw aiToolError('AI_XFER_CANCELED', 'transfer stopped before publishing');
    return result;
  };
}
/** 单份转存上限与目录保留份数：工具输出是排障素材，不是用户资料，超量就滚动淘汰。 */
const SPOOL_MAX_BYTES = 20 * 1024 * 1024;
const SPOOL_MAX_FILES = 400;

/** 给模型的输出做长度收敛，头尾保留比只留头部更有用（报错通常在末尾）；完整内容转存本机供后续读取。 */
function clip(text, limit = TOOL_OUTPUT_LIMIT) {
  const s = redactToolOutput(text);
  if (s.length <= limit) return s;
  const head = s.slice(0, Math.floor(limit * 0.6));
  const tail = s.slice(-Math.floor(limit * 0.4));
  const scope = callScope.getStore();
  // 只有大窗口（要整段输出）才值得转存；两百字的摘要裁剪本来就不需要全文
  const file = scope && scope.spool && limit >= 600 ? scope.spool(s) : '';
  const note = '…(已截断 ' + (s.length - limit) + ' 字'
    + (file ? '，完整输出已存到本机文件 ' + file + '，需要时用 read_local_file 读取' : '') + ')…';
  return head + '\n' + note + '\n' + tail;
}

/** 计划状态白名单：模型偶尔会自创状态，脏值统一按待办处理。 */
const TODO_STATUS = ['pending', 'in_progress', 'completed'];

function normalizeTodos(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(0, 12)) {
    if (!item || typeof item !== 'object') continue;
    const content = String(item.content == null ? '' : item.content).trim().slice(0, 200);
    if (!content) continue;
    out.push({ content, status: TODO_STATUS.includes(item.status) ? item.status : 'pending' });
  }
  return out;
}

function summarizeTodos(todos) {
  const done = todos.filter((t) => t.status === 'completed').length;
  const active = todos.filter((t) => t.status === 'in_progress').map((t) => t.content);
  return '计划已更新：' + done + '/' + todos.length + ' 已完成'
    + (active.length ? '，进行中：' + active.join('；') : '');
}

/** 把超长工具输出转存到本机数据目录，返回文件绝对路径；失败时返回空串（调用方退回纯截断）。 */
function spoolToolOutput(ctx, callId, toolName, text) {
  try {
    const base = typeof ctx.dataDir === 'function' ? ctx.dataDir() : '';
    if (!base) return '';
    const dir = path.join(base, 'tool-output');
    fs.mkdirSync(dir, { recursive: true });
    pruneSpool(dir);
    const name = (String(toolName || 'tool') + '-' + String(callId || '')).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80)
      || crypto.randomUUID();
    const file = path.join(dir, name + '-' + crypto.randomUUID() + '.log');
    const bytes = Buffer.from(text, 'utf8');
    fs.writeFileSync(file, bytes.length > SPOOL_MAX_BYTES
      ? Buffer.concat([bytes.subarray(0, SPOOL_MAX_BYTES), Buffer.from('\n[日志达到保留上限]\n')])
      : bytes, { mode: 0o600, flag: 'wx' });
    return file;
  } catch (_) {
    return '';
  }
}

/** 转存目录的滚动淘汰：超过保留份数就按修改时间删掉最老的一半，避免长期使用堆成垃圾场。 */
function pruneSpool(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (_) {
    return;
  }
  if (names.length <= SPOOL_MAX_FILES) return;
  const rows = [];
  for (const name of names) {
    try {
      const st = fs.statSync(path.join(dir, name));
      rows.push({ name, at: st.mtimeMs });
    } catch (_) { /* 并发删除或权限问题都跳过这一个 */ }
  }
  rows.sort((a, b) => a.at - b.at);
  for (const row of rows.slice(0, Math.max(0, rows.length - Math.floor(SPOOL_MAX_FILES / 2)))) {
    try {
      fs.rmSync(path.join(dir, row.name), { force: true });
    } catch (_) { /* 淘汰失败不影响本次调用 */ }
  }
}

/** 只放 http/https：重定向的每一跳都要重新过一遍，否则 302 到 file:// 就绕开了白名单。 */
function fetchUrlParts(raw) {
  let u;
  try {
    u = new URL(String(raw).trim());
  } catch (_) {
    throw aiToolError('AI_FETCH_URL', '不是合法的 URL：' + String(raw).slice(0, 200));
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw aiToolError('AI_FETCH_URL', '只支持 http/https 地址，收到 ' + u.protocol);
  }
  return u;
}

/** 落点文件名只取 URL 最后一段（或模型显式给的 filename），去掉目录分隔与控制字符，跳不出下载目录。 */
function fetchFileName(given, u) {
  let raw = typeof given === 'string' ? given.trim() : '';
  if (!raw) {
    const seg = u.pathname.split('/').filter(Boolean).pop() || '';
    try {
      raw = decodeURIComponent(seg);
    } catch (_) {
      raw = seg;
    }
  }
  const name = raw.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/^\.+/, '').slice(0, 120);
  if (!name) {
    throw aiToolError('AI_FETCH_URL', '这个地址里取不到可用的文件名，请用 filename 指定一个。');
  }
  return name;
}

/**
 * 主进程里一律优先用 Electron 的 net：它走 Chromium 网络栈，默认跟随系统代理（梯子），
 * 而 Node 的 http/https 完全不认系统代理——开了代理的用户反而绕不过去、慢在直连上。
 * 单测与脚本里没有 electron 模块，回落 Node 实现。
 */
function electronNet() {
  try {
    const electron = require('electron');
    if (electron && electron.net && typeof electron.net.request === 'function') return electron.net;
  } catch (_) { /* 非 Electron 环境 */ }
  return null;
}

/** 发起 GET 并跟随重定向，返回可读的响应流；非 200 与协议不合法都在这里拦下。 */
function openFetchStream(u, signal, redirects = 0) {
  const net = electronNet();
  if (net) return openNetStream(net, u, signal);
  return openNodeStream(u, signal, redirects);
}

/** Electron net 版：重定向交给 Chromium（默认 follow），协议范围也由它保证只有 http/https。 */
function openNetStream(net, u, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const done = (res) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(res);
    };
    const onAbort = () => {
      req.abort();
      fail(aiToolError('AI_FETCH_CANCELED', '用户已停止这一轮，下载没有完成'));
    };
    const req = net.request({ url: u.toString(), method: 'GET', redirect: 'follow' });
    req.setHeader('user-agent', 'NovoTerminal');
    req.setHeader('accept', '*/*');
    // Electron 的 ClientRequest 没有 setTimeout，空闲超时自己盯
    timer = setTimeout(() => {
      req.abort();
      fail(aiToolError('AI_FETCH_TIMEOUT', '连接超过 ' + Math.round(FETCH_IDLE_TIMEOUT_MS / 1000) + ' 秒没有响应'));
    }, FETCH_IDLE_TIMEOUT_MS);
    req.on('response', (res) => {
      const code = Number(res.statusCode) || 0;
      if (code !== 200) {
        if (typeof res.resume === 'function') res.resume();
        return fail(aiToolError('AI_FETCH_HTTP', 'HTTP ' + code + (res.statusMessage ? ' ' + res.statusMessage : '') + '，这个地址拿不到文件'));
      }
      done(res);
    });
    req.on('error', (error) => {
      if (settled) return;
      fail(aiToolError('AI_FETCH_HTTP', '请求失败：' + String((error && error.message) || error).slice(0, 200)));
    });
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    req.end();
  });
}

/** 纯 Node 版（单测、脚本）：不认系统代理，只用于没有 Electron net 的场合。 */
function openNodeStream(u, signal, redirects) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const mod = u.protocol === 'https:' ? https : http;
    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const done = (res) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(res);
    };
    const onAbort = () => {
      req.destroy();
      fail(aiToolError('AI_FETCH_CANCELED', '用户已停止这一轮，下载没有完成'));
    };
    const req = mod.get(u, {
      headers: { 'user-agent': 'NovoTerminal', accept: '*/*' },
      timeout: FETCH_IDLE_TIMEOUT_MS,
    }, (res) => {
      const code = Number(res.statusCode) || 0;
      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume();
        if (redirects >= FETCH_MAX_REDIRECTS) {
          return fail(aiToolError('AI_FETCH_HTTP', '重定向超过 ' + FETCH_MAX_REDIRECTS + ' 次，已放弃'));
        }
        let next;
        try {
          next = fetchUrlParts(new URL(res.headers.location, u).toString());
        } catch (error) {
          return fail(error);
        }
        return openNodeStream(next, signal, redirects + 1).then(done, fail);
      }
      if (code !== 200) {
        res.resume();
        return fail(aiToolError('AI_FETCH_HTTP', 'HTTP ' + code + (res.statusMessage ? ' ' + res.statusMessage : '') + '，这个地址拿不到文件'));
      }
      done(res);
    });
    req.on('timeout', () => {
      req.destroy(aiToolError('AI_FETCH_TIMEOUT', '连接或传输超过 ' + Math.round(FETCH_IDLE_TIMEOUT_MS / 1000) + ' 秒没有进展'));
    });
    req.on('error', fail);
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/**
 * 把响应流写成文件：先落 .part，校验通过才改名，失败或中断就删掉——
 * 半截文件一旦留在下载目录里，下一步上传就会把坏包发到服务器上。
 */
function writeFetchStream(res, dest, opts = {}) {
  const { signal, onBytes, expectSha256 } = opts;
  return new Promise((resolve, reject) => {
    const part = path.join(path.dirname(dest), '.novo-fetch-' + crypto.randomUUID() + '.part');
    const hash = crypto.createHash('sha256');
    const total = Number(res.headers['content-length']) || 0;
    const ws = fs.createWriteStream(part, { flags: 'wx', mode: 0o600 });
    let bytes = 0;
    let last = 0;
    let ended = false;
    let settled = false;
    let publishing = false;
    const onAbort = () => fail(aiToolError('AI_FETCH_CANCELED', '用户已停止这一轮，下载中断，未完成的文件已删除'));
    // 传输阶段的空闲超时：代理断了或对端不吐数据时不能一直挂着
    let idle = setTimeout(() => fail(aiToolError('AI_FETCH_TIMEOUT', '传输超过 ' + Math.round(FETCH_IDLE_TIMEOUT_MS / 1000) + ' 秒没有进展')), FETCH_IDLE_TIMEOUT_MS);
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(idle);
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(arg);
    };
    const fail = (err) => {
      if (settled || publishing) return;
      settled = true;
      clearTimeout(idle);
      if (signal) signal.removeEventListener('abort', onAbort);
      res.destroy();
      const cleanup = () => {
        try { fs.unlinkSync(part); } catch (_) { /* 没写成就不用删 */ }
        reject(err);
      };
      if (ws.closed) cleanup();
      else ws.once('close', cleanup);
      ws.destroy();
    };
    res.on('data', (chunk) => {
      if (settled) return;
      clearTimeout(idle);
      idle = setTimeout(() => fail(aiToolError('AI_FETCH_TIMEOUT', '传输超过 ' + Math.round(FETCH_IDLE_TIMEOUT_MS / 1000) + ' 秒没有进展')), FETCH_IDLE_TIMEOUT_MS);
      bytes += chunk.length;
      if (bytes > FETCH_MAX_BYTES) {
        return fail(aiToolError('AI_FETCH_SIZE', '文件超过单次下载上限 ' + fmtSize(FETCH_MAX_BYTES) + '，已中断'));
      }
      hash.update(chunk);
      // 背压：Electron 的响应流同样是 Readable，但不保证实现了 pause/resume
      if (!ws.write(chunk) && typeof res.pause === 'function') res.pause();
      const now = Date.now();
      if (onBytes && (now - last >= FETCH_PROGRESS_MS || (total > 0 && bytes === total))) {
        last = now;
        onBytes(bytes, total);
      }
    });
    ws.on('drain', () => {
      if (typeof res.resume === 'function') res.resume();
    });
    res.on('error', fail);
    res.on('close', () => {
      if (!ended) fail(aiToolError('AI_FETCH_INCOMPLETE', '远端在下载完成前关闭了响应'));
    });
    ws.on('error', fail);
    res.on('end', () => {
      ended = true;
      ws.end();
    });
    // 等 fd 真的关掉再改名：Windows 上开着句柄改名的结果不确定
    ws.on('close', async () => {
      if (settled || !ended) return;
      const digest = hash.digest('hex');
      const want = typeof expectSha256 === 'string' ? expectSha256.trim().toLowerCase() : '';
      if (want && digest !== want) {
        try { fs.unlinkSync(part); } catch (_) { /* 删不掉也要如实报错 */ }
        return finish(reject, aiToolError('AI_FETCH_SHA', 'sha256 不匹配：期望 ' + want + '，实际 ' + digest + '，文件已丢弃'));
      }
      publishing = true;
      clearTimeout(idle);
      signal?.removeEventListener('abort', onAbort);
      try {
        await publishLocalFile(part, dest, opts.overwrite);
      } catch (error) {
        try { fs.unlinkSync(part); } catch (_) { /* 同上 */ }
        return finish(reject, error);
      }
      try { fs.unlinkSync(part); } catch (_) {}
      finish(resolve, { bytes, sha256: digest });
    });
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/**
 * 工具可见性元数据：集中声明「这个工具在什么环境下才该报给模型」，dispatch 与实现仍在各自函数里。
 * mode: terminal=仅内嵌终端面板；workspace=仅 AI 工作台；primary=主助手（子代理不报）；
 * read=只读工具（子代理只报这一类）；platform: posix=目标全是 Windows 主机时不报；
 * search=需要联网搜索配置；skills=需要至少发现一个技能。
 */
const TOOL_VIEW = {
  read_terminal_screen: { mode: 'terminal', readScreen: true },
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
      description: '把一个只读探查任务交给子代理：它在与本会话相同的资产范围内自行执行多条只读命令、读取文件，只把结论交回来，原始输出不会占用你的上下文。适合「在多台机器上找异常、对比配置差异、翻日志定位问题」这类会产生大量输出但只需要结论的工作。子代理不能写文件、不能执行写操作、不能向用户提问；任务描述要自包含（查什么、在哪查、交回什么）。',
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

/** 超时文案：亚秒级的配置也要说得出数字，不能显示成「超过 0 秒」。 */
const secText = (ms) => {
  const sec = Math.max(0, Number(ms) || 0) / 1000;
  return (sec >= 10 ? Math.round(sec) : sec.toFixed(1)) + ' 秒';
};

/** 会话的后台任务表；工作台没有真实 SSH 会话时统一挂在 ai-workspace 下。 */
function jobsOf(sessionId) {
  const key = sessionId || 'local';
  let map = jobsBySession.get(key);
  if (!map) {
    map = new Map();
    jobsBySession.set(key, map);
  }
  return map;
}

/**
 * 等通道结束、超时或用户停止：停止等同于销毁通道（与旧行为一致，返回 SSH_EXEC_CANCELED），
 * 超时只如实报告，由调用方决定是销毁还是转后台。
 */
function settleOrTimeout(handle, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let timer;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    handle.started.then(() => {
      if (!settled) timer = setTimeout(() => finish({ timeout: true }), timeoutMs);
    });
    handle.done.then((out) => finish({ out }), (error) => finish({ error }));
  });
}

async function runJobCommand(scope, target, line, timeout, signal, onStart, meta) {
  const map = jobsOf(scope);
  const reserved = reservedJobSlots.get(scope) || 0;
  const active = [...map.values()].filter((job) => !job.finished).length;
  if (active + reserved >= JOB_MAX) {
    return { error: aiToolError('AI_JOB_CAPACITY', '本会话的后台任务名额已满，命令未执行。请先等待现有任务结束。') };
  }
  reservedJobSlots.set(scope, reserved + 1);
  try {
    const handle = spawn(target.client, line, target.charset, signal);
    handle.started.then(() => { if (handle.startedAt) onStart?.(); });
    const raced = await settleOrTimeout(handle, timeout);
    if (!raced.timeout) return raced;
    return { ...raced, handle, job: registerJob(map, handle, meta) };
  } finally {
    const remaining = reservedJobSlots.get(scope) - 1;
    if (remaining) reservedJobSlots.set(scope, remaining);
    else reservedJobSlots.delete(scope);
  }
}

function outputSince(out, stream, offset = 0) {
  const dropped = out[stream + 'Dropped'] || 0;
  const lost = Math.max(0, dropped - offset);
  const tail = String(out[stream] || '').slice(Math.max(0, offset - dropped));
  return (lost ? '[有 ' + lost + ' 字超出 SSH 输出缓冲区，未保留]\n' : '') + tail;
}

function outputCursor(out, stream) {
  return (out[stream + 'Dropped'] || 0) + out[stream].length;
}

function registerJob(map, handle, meta) {
  if (map.size >= JOB_MAX) {
    const oldestFinished = [...map.values()].find((job) => job.finished);
    if (oldestFinished) map.delete(oldestFinished.id);
  }
  const current = handle.output();
  const job = {
    id: 'j' + (jobSeq += 1), handle,
    offset: outputCursor(current, 'stdout'), stderrOffset: outputCursor(current, 'stderr'),
    startedAt: handle.startedAt,
    host: meta.host || '', assetName: meta.assetName || '',
    finished: false, exitCode: null,
  };
  map.set(job.id, job);
  job.remember = () => meta.remember?.({
    id: job.id, target: job.assetName || job.host, started: job.startedAt,
    finished: job.doneAt, exitCode: job.exitCode, exitSignal: job.exitSignal, stopRequested: job.stopRequested,
  });
  job.remember();
  handle.done.then(
    (out) => {
      job.finished = true;
      job.exitCode = out.code;
      job.exitSignal = out.exitSignal;
      job.doneAt = Date.now();
      job.remember();
    },
    () => { job.finished = true; job.doneAt = Date.now(); job.remember(); },
  );
  return job;
}

function cancelSessionJobs(sessionId) {
  const key = sessionId || 'local';
  const map = jobsBySession.get(key);
  if (!map) return;
  for (const job of map.values()) {
    try { job.handle.cancel('SSH_EXEC_CANCELED', 'session closed'); } catch (_) {}
  }
  jobsBySession.delete(key);
}

/**
 * @param {object} ctx { sessionId, target, cwd, settings, requestApproval, requestChoice, readScreen, signal, log, hosts, workspace, listAssets }
 * hosts 是本轮的执行目标（主主机在前，target 为 execTarget 返回值）；单机会话缺省为只有主主机，
 * run_command 多机扇出、审批卡的主机清单与系统提示里的范围说明都以它为准。
 * workspace（AI 工作台）没有宿主 SSH 会话：target 为 null，hosts 只含渲染端选定的后台通道；
 * 一个都没选时执行类工具如实报错（聊天不受影响），list_assets 供模型查看可选择的资产。
 */
function createTools(ctx) {
  const { sessionId, target, cwd, settings, requestApproval, requestChoice, readScreen, signal, log } = ctx;
  const jobScope = ctx.jobScope || sessionId;
  /** 子代理模式：只报只读工具，写操作在闸门处直接拦下。 */
  const readOnlyOnly = ctx.subagent === true;
  const hosts = Array.isArray(ctx.hosts)
    ? ctx.hosts
    : (target ? [{ sessionId, host: target.host, target }] : []);
  /** 空范围的统一回话：模型据此引导用户去选资产，而不是对着空气执行。 */
  const noHostOutcome = (channel) => ({
    channel,
    failed: true,
    text: '当前没有选择任何目标资产，无法执行。请让用户在面板下方的资产范围里选择主机（可提示用户点击输入框旁的「+」），或先用 list_assets 帮用户挑选。',
  });
  let family = 'posix';
  let shell = 'posix';
  let shellProbe;

  async function resolveShell() {
    if (!shellProbe) {
      shellProbe = familyOf(hosts[0]).then((result) => {
        family = result;
        shell = family === 'windows' ? 'windows' : 'posix';
        if (family === 'unknown') shellProbe = null;
      });
    }
    await shellProbe;
  }

  /**
   * 统一审批闸门：先按「内置默认规则 + 用户规则」求值，规则放行就静默执行、规则拒绝就直接拦下，
   * 都没命中才落到三档审批级别与只读判定的基础结论，需要询问时才弹卡片。
   * save 是「始终允许」要沉淀的规则建议，由各工具按自己的资源形态给出。
   * 返回 { effect, command? }：用户在卡片里改过命令时 command 是改后的那一版。
   */
  async function gate(input) {
    if (signal?.aborted || callScope.getStore()?.batch?.halted) return { effect: 'canceled' };
    // 子代理只做只读：写操作在本地直接拦下，不占用父会话的审批卡片
    if (readOnlyOnly && input.readOnly !== true) return { effect: 'subagent-deny' };
    const evaluate = () => evaluatePermission({
      action: input.action,
      resource: input.resource,
      readOnly: input.readOnly === true,
      mode: settings.permission,
      rules: settings.permissionRules,
      assetId: input.assetId,
    });
    const verdict = evaluate();
    if (verdict.effect === 'allow') return { effect: 'allow' };
    if (verdict.effect === 'deny') {
      log && log.info('ai', 'ai permission denied by rule', {
        sessionId, action: input.action, resource: commandBrief(input.resource),
      });
      return { effect: 'rule-deny' };
    }
    // 同一批里前面的调用已被拒绝或整轮已停止：后面的调用不再弹卡片，直接按未执行收场
    const batch = (callScope.getStore() || {}).batch;
    if (batch && batch.halted) return { effect: 'canceled' };
    return requestApproval({
      name: input.name,
      command: input.command,
      readOnly: input.readOnly === true,
      reason: input.reason || '',
      hosts: input.hosts,
      save: input.save || [],
      batch,
      recheck: input.action === 'read' ? evaluate : undefined,
    });
  }

  /** 结论既兼容字符串（历史调用）也接受 { effect }：老分支不必逐处改写。 */
  const effectOf = (decision) => (decision && decision.effect) || decision;
  /** 用户拒绝与规则拒绝对模型的要求一致：不要重试；分开只为文案能说清来源。 */
  const refusedByUser = (decision) => effectOf(decision) === 'deny';
  const isRefusal = (decision) => ['deny', 'rule-deny', 'subagent-deny'].includes(effectOf(decision));

  async function runCommand(command, opts = {}) {
    // 没有宿主会话（工作台）或目标多于一台：统一走扇出路径，逐台探测、逐台执行；
    // opts.host（invoke 已按参数解析出的主机对象）把范围收窄到其中一台
    if (hosts.length > 1 || !target) return runCommandMulti(command, opts.host ? [opts.host] : hosts, opts);
    await resolveShell();
    const readOnly = isReadOnly(command, family);
    const pattern = shellPattern(command);
    const decision = await gate({
      action: 'shell',
      resource: command,
      readOnly,
      name: 'run_command',
      command,
      reason: opts.rationale || '',
      save: pattern ? [{ action: 'shell', resource: pattern, effect: 'allow' }] : [],
    });
    if (effectOf(decision) !== 'allow') {
      return isRefusal(decision)
        ? {
          channel: 'exec',
          denied: 'deny',
          text: (refusedByUser(decision) ? '用户拒绝执行这条命令。' : '这条命令被审批规则拒绝。')
            + '不要重试同一条命令，改用只读方式获取信息或直接说明无法完成。',
        }
        : { channel: 'exec', denied: decision, text: '这一轮已经结束，这条命令没有执行。' };
    }
    // 用户在审批卡里改过命令：以改后的版本为准，日志与记录都按真正执行的那一条
    const runLine = (decision && decision.command) || command;
    // exec 通道不继承交互 shell 的目录，所以默认落到渲染端报上来的终端 cwd。
    // 模型自带的 cwd 与终端上报的 cwd 用同一把尺子：正则排除了单引号与反斜杠，
    // 不匹配就干脆不注入，宁可让命令在 exec 通道的默认目录里跑，也不能跳出 `cd '…'` 的引号。
    // Windows 的 DefaultShell 可能是 cmd 也可能是 PowerShell，两种 `cd` 写法互不兼容，
    // 只能让模型用绝对路径或自己 cd。
    const wanted = (typeof opts.cwd === 'string' ? opts.cwd.trim() : '') || String(cwd || '').trim();
    const dir = /^[\w./~ -]+$/.test(wanted) ? wanted : '';
    const line = dir && shell === 'posix' ? "cd '" + dir + "' && " + runLine : runLine;
    const started = Date.now();
    const timeoutMs = settings.commandTimeoutSec * 1000;
    // 回合已被停止：命令不能发出去（spawn 会立刻建通道，先挡在这里）
    if (signal && signal.aborted) {
      return { channel: 'exec', canceled: true, text: '用户已停止这一轮，命令没有执行。' };
    }
    // 超时不再一刀切地销毁通道：部署、升级、编译这类命令往往还在正常推进，
    // 转成后台任务交给 wait / cancel，比「超时即失败、过程全丢」有用得多
    opts.onStart?.('queued');
    const raced = await runJobCommand(jobScope, target, line, timeoutMs, signal, opts.onStart, {
      host: target.host, assetName: hosts[0]?.assetName || '', remember: ctx.saveJob,
    });
    if (raced.timeout) {
      const { job, handle } = raced;
      const out = handle.output();
      const stdout = outputSince(out, 'stdout');
      const stderr = outputSince(out, 'stderr');
      const partial = stdout + (stderr ? '\n[stderr]\n' + stderr : '');
      log && log.info('ai', 'ai exec command backgrounded', {
        sessionId, host: target.host, job: job.id, ms: Date.now() - started, command: commandBrief(runLine),
      });
      return {
        channel: 'exec',
        background: job.id,
        text: '命令超过 ' + secText(timeoutMs) + ' 仍在运行，已转入后台（job ' + job.id + '）。\n'
          + (partial.trim() ? '已收到的输出：\n' + clip(partial) + '\n' : '')
          + '用 wait(job_id="' + job.id + '") 取新输出与退出码；cancel(job_id="' + job.id + '") 可请求停止，之后用 wait 核对退出状态。',
      };
    }
    if (raced.error) {
      const error = raced.error;
      const partial = outputSince(error, 'stdout') + (error.stderr ? '\n[stderr]\n' + outputSince(error, 'stderr') : '');
      // 用户点了停止：命令通道被销毁，把这一条当成「没跑成」如实回报，而不是失败报错
      if (error.code === 'SSH_EXEC_CANCELED') {
        log && log.info('ai', 'ai exec command canceled', { sessionId, host: target.host, ms: Date.now() - started, command: commandBrief(runLine) });
        return { channel: 'exec', canceled: true, text: '用户已停止这一轮，命令通道被销毁。' + (partial.trim() ? '已取得的输出：\n' + clip(partial) : '') };
      }
      log && log.warn('ai', 'ai exec command failed', { sessionId, host: target.host, message: error.message, code: error.code });
      return { channel: 'exec', failed: true, text: '命令执行失败：' + error.message + (partial.trim() ? '\n已取得的输出：\n' + clip(partial) : '') };
    }
    const out = raced.out;
    // 非零退出必须让模型看见：过去只回正文，`'(no output)'` 把失败伪装成成功
    const code = Number.isInteger(out.code) ? out.code : null;
    log && log.info('ai', 'ai exec command finished', { sessionId, host: target.host, ms: Date.now() - started, exitCode: code, command: commandBrief(runLine) });
    const body = clip(outputSince(out, 'stdout')) + (out.stderr ? '\n[stderr]\n' + clip(outputSince(out, 'stderr'), 2000) : '');
    return { channel: 'exec', exitCode: code, failed: code == null, text: code === 0 ? body : body + (body ? '\n' : '') + '[exit ' + (code ?? '?') + ']' };
  }

  /**
   * 多机扇出：每台先探测平台族（结果缓存在各自 target 上），同一命令并行执行。
   * 只读判定取各台的交集——任何一台的判定表认为是写操作，整条就按写处理；
   * 审批一次覆盖全部主机，主机清单随审批卡展示给用户。
   */
  async function runCommandMulti(command, hostsList, opts = {}) {
    const probed = [];
    for (const h of hostsList) {
      // 复用 familyOf 的按主机缓存：同一条命令里文件工具已探测过的主机不再发探针
      const fam = await familyOf(h);
      probed.push({ ...h, family: fam, shell: fam === 'windows' ? 'windows' : 'posix' });
    }
    const readOnly = probed.every((h) => isReadOnly(command, h.family));
    const requiresScope = hostsList.length > 1 && opts.allHosts !== true;
    if (requiresScope && !readOnly) {
      return { channel: 'exec', failed: true, text: '多主机写命令必须指定 host。用户明确指定全部目标时可用 all_hosts=true。' };
    }
    const pattern = shellPattern(command);
    const decision = await gate({
      action: 'shell',
      resource: command,
      readOnly,
      name: 'run_command',
      command,
      reason: opts.rationale || '',
      hosts: hostsList.map((h) => ({ sessionId: h.sessionId, host: h.host, assetName: h.assetName })),
      save: pattern ? [{ action: 'shell', resource: pattern, effect: 'allow' }] : [],
    });
    if (effectOf(decision) !== 'allow') {
      return isRefusal(decision)
        ? {
          channel: 'exec',
          denied: 'deny',
          text: (refusedByUser(decision) ? '用户拒绝在这批主机上执行这条命令。' : '这条命令被审批规则拒绝。')
            + '不要重试同一条命令，改用只读方式获取信息或直接说明无法完成。',
        }
        : { channel: 'exec', denied: decision, text: '这一轮已经结束，这条命令没有执行。' };
    }
    // 用户在审批卡里改过命令：整批主机都按改后的这一条执行
    const runLine = (decision && decision.command) || command;
    if (requiresScope && !probed.every((h) => isReadOnly(runLine, h.family))) {
      return { channel: 'exec', failed: true, text: '审批后的命令含写操作，请显式指定执行目标。' };
    }
    opts.onStart?.('queued');
    // 与单机同一条尺子：正则排除单引号与反斜杠，不匹配就不注入 cwd；
    // POSIX 主机注入，Windows 主机的 cmd/PowerShell 的 cd 互不兼容，让模型用绝对路径。
    const wanted = (typeof opts.cwd === 'string' ? opts.cwd.trim() : '') || String(cwd || '').trim();
    const dir = /^[\w./~ -]+$/.test(wanted) ? wanted : '';
    const perHost = Math.max(600, Math.floor(TOOL_OUTPUT_LIMIT / hostsList.length));
    const started = Date.now();
    const results = await Promise.all(probed.map(async (h) => {
      // 终端 cwd 是主会话的：只在主主机注入 cd，其他主机目录未必存在，注入反而整条失败；
      // 非主主机让模型用绝对路径，与系统提示「当前目录只作用于主主机」一致。
      const line = dir && h.shell === 'posix' && h.sessionId === sessionId ? "cd '" + dir + "' && " + runLine : runLine;
      if (signal && signal.aborted) {
        return { host: h.host, exitCode: null, canceled: true, failed: false, text: '这一轮已停止，命令没有执行。' };
      }
      const raced = await runJobCommand(jobScope, h.target, line, settings.commandTimeoutSec * 1000, signal, opts.onStart, {
        host: h.host, assetName: h.assetName || '', remember: ctx.saveJob,
      });
      if (raced.timeout) {
        const { job, handle } = raced;
        const out = handle.output();
        const stdout = outputSince(out, 'stdout');
        const stderr = outputSince(out, 'stderr');
        const body = clip(stdout, perHost) + (stderr ? '\n[stderr]\n' + clip(stderr, Math.min(1000, perHost)) : '');
        return {
          host: h.host, exitCode: null, canceled: false, failed: false, job: job.id,
          text: body + (body ? '\n' : '') + '[超过 ' + secText(settings.commandTimeoutSec * 1000) + ' 仍在运行，已转入后台 job ' + job.id + '，用 wait 继续]',
        };
      }
      if (raced.error) {
        const error = raced.error;
        const partial = outputSince(error, 'stdout') + (error.stderr ? '\n[stderr]\n' + outputSince(error, 'stderr') : '');
        if (error.code === 'SSH_EXEC_CANCELED') {
          return { host: h.host, exitCode: null, canceled: true, failed: false, text: '这一轮已停止' + (partial.trim() ? '，已取得的输出：\n' + clip(partial, perHost) : '') };
        }
        log && log.warn('ai', 'ai exec command failed', { sessionId: h.sessionId, host: h.host, message: error.message, code: error.code });
        return { host: h.host, exitCode: null, canceled: false, failed: true, text: '执行失败：' + error.message + (partial.trim() ? '\n已取得的输出：\n' + clip(partial, perHost) : '') };
      }
      const out = raced.out;
      const code = Number.isInteger(out.code) ? out.code : null;
      const body = clip(outputSince(out, 'stdout'), perHost) + (out.stderr ? '\n[stderr]\n' + clip(outputSince(out, 'stderr'), Math.min(1000, perHost)) : '');
      return { host: h.host, exitCode: code, canceled: false, failed: code == null, text: body };
    }));
    const failedCount = results.filter((r) => r.failed || (Number.isInteger(r.exitCode) && r.exitCode !== 0)).length;
    log && log.info('ai', 'ai exec command finished', {
      sessionId, hosts: hostsList.map((h) => h.host), ms: Date.now() - started,
      failed: failedCount, command: commandBrief(runLine),
    });
    const sections = results.map((r, i) => {
      const head = r.canceled ? '[已停止] '
        : r.failed ? '[失败] '
          : r.job ? '[后台 ' + r.job + '] '
            : '[exit ' + (r.exitCode == null ? '?' : r.exitCode) + '] ';
      // 用用户命名的资产名作前缀，模型才不会照抄裸主机名/IP 去汇报
      return '[' + (probed[i].assetName || r.host) + '] ' + head + '\n' + (r.text || '(no output)');
    });
    const outcome = {
      channel: 'exec',
      // 每台带 assetName（命令卡标签用）、sessionId（拆条去重键）与各自的输出文本（逐台独立展示用）；
      // text 仍是按主机分节的聚合文本，给模型看
      hosts: results.map((r, i) => ({
        sessionId: probed[i].sessionId,
        host: r.host,
        assetName: probed[i].assetName || '',
        exitCode: r.exitCode,
        state: r.canceled ? 'stopped' : r.job ? 'background' : r.failed || r.exitCode !== 0 ? 'failed' : 'done',
        text: r.text || '',
      })),
      text: sections.join('\n\n'),
      background: results.some((r) => r.job) && !failedCount,
    };
    // 用户点了停止：所有在跑的通道都会被掐断，按单机的口径收场，别把停止当成部分失败继续跑
    if (results.some((r) => r.canceled)) outcome.canceled = true;
    else if (failedCount) {
      outcome.failed = true;
      const bad = results.find((r) => Number.isInteger(r.exitCode) && r.exitCode !== 0);
      outcome.exitCode = bad ? bad.exitCode : null;
    } else if (results.every((r) => r.exitCode === 0)) outcome.exitCode = 0;
    return outcome;
  }

  function runExec(line, host) {
    const tgt = host && host.target ? host.target : target;
    return exec(tgt.client, line, tgt.charset, settings.commandTimeoutSec * 1000, 'AI_EXEC_TIMEOUT', signal);
  }

  /** 按调用参数解析目标主机：缺省主主机，找不到就给 null（由调用方回报可用清单）。
   *  资产名也算合法取值——用户说的是「DK本地开发机」这类资产名，不是 SSH 主机名。 */
  function pickHost(hostArg) {
    if (hostArg == null || hostArg === '') return hosts[0];
    const want = String(hostArg).trim();
    const matches = hosts.filter((h) => h.host === want || h.sessionId === want
      || h.target?.assetId === want || h.assetName === want);
    return matches.length === 1 ? matches[0] : null;
  }
  /** 可用目标的说明文本：带上资产名，模型才能把用户口中的资产对应到主机。 */
  function hostListText() {
    return hosts.map((h) => (h.assetName ? h.assetName + '(' + h.host + ')' : h.host)).join('、');
  }
  function hostRows(host) {
    return [{ sessionId: host.sessionId, host: host.host, assetName: host.assetName || '' }];
  }
  /** 多机模式给文件工具结果补上 per-host 状态，命令卡与落盘记录复用 run_command 的逐台展示。 */
  function tagHosts(outcome, host) {
    if (!outcome) return outcome;
    const failed = !!(outcome.failed || (Number.isInteger(outcome.exitCode) && outcome.exitCode !== 0));
    // 用户拒绝/已停止都没执行：标 stopped（黄），别伪装成成功
    const state = outcome.unknown ? 'unknown' : outcome.canceled || outcome.denied ? 'stopped' : failed ? 'failed' : 'done';
    return {
      ...outcome,
      hosts: [{ sessionId: host.sessionId, host: host.host, assetName: host.assetName || '', state }],
    };
  }

  /** 文件工具的公共前置：校验路径、探测所在主机平台，非纯 POSIX shell 直接给出如实的不可用说明。 */
  async function fileGuard(file, host) {
    if (typeof file !== 'string' || !file.trim()) throw aiToolError('AI_ARGS', 'path required');
    if (/^(?:[A-Za-z]:[\\/]|\\\\)/.test(file)) {
      return { channel: 'file', failed: true, text: '检测到 Windows 路径。读取本机文件请用 read_local_file，查看本机目录请用不带 host 的 list_dir。' };
    }
    if (!FILE_PATH_RE.test(file)) {
      return { channel: 'file', failed: true, text: '路径包含引号或特殊字符，文件工具不支持，请改用 run_command。' };
    }
    // exec 通道不继承终端当前目录，相对路径会落在 SSH 用户主目录下，读到的根本不是同一个文件
    if (file[0] !== '/') {
      return { channel: 'file', failed: true, text: '文件工具只接受绝对路径（以 / 开头），先确认目标文件的完整路径。' };
    }
    // /dev 下的设备与 FIFO 要么无限产出（zero、urandom）要么永久挂着（kmsg、tty），只能按普通文件排除
    const normalized = path.posix.normalize(file);
    if (normalized === '/dev' || normalized.startsWith('/dev/')) {
      return { channel: 'file', failed: true, text: '文件工具不支持 /dev 下的设备与特殊文件，请改用 run_command。' };
    }
    const fam = await familyOf(host);
    if (fam !== 'posix') {
      return { channel: 'file', failed: true, text: '文件工具只支持 POSIX 主机（' + host.host + ' 不是），请改用 run_command。' };
    }
    return null;
  }

  /** 每台主机的平台族探测结果缓存：文件工具与命令扇出共用同一份，不重复发探针。 */
  const familyCache = new Map();
  async function familyOf(host) {
    const key = host.sessionId || host.host;
    if (!familyCache.has(key)) {
      const pending = platformOf(host.target, PLATFORM_PROBE_TIMEOUT_MS).then(shellFamily, (error) => {
        log?.warn('ai', 'ai platform probe failed', { sessionId: host.sessionId, host: host.host, code: error.code });
        return 'unknown';
      }).then((result) => {
        if (result === 'unknown') familyCache.delete(key);
        return result;
      });
      familyCache.set(key, pending);
    }
    return familyCache.get(key);
  }

  async function readFile(rawPath, opts = {}) {
    const path = typeof rawPath === 'string' ? rawPath.trim() : rawPath;
    const host = opts.host || hosts[0];
    const blocked = await fileGuard(path, host);
    if (blocked) return blocked;
    const from = Math.max(1, Math.floor(Number(opts.startLine) || 1));
    const count = Math.min(FILE_LINE_CAP, Math.max(1, Math.floor(Number(opts.lines) || 200)));
    // 读取也要过规则：.env、私钥这类默认规则会要求确认，其余情况由审批级别决定；守卫先行，不支持的主机不该先弹确认
    const decision = await gate({
      action: 'read',
      resource: path,
      readOnly: true,
      name: 'read_file',
      command: path,
      hosts: hostRows(host),
      assetId: host.target?.assetId,
      save: pathRule('read', path, host.target?.assetId),
    });
    if (effectOf(decision) !== 'allow') {
      return isRefusal(decision)
        ? {
          channel: 'file',
          denied: 'deny',
          text: (refusedByUser(decision) ? '用户拒绝读取这个文件。' : '读取这个文件被审批规则拒绝。')
            + '不要重试同一次读取，直接说明无法完成。',
        }
        : { channel: 'file', denied: decision, text: '这一轮已经结束，文件没有读取。' };
    }
    const started = Date.now();
    let out;
    try {
      // awk 一次遍历同时交出窗口与总行数：sed+wc 在文件不存在时会把两条命令的失败搅在一起。
      // 行首按 cat -n 的样式补行号，模型引用与拼接 old_string 时能对齐到具体行
      out = await runExec(digestFn + 'dst=' + sq(path) + '; test -f "$dst" && before=$(digest "$dst") && '
        + "awk '/-----BEGIN .*PRIVATE KEY-----/{key=1} {line=key ? \"[redacted]\" : $0} /-----END .*PRIVATE KEY-----/{key=0} "
        + "NR>=" + from + " && NR<" + (from + count) + "{printf \"%6d\\t%s\\n\", NR, line} END{printf \"@@LINES:%d\\n\", NR}' \"$dst\""
        + ' && after=$(digest "$dst") && test "$before" = "$after" && printf "@@DIGEST:%s\\n" "$after"', host);
    } catch (error) {
      if (error.code === 'SSH_EXEC_CANCELED') return { channel: 'file', canceled: true, text: '用户已停止这一轮，读取没有完成。' };
      log && log.warn('ai', 'ai read_file failed', { sessionId: host.sessionId, host: host.host, path, message: error.message, code: error.code });
      return { channel: 'file', failed: true, text: '读取失败：' + error.message };
    }
    const code = Number.isInteger(out.code) ? out.code : null;
    const version = /@@LINES:(\d+)\r?\n@@DIGEST:([0-9a-f]{64})\s*$/.exec(out.stdout);
    if (code !== 0 || !version) {
      log?.warn('ai', 'ai read_file unexpected output', { sessionId: host.sessionId, host: host.host, path, exitCode: code });
      return { channel: 'file', failed: true, text: '读取失败：文件不可读、读取期间发生变化，或主机缺少 awk / sha256sum。'
        + (out.stderr ? '\n[stderr]\n' + clip(out.stderr, 1000) : '') };
    }
    const body = clip(out.stdout.slice(0, version.index).replace(/\n$/, ''));
    const total = Number(version[1]);
    log?.info('ai', 'ai read_file finished', { sessionId: host.sessionId, host: host.host, path, ms: Date.now() - started, exitCode: code, total });
    const readTo = from + count - 1;
    const more = total > readTo ? '；还有内容没读完，用 start_line=' + (readTo + 1) + ' 继续' : '';
    return {
      channel: 'file',
      exitCode: code,
      text: '[host=' + (host.target?.assetId || host.assetName || host.host) + ' · file_version=' + fileVersion(host, path, version[2]) + ']\n'
        + body + (body ? '\n' : '') + '[共 ' + total + ' 行，本次读了第 ' + from + ' 到 ' + Math.min(readTo, total) + ' 行' + more + ']',
    };
  }

  /**
   * 远端文本检索：按正则找「哪个文件的哪一行写了什么」，输出 grep -rn 的 file:line:text。
   * 模型要定位配置项、函数名、报错文本时不必自己拼管道，也就不会把整个大文件一次性拖回上下文。
   */
  async function grepFile(opts = {}) {
    const host = opts.host || hosts[0];
    const pattern = typeof opts.pattern === 'string' ? opts.pattern.trim() : '';
    if (!pattern) throw aiToolError('AI_ARGS', 'pattern required');
    const raw = typeof opts.path === 'string' ? opts.path.trim() : '';
    const blocked = await fileGuard(raw, host);
    if (blocked) return blocked;
    const limit = Math.min(GREP_MATCH_CAP, Math.max(1, Math.floor(Number(opts.maxResults) || 100)));
    const include = typeof opts.include === 'string' ? opts.include.trim() : '';
    const decision = await gate({
      action: 'read',
      resource: raw,
      readOnly: true,
      name: 'grep',
      command: pattern + ' → ' + raw,
      hosts: hostRows(host),
      assetId: host.target?.assetId,
      save: pathRule('read', raw, host.target?.assetId),
    });
    if (effectOf(decision) !== 'allow') {
      return isRefusal(decision)
        ? {
          channel: 'file',
          denied: 'deny',
          text: (refusedByUser(decision) ? '用户拒绝在这台主机上检索。' : '检索被审批规则拒绝。')
            + '不要重试同一次检索，直接说明无法完成。',
        }
        : { channel: 'file', denied: decision, text: '这一轮已经结束，没有执行检索。' };
    }
    const started = Date.now();
    // 正则与路径都可能带单引号，统一按 shell 单引号规则转义，不能套用只校验过字符集的 sq()
    const q = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
    const bits = ['grep', '-rnI', '--binary-files=without-match', '-E'];
    if (opts.caseSensitive !== true) bits.push('-i');
    if (include) bits.push('--include=' + q(include));
    bits.push('-e', q(pattern), q(raw));
    // 过滤显示条数时仍读到管道结束，保留 grep 的退出状态。
    const line = '{ ' + bits.join(' ') + '; result=$?; printf "\\n@@NOVO_GREP:%s\\n" "$result"; }'
      + " | awk '/^@@NOVO_GREP:[0-9]+$/ {print; next} NF && count++ < " + (limit + 1) + " {print}'";
    let out;
    try {
      out = await runExec(line, host);
    } catch (error) {
      if (error.code === 'SSH_EXEC_CANCELED') return { channel: 'file', canceled: true, text: '用户已停止这一轮，检索没有完成。' };
      log && log.warn('ai', 'ai grep failed', { sessionId: host.sessionId, host: host.host, path: raw, message: error.message, code: error.code });
      return { channel: 'file', failed: true, text: '检索失败：' + error.message };
    }
    const status = /(?:^|\n)@@NOVO_GREP:(\d+)\s*$/.exec(out.stdout);
    const stdout = redactToolOutput(status ? out.stdout.slice(0, status.index) : out.stdout);
    const rows = stdout.replace(/\n$/, '').split('\n').filter((t) => t !== '');
    const more = rows.length > limit;
    const shown = (more ? rows.slice(0, limit) : rows)
      .map((t) => (t.length > GREP_LINE_CLIP ? t.slice(0, GREP_LINE_CLIP) + '…' : t));
    log && log.info('ai', 'ai grep finished', {
      sessionId: host.sessionId, host: host.host, path: raw, ms: Date.now() - started, matches: shown.length,
    });
    const stderr = String(out.stderr || '').trim();
    if (out.code !== 0 || !status || !['0', '1'].includes(status[1]) || stderr) {
      log?.warn('ai', 'ai grep returned incomplete results', { sessionId: host.sessionId, host: host.host, path: raw, exitCode: status ? Number(status[1]) : out.code });
      return { channel: 'file', failed: true, text: (shown.length ? '检索只取得部分结果：\n' + shown.join('\n') : '检索失败。')
        + (stderr ? '\n[stderr]\n' + clip(stderr, 1000) : '') };
    }
    if (!shown.length) {
      return {
        channel: 'file',
        text: '没有匹配（已在 ' + raw + ' 下按 ' + (include || '全部文件') + ' 检索）。'
          + (stderr ? '\n[stderr]\n' + clip(stderr, 1000) : ''),
      };
    }
    return {
      channel: 'file',
      text: shown.join('\n')
        + (more ? '\n[只显示了前 ' + limit + ' 条匹配，缩小 path 或用更精确的 pattern 再查]' : '')
        + (stderr ? '\n[stderr]\n' + clip(stderr, 1000) : ''),
    };
  }

  /** 后台任务只在本会话内可见：id 由我们来发，模型照抄即可。 */
  function findJob(rawId) {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!id) return null;
    return jobsOf(jobScope).get(id) || null;
  }

  async function waitJob(args = {}) {
    const job = findJob(args.job_id);
    if (!job) {
      const saved = savedJobRows().find((row) => row.label === args.job_id);
      if (saved) return ops.result([saved]);
      return {
        channel: 'job',
        failed: true,
        text: '没有找到后台任务「' + String(args.job_id || '') + '」：可能 id 记错了，或它所在的会话已经结束。不要臆测它的输出，按已知信息作答或说明任务已不可追踪。',
      };
    }
    const sec = Math.min(JOB_WAIT_MAX_SEC, Math.max(5, Math.floor(Number(args.timeout_sec) || JOB_WAIT_DEFAULT_SEC)));
    // 小步轮询而不是干等一次性 Promise：用户点「停止」时最多 250ms 就能退出，不会把回合卡到超时
    const deadline = Date.now() + sec * 1000;
    while (!job.finished && Date.now() < deadline) {
      if (signal && signal.aborted) {
        return { channel: 'job', canceled: true, text: '用户已停止这一轮，停止等待后台任务 ' + job.id + '。' };
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const output = job.handle.output();
    const delta = outputSince(output, 'stdout', job.offset);
    const errorDelta = outputSince(output, 'stderr', job.stderrOffset);
    job.offset = outputCursor(output, 'stdout');
    job.stderrOffset = outputCursor(output, 'stderr');
    const total = Math.round(((job.doneAt || Date.now()) - job.startedAt) / 1000);
    const body = delta.trim() ? '新输出：\n' + clip(delta) : '（这段时间没有新的输出）';
    const err = errorDelta ? '\n[stderr]\n' + clip(errorDelta, 1000) : '';
    if (job.finished) {
      const status = jobStatus(job);
      return { ...status, text: status.text + '\n' + body + err };
    }
    return {
      channel: 'job', background: job.id,
      text: '后台任务 ' + job.id + (job.stopRequested ? ' 已请求停止，等待远端退出确认' : ' 仍在运行')
        + '（已 ' + total + 's）。\n' + body + err,
    };
  }

  function jobStatus(job) {
    const known = job.exitCode !== null || !!job.exitSignal;
    const result = job.exitSignal ? 'signal ' + job.exitSignal : 'exit ' + (job.exitCode ?? '?');
    return {
      channel: 'job', exitCode: job.exitCode, unknown: job.stopRequested === true && !known,
      canceled: job.stopRequested === true && !!job.exitSignal, failed: !known || !!job.exitSignal,
      text: known ? '后台任务 ' + job.id + ' 已结束（' + result + '，共 '
        + Math.round((job.doneAt - job.startedAt) / 1000) + 's）。'
        : '后台任务 ' + job.id + ' 的通道已结束，但远端退出未确认。请先核对远端状态。',
    };
  }

  function cancelJob(args = {}) {
    const job = findJob(args.job_id);
    if (!job) {
      const saved = savedJobRows().find((row) => row.label === args.job_id);
      return saved ? ops.result([saved]) : { channel: 'job', failed: true, text: '没有找到指定的后台任务。' };
    }
    if (job.finished) return jobStatus(job);
    if (!job.stopRequested) {
      job.stopRequested = true;
      job.remember();
      job.handle.requestStop();
      log?.info('ai', 'ai background stop requested', { sessionId, job: job.id, host: job.host });
    }
    return { channel: 'job', background: job.id, text: '已请求停止后台任务 ' + job.id + '。请用 wait 查询远端退出状态。' };
  }

  /** exec 通道按目标主机的 charset 解码读回的字节，写入必须用同一套编码，否则 GBK 主机上的中文读回来再写回去就成乱码。 */
  function charsetOf(host) {
    const tgt = host && host.target ? host.target : target;
    return tgt.charset || 'UTF-8';
  }
  function encodeText(text, host) {
    try {
      return iconv.encode(text, charsetOf(host));
    } catch (_) {
      return Buffer.from(text, 'utf8');
    }
  }
  function decodeBytes(buf, host) {
    try {
      return iconv.decode(buf, charsetOf(host));
    } catch (_) {
      return buf.toString('utf8');
    }
  }
  /** 路径已过 FILE_PATH_RE（不含单引号与反斜杠），包进单引号就是安全的。 */
  function sq(path) {
    return "'" + path + "'";
  }

  function fileVersion(host, file, digest) {
    return sha256(JSON.stringify([host.target?.assetId || host.sessionId, path.posix.normalize(file), digest]));
  }

  const digestFn = 'digest() { result=$(sha256sum < "$1") || return; printf "%s" "$result" | cut -d " " -f 1; }; ';
  const regularFile = 'test ! -L "$dst" && test -f "$dst" && test -n "$(find "$dst" -prune -type f -links 1 -print)"';

  async function fileSnapshot(file, host) {
    const line = digestFn + 'dst=' + sq(file)
      + '; if test -L "$dst" || test -e "$dst"; then ' + regularFile
      + ' || exit 41; hash=$(digest "$dst") && size=$(wc -c < "$dst") && printf "\\n@@VERSION:%s:%s\\n" "$hash" "$size";'
      + ' else parent=' + sq(path.posix.dirname(file))
      + '; while test ! -e "$parent" && test ! -L "$parent"; do parent=$(dirname "$parent") || exit 41; done;'
      + ' test -d "$parent" && test -x "$parent" && printf "\\n@@MISSING\\n"; fi';
    const out = await runExec(line, host);
    if (out.code === 0 && /(?:^|\n)@@MISSING\s*$/.test(out.stdout)) return { digest: null, size: 0 };
    const match = /(?:^|\n)@@VERSION:([0-9a-f]{64}):\s*(\d+)\s*$/.exec(out.stdout);
    if (out.code === 0 && match) return { digest: match[1], size: Number(match[2]) };
    throw aiToolError('AI_FILE_STAT', out.code === 41
      ? '文件工具仅支持普通文件，无法替换符号链接、硬链接或设备。'
      : '无法确认文件状态。请检查目录权限及主机是否支持 sha256sum。');
  }

  async function commitFile(file, host, snapshot, buf, mode, mkdirParent) {
    const parent = path.posix.dirname(file);
    const existing = snapshot.digest !== null;
    const check = existing
      ? regularFile + ' && current=$(digest "$dst") && test "$current" = ' + sq(snapshot.digest)
      : 'test ! -e "$dst" && test ! -L "$dst"';
    const preserve = existing
      ? 'case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) cp -p "$dst" "$tmp";; *) cp --preserve=mode,ownership,xattr "$dst" "$tmp";; esac || exit 46; '
      : '';
    const separator = existing && mode === 'append'
      ? 'last=$(tail -c 1 "$tmp" | od -An -tu1 | tr -d " "); if test -n "$last" && test "$last" != 10; then printf "\\n" >> "$tmp" || exit 42; fi; '
      : '';
    const publish = existing ? 'mv -fT "$tmp" "$dst"' : 'ln -T "$tmp" "$dst"';
    // 新建用无覆盖发布，已有文件在原子替换前复核当前版本。
    const line = digestFn + 'dst=' + sq(file) + '; '
      + (mkdirParent && !existing ? 'mkdir -p ' + sq(parent) + ' || exit 45; ' : '')
      + check + ' || exit 43; tmp=$(mktemp ' + sq(path.posix.join(parent, '.novo-tmp.XXXXXXXX')) + ') || exit 48; '
      + 'trap \'rm -f "$tmp"\' EXIT; trap \'exit 44\' HUP INT TERM; '
      + preserve + separator
      + 'printf %s \'' + buf.toString('base64') + '\' | base64 -d ' + (mode === 'append' ? '>>' : '>') + ' "$tmp" || exit 42; '
      + 'next=$(digest "$tmp") || exit 47; '
      + (mode !== 'append' ? 'test "$next" = ' + sq(sha256(buf)) + ' || exit 47; ' : '')
      + check + ' || exit 43; ' + publish + ' || exit 43; '
      + 'published=$(digest "$dst") || exit 44; test "$published" = "$next" || exit 44; printf "\\n@@COMMITTED:%s\\n" "$published"';
    const out = await runExec(line, host);
    const match = /(?:^|\n)@@COMMITTED:([0-9a-f]{64})\s*$/.exec(out.stdout);
    const stage = {
      42: '写入暂存文件',
      45: '创建父目录',
      46: '复制原文件属性',
      47: '校验暂存内容',
      48: '创建暂存文件',
    }[out.code];
    log?.info('ai', 'ai file commit finished', {
      callId: callScope.getStore()?.callId, sessionId: host.sessionId, host: host.host, path: file, mode,
      stage, exitCode: out.code, verified: out.code === 0 && !!match,
    });
    if (out.code === 0 && match) return match[1];
    if (out.code === 43) throw aiToolError('AI_FILE_CONFLICT', '目标已变化或无法替换，请先重新读取同一资产上的文件。');
    if (stage) throw aiToolError('AI_FILE_STAGE', stage + '失败，文件没有发布。'
      + (out.code === 48 && !existing && !mkdirParent ? '请检查父目录、权限和空间。如需创建父目录，可指定 mkdir_parent。' : '请检查目录权限、空间和主机工具。'));
    throw aiToolError('AI_FILE_UNVERIFIED', '文件写入结果未知。');
  }

  async function modifyFile(rawPath, opts, host, mode, changes, name, onStart) {
    const file = typeof rawPath === 'string' ? rawPath.trim() : rawPath;
    const blocked = await fileGuard(file, host);
    if (blocked) return blocked;
    const assetId = host.target?.assetId;
    let committing = false;
    try {
      const snapshot = await fileSnapshot(file, host);
      const existing = snapshot.digest !== null;
      if (opts.file_version && (!existing || opts.file_version !== fileVersion(host, file, snapshot.digest))) {
        throw aiToolError('AI_FILE_CONFLICT', '文件版本与当前目标不匹配，请在同一资产上重新读取。');
      }
      if (mode === 'write' && existing && !opts.file_version) {
        throw aiToolError('AI_FILE_VERSION', '覆盖已有文件需要 read_file 返回的 file_version。局部修改请用 edit_file。');
      }
      if (mode === 'replace' && !existing) throw aiToolError('AI_FILE_MISSING', '当前目标资产上没有这个文件。');
      if (mode === 'replace' && hosts.length > 1 && !opts.file_version) {
        throw aiToolError('AI_FILE_VERSION', '多主机局部替换需要在同一资产上读取并传入 file_version。');
      }
      const action = mode === 'replace' ? '局部替换' : mode === 'append' ? '末尾追加' : existing ? '整份覆盖' : '新建';
      const decision = await gate({
        action: 'edit', assetId, resource: file, readOnly: false, name,
        command: file, reason: [String(opts.rationale ?? '').slice(0, 200), action].filter(Boolean).join(' · '),
        hosts: hostRows(host), save: pathRule('edit', file, assetId),
      });
      if (effectOf(decision) !== 'allow') {
        return { ...deniedOutcome(decision, '修改文件'), channel: 'file' };
      }
      let buf;
      if (mode === 'replace') {
        if (snapshot.size > FILE_MAX_BYTES) throw aiToolError('AI_FILE_SIZE', '文件超过局部编辑的大小上限。');
        const out = await runExec('base64 ' + sq(file), host);
        const source = Buffer.from(out.stdout.replace(/\s+/g, ''), 'base64');
        if (out.code !== 0 || sha256(source) !== snapshot.digest) {
          throw aiToolError('AI_FILE_CONFLICT', '读取期间文件发生变化，或无法读取完整文件。');
        }
        const original = decodeBytes(source, host);
        if (source.includes(0) || !source.equals(encodeText(original, host))) {
          throw aiToolError('AI_FILE_ENCODING', '无法无损解码这个文本文件。');
        }
        let next = original;
        for (const { old_string: needle, new_string: replacement, replace_all: replaceAll } of changes) {
          const parts = next.split(needle);
          if (parts.length === 1) throw aiToolError('AI_FILE_MATCH', 'old_string 在当前文件中找不到，请重新读取原文。');
          if (parts.length > 2 && replaceAll !== true) {
            throw aiToolError('AI_FILE_MATCH', 'old_string 命中多处，请补充上下文或明确使用 replace_all。');
          }
          next = parts.join(replacement);
        }
        if (next === original) return { channel: 'file', exitCode: 0, text: '内容一致，无需写入。' };
        buf = encodeText(next, host);
      } else {
        buf = encodeText(opts.content, host);
      }
      if (buf.length > FILE_MAX_BYTES) throw aiToolError('AI_FILE_SIZE', '写入内容超过 ' + FILE_MAX_BYTES + ' 字节。');
      if (signal?.aborted || callScope.getStore()?.batch?.halted) {
        return { channel: 'file', canceled: true, text: '已停止，文件没有写入。' };
      }
      onStart?.();
      committing = true;
      const digest = await commitFile(file, host, snapshot, buf, mode, opts.mkdir_parent === true);
      return { channel: 'file', exitCode: 0, text: action + '已提交并校验：' + file + '（file_version=' + fileVersion(host, file, digest) + '）。' };
    } catch (error) {
      log?.warn('ai', 'ai file modification failed', { callId: callScope.getStore()?.callId, sessionId: host.sessionId, host: host.host, path: file, mode, code: error.code, committing });
      const canceled = error.code === 'SSH_EXEC_CANCELED';
      const unknown = committing && !['AI_FILE_STAGE', 'AI_FILE_CONFLICT'].includes(error.code);
      return {
        channel: 'file', failed: !canceled, canceled, unknown, code: error.code,
        text: unknown ? '写入结果未知。请先回读同一资产上的文件，再决定是否重试。'
          : canceled ? '已停止，文件没有写入。' : error.message,
      };
    }
  }

  async function webSearchTool(query, opts = {}) {
    const cfg = settings.search;
    if (!cfg || !cfg.enabled || !cfg.apiKey) {
      return { channel: 'search', failed: true, text: '联网搜索未启用或未配置 API Key，请到设置里开启后重试。' };
    }
    const decision = await gate({
      action: 'websearch',
      resource: query,
      readOnly: true,
      name: 'web_search',
      command: query,
      save: [{ action: 'websearch', resource: query, effect: 'allow' }],
    });
    if (effectOf(decision) !== 'allow') {
      return isRefusal(decision)
        ? {
          channel: 'search',
          denied: 'deny',
          text: (refusedByUser(decision) ? '用户拒绝了这次联网搜索。' : '这次联网搜索被审批规则拒绝。')
            + '不要用同一个关键词重试，直接说明无法获取联网信息。',
        }
        : { channel: 'search', denied: decision, text: '这一轮已经结束，搜索没有执行。' };
    }
    if (opts.onStart) opts.onStart();
    const started = Date.now();
    try {
      const text = await searchWeb(query, cfg, { signal });
      log && log.info('ai', 'ai web_search finished', { sessionId, provider: cfg.provider, query: query.slice(0, 200), ms: Date.now() - started });
      return { channel: 'search', text: clip(text) };
    } catch (error) {
      if (error.code === 'AI_SEARCH_CANCELED') {
        return { channel: 'search', canceled: true, text: '用户已停止这一轮，搜索没有完成。' };
      }
      log && log.warn('ai', 'ai web_search failed', { sessionId, provider: cfg.provider, query: query.slice(0, 200), code: error.code, message: error.message });
      const hint = error.code === 'AI_SEARCH_AUTH' ? '请检查搜索服务商的 API Key。' : '';
      return { channel: 'search', failed: true, text: '搜索失败：' + error.message + (hint ? ' ' + hint : '') };
    }
  }

  /** 卡片与确认文案里的主机称呼：用户认得资产名，不认得裸 IP。 */
  function hostLabel(host) {
    return (host && (host.assetName || host.host)) || '';
  }

  /** 下载默认落点：应用数据目录下的 ai-downloads，与 ai-uploads 并列，不污染桌面与其他目录。 */
  function downloadDir() {
    const base = typeof ctx.dataDir === 'function' ? ctx.dataDir() : '';
    if (!base) return '';
    const dir = path.join(base, 'ai-downloads');
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (_) { /* 建不出来就让后续写入报错，这里不吞 */ }
    return dir;
  }

  function localPathError(raw, label) {
    const p = typeof raw === 'string' ? raw.trim() : '';
    if (!p) return label + ' required';
    if (!path.isAbsolute(p)) return label + ' 必须是本机绝对路径（Windows 形如 C:\\dir\\file，Linux 形如 /home/you/file），收到的是：' + p;
    return '';
  }

  function remotePathError(raw) {
    const p = typeof raw === 'string' ? raw.trim() : '';
    if (!p) return '远端路径 required';
    if (p[0] !== '/') return '远端路径必须是绝对路径（以 / 开头），收到的是：' + p;
    return '';
  }

  /** 打开某台资产的 SFTP 子系统；失败时给一句能指导下一步的话，而不是裸错误码。 */
  async function sftpOf(host) {
    try {
      const lease = await openSftp(host, signal, log);
      callScope.getStore().leases.push(lease);
      return { sftp: lease.sftp };
    } catch (err) {
      if (signal?.aborted) return { error: '已停止等待 SFTP 通道。', canceled: true };
      log?.warn('ai', 'ai sftp open failed', { sessionId: host.sessionId, host: host.host, code: err.code, message: err.message });
      return { error: '拿不到 ' + hostLabel(host) + ' 的 SFTP 通道（' + err.message + '）。先确认这台资产的 SSH 连接是就绪状态。' };
    }
  }

  /**
   * 三个传输工具共用的审批口径：写远端或写本地都必须让用户看到源、目标、体量。
   * 传输不提供「始终允许」：一次批准的形状（源目录、目标目录、体量）很难用一条规则概括。
   */
  async function approveTransfer(name, command, reason, host, hostList) {
    return gate({
      action: 'transfer',
      resource: command,
      readOnly: false,
      name,
      command,
      reason,
      hosts: hostList || hostRows(host),
      save: [],
    });
  }

  function deniedOutcome(decision, what) {
    if (isRefusal(decision)) {
      return {
        channel: 'file',
        denied: 'deny',
        text: (refusedByUser(decision) ? '用户拒绝了这次' + what : '这次' + what + '被审批规则拒绝')
          + '。不要重试同一操作，先说明为什么需要它。',
      };
    }
    return { channel: 'file', denied: decision, text: '这一轮已经结束，' + what + '没有执行。' };
  }

  async function listDirTool(args, opts = {}) {
    if (opts.onStart) opts.onStart();
    const raw = typeof args.path === 'string' ? args.path.trim() : '';
    if (!raw) return { channel: 'file', failed: true, text: 'path required' };
    const wantHost = args.host != null && args.host !== '';
    const listOpts = { depth: args.depth, pattern: args.pattern, limit: args.limit };

    if (!wantHost) {
      const bad = localPathError(raw, 'path');
      if (bad) return { channel: 'file', failed: true, text: bad };
      try {
        const out = await listDir({ kind: 'local', path: raw }, listOpts);
        return { channel: 'file', exitCode: out.ok ? 0 : 1, text: out.text };
      } catch (error) {
        return { channel: 'file', failed: true, text: '列举本地目录失败：' + error.message };
      }
    }

    if (!hosts.length) return noHostOutcome('file');
    const host = pickHost(args.host);
    if (!host) return { channel: 'file', failed: true, text: 'host 不在本轮目标范围内（可用主机：' + hostListText() + '）。' };
    const bad = remotePathError(raw);
    if (bad) return { channel: 'file', failed: true, text: bad };
    const open = await sftpOf(host);
    if (open.error) return { channel: 'file', failed: !open.canceled, canceled: open.canceled, text: open.error };
    try {
      const out = await listDir({ kind: 'remote', sftp: open.sftp, path: raw }, listOpts);
      return tagHosts({ channel: 'file', exitCode: out.ok ? 0 : 1, text: out.text }, host);
    } catch (error) {
      return tagHosts({ channel: 'file', failed: true, text: '列举远端目录失败：' + error.message }, host);
    }
  }

  async function uploadTool(args, opts = {}) {
    if (hosts.length > 1 && !args.host) return { channel: 'file', failed: true, text: '多主机上传必须指定唯一的 host。' };
    if (!hosts.length) return noHostOutcome('file');
    const host = pickHost(args.host);
    if (!host) return { channel: 'file', failed: true, text: 'host 不在本轮目标范围内（可用主机：' + hostListText() + '）。' };
    const badLocal = localPathError(args.local_path, 'local_path');
    if (badLocal) return { channel: 'file', failed: true, text: badLocal };
    const badRemote = remotePathError(args.remote_path);
    if (badRemote) return { channel: 'file', failed: true, text: badRemote };

    const localPath = String(args.local_path).trim();
    const remotePath = String(args.remote_path).trim();
    const recursive = args.recursive === true;
    const from = { kind: 'local', path: localPath };
    let info;
    try {
      info = await inspectSource(from, localPath, recursive);
    } catch (error) {
      return { channel: 'file', failed: true, text: error.message };
    }
    if (info.needRecursive) {
      return { channel: 'file', failed: true, text: localPath + ' 是目录。先用 list_dir 看清里面有什么，再传 recursive=true 整目录上传。' };
    }
    if (info.truncated) {
      return { channel: 'file', failed: true, text: '目录里文件数超过单次上限，请用 list_dir 缩小范围后分批上传。' };
    }
    const expectedSha256 = String(args.expected_sha256 ?? '').trim().toLowerCase();
    if (expectedSha256 && (info.isDir || !/^[a-f0-9]{64}$/.test(expectedSha256))) {
      return { channel: 'file', failed: true, text: 'expected_sha256 必须是单个文件的 64 位十六进制 SHA256。' };
    }
    if (!info.files) {
      return { channel: 'file', failed: true, text: localPath + ' 里没有可上传的文件（空目录或全部被过滤）。' };
    }

    const reason = [(typeof args.rationale === 'string' ? args.rationale.slice(0, 200) : ''),
      info.files + ' 个文件 · ' + fmtSize(info.bytes)].filter(Boolean).join(' · ');
    const decision = await approveTransfer('upload_file',
      localPath + ' → ' + hostLabel(host) + ':' + remotePath, reason, host);
    if (effectOf(decision) !== 'allow') return deniedOutcome(decision, '上传');

    if (opts.onStart) opts.onStart();
    const open = await sftpOf(host);
    if (open.error) return { channel: 'file', failed: !open.canceled, canceled: open.canceled, text: open.error };
    const to = { kind: 'remote', sftp: open.sftp, path: remotePath, withWriteLock: remoteWriteLock(host, signal) };
    const started = Date.now();
    try {
      const dst = await resolveTargetPath(from, to, localPath);
      const res = await transfer(from, { ...to, path: dst }, {
        recursive, signal, expectedSha256, onProgress: opts.onProgress,
      });
      log && log.info('ai', 'ai upload finished', {
        sessionId: host.sessionId, host: host.host, from: localPath, to: dst,
        files: res.files, bytes: res.bytes, ms: Date.now() - started,
      });
      return tagHosts({
        channel: 'file', exitCode: 0,
        text: '已上传 ' + localPath + ' → ' + hostLabel(host) + ':' + dst
          + '（' + res.files + ' 个文件，' + fmtSize(res.bytes) + (expectedSha256 ? '，SHA256 已校验' : '')
          + '，耗时 ' + ((Date.now() - started) / 1000).toFixed(1) + ' 秒）。',
      }, host);
    } catch (error) {
      if (error.code === 'AI_XFER_CANCELED') {
        return { channel: 'file', canceled: true, text: '上传已停止。目录传输中，已校验发布的文件可能已保留在目标端。' };
      }
      log && log.error('ai', 'ai upload failed', {
        sessionId: host.sessionId, host: host.host, from: localPath, to: remotePath,
        code: error.code, message: error.message,
      });
      const unknown = error.code === 'AI_XFER_UNVERIFIED';
      return tagHosts({ channel: 'file', failed: !unknown, unknown, text: unknown ? error.message : '上传失败：' + error.message }, host);
    }
  }

  async function downloadTool(args, opts = {}) {
    if (!hosts.length) return noHostOutcome('file');
    if (hosts.length > 1 && !args.host) return { channel: 'file', failed: true, text: '多主机下载必须指定唯一的 host。' };
    const host = pickHost(args.host);
    if (!host) return { channel: 'file', failed: true, text: 'host 不在本轮目标范围内（可用主机：' + hostListText() + '）。' };
    const badRemote = remotePathError(args.remote_path);
    if (badRemote) return { channel: 'file', failed: true, text: badRemote };
    const remotePath = String(args.remote_path).trim();
    const recursive = args.recursive === true;

    const open = await sftpOf(host);
    if (open.error) return { channel: 'file', failed: !open.canceled, canceled: open.canceled, text: open.error };
    const from = { kind: 'remote', sftp: open.sftp, path: remotePath };
    let info;
    try {
      info = await inspectSource(from, remotePath, recursive);
    } catch (error) {
      return tagHosts({ channel: 'file', failed: true, text: '读不到源：' + error.message }, host);
    }
    if (info.needRecursive) {
      return { channel: 'file', failed: true, text: remotePath + ' 是目录。先用 list_dir 看清里面有什么，再传 recursive=true 整目录下载。' };
    }
    if (info.truncated) {
      return { channel: 'file', failed: true, text: '目录里文件数超过单次上限，请先用 list_dir 缩小范围后分批下载。' };
    }
    const expectedSha256 = String(args.expected_sha256 ?? '').trim().toLowerCase();
    if (expectedSha256 && (info.isDir || !/^[a-f0-9]{64}$/.test(expectedSha256))) {
      return { channel: 'file', failed: true, text: 'expected_sha256 必须是单个文件的 64 位十六进制 SHA256。' };
    }

    let localPath = typeof args.local_path === 'string' ? args.local_path.trim() : '';
    if (!localPath) {
      const dir = downloadDir();
      if (!dir) return { channel: 'file', failed: true, text: '拿不到应用数据目录，无法确定默认下载位置；请显式给 local_path。' };
      localPath = path.join(dir, posixBase(remotePath));
    } else {
      const badLocal = localPathError(localPath, 'local_path');
      if (badLocal) return { channel: 'file', failed: true, text: badLocal };
    }
    const to = { kind: 'local', path: localPath };
    const dst = await resolveTargetPath(from, to, remotePath);
    if (!info.isDir && args.overwrite !== true && fs.existsSync(dst)) {
      return { channel: 'file', failed: true, text: '本地已存在 ' + dst + '，未覆盖。' };
    }
    const reason = [(typeof args.rationale === 'string' ? args.rationale.slice(0, 200) : ''),
      info.files + ' 个文件 · ' + fmtSize(info.bytes)].filter(Boolean).join(' · ');
    const decision = await approveTransfer('download_file',
      hostLabel(host) + ':' + remotePath + ' → ' + dst, reason, host);
    if (effectOf(decision) !== 'allow') return deniedOutcome(decision, '下载');

    if (opts.onStart) opts.onStart();
    const started = Date.now();
    try {
      const res = await transfer(from, { ...to, path: dst }, {
        recursive, signal, overwrite: args.overwrite === true, expectedSha256, onProgress: opts.onProgress,
      });
      log && log.info('ai', 'ai download finished', {
        sessionId: host.sessionId, host: host.host, from: remotePath, to: dst,
        files: res.files, bytes: res.bytes, ms: Date.now() - started,
      });
      return tagHosts({
        channel: 'file', exitCode: 0,
        text: '已下载 ' + hostLabel(host) + ':' + remotePath + ' → ' + dst
          + '（' + res.files + ' 个文件，' + fmtSize(res.bytes) + (expectedSha256 ? '，SHA256 已校验' : '')
          + '，耗时 ' + ((Date.now() - started) / 1000).toFixed(1) + ' 秒）。',
      }, host);
    } catch (error) {
      if (error.code === 'AI_XFER_CANCELED' || signal?.aborted) {
        return { channel: 'file', canceled: true, text: '下载已停止。目录中可能已有此前完成校验的单个文件。' };
      }
      log && log.error('ai', 'ai download failed', {
        sessionId: host.sessionId, host: host.host, from: remotePath, to: localPath,
        code: error.code, message: error.message,
      });
      return tagHosts({ channel: 'file', failed: true, text: '下载失败：' + error.message }, host);
    }
  }

  /**
   * 本机联网下载：唯一能在这台机器上凭空生成文件的能力，也是「服务器不通外网」时
   * 正规的取材路径。审批口径按对外请求 + 写本地算：默认要确认，完全访问模式才静默。
   */
  async function fetchUrlTool(args, opts = {}) {
    const raw = typeof args.url === 'string' ? args.url.trim() : '';
    if (!raw) return { channel: 'file', failed: true, text: 'url required' };
    let target;
    try {
      target = path.join(downloadDir(), fetchFileName(args.filename, fetchUrlParts(raw)));
    } catch (error) {
      return { channel: 'file', failed: true, text: error.message };
    }
    if (!path.isAbsolute(target)) {
      return { channel: 'file', failed: true, text: '拿不到应用数据目录，无法确定下载落点。' };
    }
    if (args.overwrite !== true && fs.existsSync(target)) {
      return {
        channel: 'file', failed: true,
        text: '本地已存在 ' + target + '。确认要覆盖时传 overwrite=true，或用一个不同的 filename。',
      };
    }

    const reason = (typeof args.rationale === 'string' ? args.rationale.slice(0, 200) : '') + ' · 从公网下载到本机';
    const decision = await gate({
      action: 'webfetch',
      resource: raw,
      readOnly: false,
      name: 'fetch_url',
      command: raw + ' → ' + target,
      reason,
      save: urlPattern(raw).map((resource) => ({ action: 'webfetch', resource, effect: 'allow' })),
    });
    if (effectOf(decision) !== 'allow') return deniedOutcome(decision, '下载');

    if (opts.onStart) opts.onStart();
    const started = Date.now();
    let res;
    try {
      res = await openFetchStream(fetchUrlParts(raw), signal);
    } catch (error) {
      if (error.code === 'AI_FETCH_CANCELED') return { channel: 'file', canceled: true, text: error.message };
      log && log.warn('ai', 'ai fetch_url open failed', { sessionId, url: raw.slice(0, 200), code: error.code, message: error.message });
      return {
        channel: 'file', failed: true,
        text: '下载失败：' + error.message + '。先确认这台电脑能访问该地址，或换一个镜像地址再试；如果本机需要代理才能访问它，请确认代理已开启（应用跟随系统代理）。',
      };
    }
    try {
      const got = await writeFetchStream(res, target, {
        signal,
        overwrite: args.overwrite === true,
        expectSha256: args.sha256,
        onBytes: (bytes, total) => {
          if (typeof opts.onProgress === 'function') {
            opts.onProgress({ files: 1, done: 1, total: 1, bytes, totalBytes: total });
          }
        },
      });
      log && log.info('ai', 'ai fetch_url finished', {
        sessionId, url: raw.slice(0, 200), to: target, bytes: got.bytes, sha256: got.sha256, ms: Date.now() - started,
      });
      return {
        channel: 'file', exitCode: 0,
        text: '已下载 ' + raw + ' → ' + target + '（' + fmtSize(got.bytes) + '，sha256 ' + got.sha256
          + '，耗时 ' + ((Date.now() - started) / 1000).toFixed(1) + ' 秒）。这是用户本机上的文件，可以直接用 upload_file 传到资产。',
      };
    } catch (error) {
      if (error.code === 'AI_FETCH_CANCELED') return { channel: 'file', canceled: true, text: error.message };
      log && log.warn('ai', 'ai fetch_url failed', { sessionId, url: raw.slice(0, 200), code: error.code, message: error.message });
      return { channel: 'file', failed: true, text: '下载失败：' + error.message };
    }
  }

  async function copyHostsTool(args, opts = {}) {
    if (!hosts.length) return noHostOutcome('file');
    const srcHost = pickHost(args.source_host);
    if (!srcHost) return { channel: 'file', failed: true, text: 'source_host 不在本轮目标范围内（可用主机：' + hostListText() + '）。' };
    const dstHost = pickHost(args.target_host);
    if (!dstHost) return { channel: 'file', failed: true, text: 'target_host 不在本轮目标范围内（可用主机：' + hostListText() + '）。' };
    const badSrc = remotePathError(args.source_path);
    if (badSrc) return { channel: 'file', failed: true, text: badSrc };
    const badDst = remotePathError(args.target_path);
    if (badDst) return { channel: 'file', failed: true, text: badDst };
    const srcPath = String(args.source_path).trim();
    const dstPathRaw = String(args.target_path).trim();
    const recursive = args.recursive === true;

    const srcOpen = await sftpOf(srcHost);
    if (srcOpen.error) return { channel: 'file', failed: !srcOpen.canceled, canceled: srcOpen.canceled, text: srcOpen.error };
    const dstOpen = await sftpOf(dstHost);
    if (dstOpen.error) return { channel: 'file', failed: !dstOpen.canceled, canceled: dstOpen.canceled, text: dstOpen.error };

    const from = { kind: 'remote', sftp: srcOpen.sftp, path: srcPath };
    let info;
    try {
      info = await inspectSource(from, srcPath, recursive);
    } catch (error) {
      return { channel: 'file', failed: true, text: '读不到源：' + error.message };
    }
    if (info.needRecursive) {
      return { channel: 'file', failed: true, text: srcPath + ' 是目录。先用 list_dir 看清里面有什么，再传 recursive=true。' };
    }
    if (info.truncated) {
      return { channel: 'file', failed: true, text: '目录里文件数超过单次上限，请先用 list_dir 缩小范围后分批搬运。' };
    }

    const to = { kind: 'remote', sftp: dstOpen.sftp, path: dstPathRaw, withWriteLock: remoteWriteLock(dstHost, signal) };
    const dstPath = await resolveTargetPath(from, to, srcPath);
    if (srcHost.sessionId === dstHost.sessionId && srcPath === dstPath) {
      return { channel: 'file', failed: true, text: '源和目标指向同一个文件（' + srcPath + '），不会对自己做无意义的复制。' };
    }

    const labels = hostLabel(srcHost) + ':' + srcPath + ' → ' + hostLabel(dstHost) + ':' + dstPath;
    const reason = [(typeof args.rationale === 'string' ? args.rationale.slice(0, 200) : ''),
      info.files + ' 个文件 · ' + fmtSize(info.bytes)].filter(Boolean).join(' · ');
    const decision = await approveTransfer('copy_between_hosts', labels, reason, dstHost, [
      { sessionId: srcHost.sessionId, host: srcHost.host, assetName: srcHost.assetName || '' },
      { sessionId: dstHost.sessionId, host: dstHost.host, assetName: dstHost.assetName || '' },
    ]);
    if (effectOf(decision) !== 'allow') return deniedOutcome(decision, '跨机复制');

    if (opts.onStart) opts.onStart();
    const started = Date.now();
    try {
      const res = await transfer(from, { ...to, path: dstPath }, {
        recursive, signal, onProgress: opts.onProgress,
      });
      log && log.info('ai', 'ai host-to-host copy finished', {
        sessionId: srcHost.sessionId, src: srcPath,
        targetSession: dstHost.sessionId, target: dstPath,
        files: res.files, bytes: res.bytes, ms: Date.now() - started,
      });
      return {
        channel: 'file', exitCode: 0,
        text: '已复制 ' + hostLabel(srcHost) + ':' + srcPath + ' → ' + hostLabel(dstHost) + ':' + dstPath
          + '（' + res.files + ' 个文件，' + fmtSize(res.bytes) + '，流式直传未落本地磁盘，耗时 '
          + ((Date.now() - started) / 1000).toFixed(1) + ' 秒）。',
      };
    } catch (error) {
      if (error.code === 'AI_XFER_CANCELED') {
        return { channel: 'file', canceled: true, text: '复制已停止。目录传输中，已校验发布的文件可能已保留在目标端。' };
      }
      log && log.error('ai', 'ai host-to-host copy failed', {
        src: srcPath, target: dstPath, code: error.code, message: error.message,
      });
      const unknown = error.code === 'AI_XFER_UNVERIFIED';
      return { channel: 'file', failed: !unknown, unknown, text: unknown ? error.message : '跨机复制失败：' + error.message };
    }
  }

  /**
   * 本机文件的行窗口读取：只给本机路径，不接受 host（远端用 read_file）。
   * 工具输出转存的大文件也走这里，所以单次读取上限放宽到 16MB，并且只读到窗口够用为止。
   */
  async function readLocalFile(args) {
    const raw = typeof args.path === 'string' ? args.path.trim() : '';
    if (!raw) throw aiToolError('AI_ARGS', 'path required');
    if (!path.isAbsolute(raw)) throw aiToolError('AI_ARGS', 'path must be absolute');
    if (typeof signal === 'object' && signal && signal.aborted) {
      return { channel: 'file', canceled: true, text: '用户已停止这一轮，读取没有执行。' };
    }
    const from = Math.max(1, Math.floor(Number(args.start_line) || 1));
    const count = Math.min(FILE_LINE_CAP, Math.max(1, Math.floor(Number(args.lines) || 200)));
    let stat;
    try {
      stat = fs.statSync(raw);
    } catch (_) {
      return { channel: 'file', failed: true, text: '读取失败：本机文件不存在或不可访问：' + raw };
    }
    if (!stat.isFile()) return { channel: 'file', failed: true, text: '读取失败：不是普通文件：' + raw };
    const cap = SPOOL_MAX_BYTES + 1024;
    let buf;
    try {
      const fd = fs.openSync(raw, 'r');
      try {
        buf = Buffer.alloc(Math.min(stat.size, cap));
        if (buf.length) fs.readSync(fd, buf, 0, buf.length, 0);
      } finally {
        fs.closeSync(fd);
      }
    } catch (error) {
      return { channel: 'file', failed: true, text: '读取失败：' + (error.message || String(error)) };
    }
    // 含 NUL 的按二进制处理：把乱码塞进上下文既浪费又容易让模型误判
    if (buf.includes(0)) return { channel: 'file', failed: true, text: '读取失败：这是二进制文件，不是文本文件。' };
    const lines = redactToolOutput(buf.toString('utf8')).split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    const total = lines.length;
    const body = lines.slice(from - 1, from - 1 + count).join('\n').replace(/\r$/, '');
    const readTo = Math.min(total, from + count - 1);
    const more = total > readTo ? '；还有内容没读完，用 start_line=' + (readTo + 1) + ' 继续' : '';
    const clipped = stat.size > cap ? '（文件共 ' + stat.size + ' 字节，本次只读了前 ' + cap + ' 字节）' : '';
    return {
      channel: 'file',
      text: (body || '(空)') + '\n[本机文件共 ' + total + ' 行，本次读了第 ' + Math.min(from, total) + ' 到 ' + readTo + ' 行' + more + ']' + clipped,
    };
  }

  /**
   * 一次工具调用：并行执行时多个调用同时进行，callId、所属批次与落盘函数都挂在
   * AsyncLocalStorage 上，clip() 才能把各自的完整输出存成不同文件。
   */
  function invoke(call, onStart, batch) {
    const callId = String(call?.eventId || call?.id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48) || crypto.randomUUID();
    const name = String(call && call.name ? call.name : 'tool');
    const scope = {
      callId,
      batch: batch || null,
      leases: [],
      spool: (text) => spoolToolOutput(ctx, callId, name, text),
    };
    return callScope.run(scope, async () => {
      try {
        if (call.argumentError) {
          const reason = {
            empty: '没有收到参数',
            not_object: '参数必须是 JSON 对象',
            ambiguous_fragment: '无法确定流式参数分片属于哪次调用',
            invalid_json: '参数 JSON 无效或不完整',
          }[call.argumentError];
          return invalidToolArgs(call, 'AI_TOOL_ARGUMENTS', reason + '。请重新提交一次完整调用。');
        }
        const result = await invokeTool(call, onStart);
        const rows = result.rows ? ops.normalizeRows(result.rows, redactToolOutput) : undefined;
        return { ...result, ...(rows ? { rows } : {}), text: rows ? redactToolOutput(result.text).slice(0, 12000) : redactToolOutput(result.text) };
      } finally {
        for (const lease of scope.leases) lease.release();
      }
    });
  }

  function invalidToolArgs(call, code, message, field) {
    const args = call.args || {};
    log?.warn('ai', 'ai tool arguments rejected', {
      callId: callScope.getStore()?.callId, name: call.name, code, field, reason: call.argumentError,
      argKeys: Object.keys(args).slice(0, 20),
      contentType: typeof args.content, contentLength: typeof args.content === 'string' ? args.content.length : undefined,
    });
    return { channel: 'error', failed: true, code, field, text: code + '：' + message };
  }

  function opsTargets(requested) {
    if (!Array.isArray(requested) || !requested.length) {
      return hosts.map((host) => ({ name: hostLabel(host), host }));
    }
    return [...new Set(requested)].map((name) => ({ name: String(name), host: pickHost(name) }));
  }

  const quote = (value) => "'" + String(value).replace(/'/g, "'\\''") + "'";

  async function opsCheck(target, check, onStart) {
    const file = typeof check?.target === 'string' ? check.target.trim() : '';
    const type = check?.type;
    const expected = typeof check?.expected === 'string' ? check.expected : '';
    const row = { label: (type || 'check') + ' ' + file, target: target.name };
    if (!target.host) return { ...row, state: 'unknown', detail: '目标不在当前可用资产范围内，或名称不唯一。' };
    if (!file || !ops.CHECK_TYPES.includes(type)) return { ...row, state: 'failed', detail: '断言参数无效。' };
    if (signal?.aborted) return { ...row, state: 'stopped' };
    const host = target.host;
    let command;
    if (type === 'service') {
      if (!/^[a-zA-Z0-9_@.:-]+$/.test(file) || (expected && !['active', 'inactive'].includes(expected))) {
        return { ...row, state: 'failed', detail: '服务单元不合法，或预期状态不是 active/inactive。' };
      }
      if (await familyOf(host) !== 'posix') return { ...row, state: 'unknown', detail: '该目标不支持这项 systemd 检查。' };
      command = 'systemctl is-active -- ' + quote(file);
    } else {
      const blocked = await fileGuard(file, host);
      if (blocked) return { ...row, state: 'unknown', detail: blocked.text };
      if ((type === 'sha256' && !/^[0-9a-f]{64}$/i.test(expected))
        || (type === 'size' && !/^\d+$/.test(expected))
        || (type === 'mode' && !/^[0-7]{3,4}$/.test(expected))
        || (type === 'contains' && (!expected || expected.length > 512 || /[\r\n\x00]/.test(expected)))) {
        return { ...row, state: 'failed', detail: '预期值的格式不正确。' };
      }
      const dst = sq(file);
      if (type === 'exists') {
        command = 'test -e ' + dst + ' && exit 0; test -d ' + sq(path.posix.dirname(file))
          + ' && test -x ' + sq(path.posix.dirname(file)) + ' && exit 1; exit 2';
      } else if (type === 'contains') command = 'test -f ' + dst + ' || exit 2; grep -Fq -e ' + quote(expected) + ' -- ' + dst + ';';
      else if (type === 'mode') command = 'test -e ' + dst + ' || exit 2; stat -c %a -- ' + dst;
      else command = 'test -f ' + dst + ' || exit 2; ' + (type === 'sha256' ? 'sha256sum < ' : 'wc -c < ') + dst;
    }
    const decision = await gate({
      action: 'read', resource: type === 'service' ? 'service:' + file : file,
      assetId: host.target?.assetId, readOnly: true, name: 'verify',
      command: row.label, hosts: hostRows(host),
    });
    if (effectOf(decision) !== 'allow') return { ...row, state: 'stopped', detail: '读取未获授权或已停止。' };
    onStart?.();
    try {
      const out = await runExec(command, host);
      const observed = String(out.stdout || '').trim().split(/\s+/)[0] || '';
      if (type === 'service' && ['active', 'inactive', 'failed', 'activating', 'deactivating'].includes(observed)
        && [0, 3].includes(out.code) && !out.stderr) {
        return { ...row, state: observed === (expected || 'active') ? 'passed' : 'failed', detail: observed };
      }
      if (['exists', 'contains'].includes(type) && [0, 1].includes(out.code) && !out.stderr) {
        return { ...row, state: out.code === 0 ? 'passed' : 'failed', detail: out.code === 0 ? '符合预期' : '未找到' };
      }
      if (['size', 'sha256'].includes(type) && out.code === 0
        && (type === 'size' ? /^\d+$/.test(observed) : /^[a-f0-9]{64}$/i.test(observed))) {
        return { ...row, state: observed.toLowerCase() === expected.toLowerCase() ? 'passed' : 'failed', detail: observed };
      }
      if (type === 'mode' && out.code === 0 && /^[0-7]{3,4}$/.test(observed)) {
        return { ...row, state: parseInt(observed, 8) === parseInt(expected, 8) ? 'passed' : 'failed', detail: observed };
      }
      return { ...row, state: 'unknown', detail: clip(out.stderr || '没有可用于验证的退出结果。', 400) };
    } catch (error) {
      return { ...row, state: signal?.aborted ? 'stopped' : 'unknown', detail: error.message };
    }
  }

  async function checkBatch(args, single, onStart) {
    if (single && hosts.length > 1 && !args.host) {
      return ops.result([{ label: 'verify', state: 'failed', detail: '多主机会话需要明确指定 host。' }]);
    }
    if ((single && args.host !== undefined && (typeof args.host !== 'string' || !args.host.trim()))
      || (!single && args.hosts !== undefined && (!Array.isArray(args.hosts) || !args.hosts.length
        || args.hosts.some((item) => typeof item !== 'string' || !item.trim())))) {
      return ops.result([{ label: '资产范围', state: 'failed', detail: '目标资产格式不合法。' }]);
    }
    const targets = opsTargets(single && args.host ? [args.host] : args.hosts);
    const checks = single ? [args.check] : args.checks;
    if (!targets.length || targets.length > 8 || !Array.isArray(checks) || !checks.length
      || checks.length > 8 || checks.length * targets.length > ops.MAX_ROWS) {
      return ops.result([{ label: '检查范围', state: 'failed', detail: '请选择 1–8 台可用资产，每次最多 8 项检查和 40 条结果。' }]);
    }
    const rows = (await Promise.all(targets.map(async (target) => {
      const checked = [];
      for (const check of checks) checked.push(await opsCheck(target, check, onStart));
      return checked;
    }))).flat();
    log?.info('ai', 'ai operations checks finished', { sessionId, checks: rows.length, states: rows.map((row) => row.state) });
    return ops.result(rows);
  }

  function jobRow(job) {
    const state = !job.finished ? 'running' : job.exitCode === 0 ? 'passed'
      : job.exitSignal || job.exitCode !== null ? 'failed' : 'unknown';
    return {
      label: job.id, target: job.assetName || job.host, state,
      detail: !job.finished ? (job.stopRequested ? '已请求停止' : new Date(job.startedAt).toISOString())
        : jobStatus(job).text,
    };
  }

  function savedJobRows() {
    return (ctx.loadJobs?.() || []).map((entry) => ({
      label: entry.id, target: entry.target,
      state: entry.exitCode === 0 ? 'passed' : entry.exitCode !== null || entry.exitSignal ? 'failed' : 'unknown',
      detail: entry.exitSignal ? 'signal ' + entry.exitSignal : entry.exitCode !== null ? 'exit ' + entry.exitCode
        : (entry.stopRequested ? '曾请求停止。' : '') + '对话记录中没有远端退出结果，实时任务通道已不可用。请先核对目标。',
    }));
  }

  async function queryEvidence(args, onStart) {
    const limit = Math.min(ops.MAX_ROWS, Math.max(1, Math.floor(Number(args.limit) || 12)));
    if (args.source === 'job') {
      const job = findJob(args.target);
      if (!job) return ops.result([savedJobRows().find((row) => row.label === args.target)
        || { label: String(args.target || 'job'), state: 'unknown', detail: '当前对话没有该任务。' }]);
      return ops.result([jobRow(job)], clip(outputSince(job.handle.output(), 'stdout')
        + '\n' + outputSince(job.handle.output(), 'stderr'), 2400));
    }
    const target = { host: args.host ? pickHost(args.host) : hosts.length === 1 ? hosts[0] : null };
    if (target.host) target.name = hostLabel(target.host);
    if (!target.host || (!args.host && hosts.length !== 1)) return ops.result([{ label: 'query_evidence', state: 'unknown', detail: '请选择唯一的可用资产。' }]);
    if (args.source === 'file') return tagHosts(await readFile(args.target, { startLine: args.start_line, lines: limit, host: target.host }), target.host);
    const from = args.since ? Date.parse(args.since) : Date.now() - 15 * 60 * 1000;
    const until = args.until ? Date.parse(args.until) : Date.now();
    if (!Number.isFinite(from) || !Number.isFinite(until) || from > until || until - from > 7 * 86400000) {
      return ops.result([{ label: '证据时间范围', state: 'failed', detail: '请输入不超过七天的有效 ISO 时间范围。' }]);
    }
    if (args.source === 'metrics') {
      const samples = (ctx.getMetrics?.(target.host.target?.assetId) || []).filter((m) => m.ts >= from && m.ts <= until).slice(-limit);
      return ops.result(samples.length ? samples.map((m) => ({
        label: new Date(m.ts).toISOString(), target: target.name, state: 'passed',
        detail: JSON.stringify(m.values).slice(0, 450),
      })) : [{ label: 'metrics', target: target.name, state: 'unknown', detail: '请求时间内没有已采集指标。' }]);
    }
    if (args.source !== 'journal' || await familyOf(target.host) !== 'posix') {
      return ops.result([{ label: String(args.source || 'journal'), target: target.name, state: 'unknown', detail: '该资产不支持请求的证据来源。' }]);
    }
    const unit = typeof args.target === 'string' ? args.target : '';
    if ((unit && !/^[a-zA-Z0-9_@.:-]+$/.test(unit))
      || (args.priority !== undefined && (!Number.isInteger(args.priority) || args.priority < 0 || args.priority > 7))
      || (args.cursor && !/^[a-zA-Z0-9;=:_-]{1,240}$/.test(args.cursor))) {
      return ops.result([{ label: 'journal', state: 'failed', detail: '服务单元或分页游标格式错误。' }]);
    }
    const decision = await gate({ action: 'read', resource: 'journal:' + unit,
      assetId: target.host.target?.assetId, readOnly: true, name: 'query_evidence', command: 'journal ' + unit, hosts: hostRows(target.host) });
    if (effectOf(decision) !== 'allow') return ops.result([{ label: 'journal', state: 'stopped', detail: '读取未获授权或已停止。' }]);
    onStart?.();
    const command = 'journalctl --no-pager -o json --output-fields=MESSAGE,PRIORITY'
      + ' --since=@' + Math.floor(from / 1000) + ' --until=@' + Math.floor(until / 1000)
      + (unit ? ' --unit=' + quote(unit) : '') + (args.cursor ? ' --after-cursor=' + quote(args.cursor) : '')
      + (args.priority !== undefined ? ' --priority=' + args.priority : '');
    const capped = '{ ' + command + '; status=$?; printf "\\n@@EVIDENCE:%s\\n" "$status"; }'
      + " | awk '/^@@EVIDENCE:[0-9]+$/ {print; next} NF && n++ < " + (limit + 1) + " {print}'";
    const out = await runExec(capped, target.host);
    const mark = /(?:^|\n)@@EVIDENCE:0\s*$/.exec(out.stdout);
    if (out.code !== 0 || !mark || out.stdoutDropped) {
      return ops.result([{ label: 'journal', target: target.name, state: 'unknown', detail: clip(out.stderr || '未能读取完整的日志页。', 400) }]);
    }
    const entries = out.stdout.slice(0, mark.index).split('\n').flatMap((line) => {
      try { return [JSON.parse(line)]; } catch (_) { return []; }
    });
    const page = entries.slice(0, limit);
    const rows = page.map((entry) => {
      const time = Number(entry.__REALTIME_TIMESTAMP) / 1000;
      return { label: Number.isFinite(time) && Math.abs(time) <= 8.64e15 ? new Date(time).toISOString() : 'journal',
        target: target.name, state: 'passed', detail: String(entry.MESSAGE || '').slice(0, 500) };
    });
    if (!rows.length) return ops.result([], '指定时间范围内没有日志记录。');
    const cursor = page.at(-1).__CURSOR;
    return ops.result(rows, entries.length > limit && cursor
      ? '下一页 cursor=' + cursor + ' since=' + new Date(from).toISOString() + ' until=' + new Date(until).toISOString() : '');
  }

  async function invokeTool(call, onStart) {
    const args = call.args || {};
    const onProgress = (info) => {
      if (typeof ctx.reportProgress !== 'function') return;
      ctx.reportProgress({ ...info, callId: call.eventId || call.id, name: call.name });
    };
    if (call.name === 'verify' || call.name === 'run_checks') return checkBatch(args, call.name === 'verify', onStart);
    if (call.name === 'job_list') {
      const active = jobsOf(jobScope);
      const rows = [...active.values()].map(jobRow).concat(savedJobRows().filter((row) => !active.has(row.label)));
      return ops.result(rows, rows.length ? '当前对话的后台任务' : '当前对话没有后台任务。');
    }
    if (call.name === 'job_status') return queryEvidence({ source: 'job', target: args.job_id }, onStart);
    if (call.name === 'query_evidence') return queryEvidence(args, onStart);
    if (call.name === 'run_workflow' && !readOnlyOnly) {
      if (!ctx.loadWorkflow || !ctx.saveWorkflow) return ops.result([{ label: '流程', state: 'unknown', detail: '当前对话无法保存检查点。' }]);
      onStart?.();
      return ops.runWorkflow(args, {
        scope: hosts.map((host) => host.target?.assetId || host.sessionId).sort(),
        load: ctx.loadWorkflow, save: ctx.saveWorkflow, signal, progress: onProgress,
        invoke: (step) => invoke(step, null, callScope.getStore()?.batch),
      });
    }
    if (call.name === 'run_command') {
      if (typeof args.command !== 'string' || !args.command.trim()) throw aiToolError('AI_ARGS', 'command required');
      if (!hosts.length) return noHostOutcome('exec');
      // 未指定目标时，扇出路径会验证只读或显式广播。
      if (args.host != null && args.host !== '') {
        if (args.all_hosts === true) return { channel: 'exec', failed: true, text: 'host 与 all_hosts 只能指定一个。' };
        const host = pickHost(args.host);
        if (!host) {
          return { channel: 'exec', failed: true, text: 'host 不在本轮目标范围内（可用主机：' + hostListText() + '）。' };
        }
        return runCommand(args.command.trim(), {
          cwd: args.cwd,
          rationale: typeof args.rationale === 'string' ? args.rationale.slice(0, 200) : '',
          onStart,
          host,
        });
      }
      return runCommand(args.command.trim(), {
        cwd: args.cwd,
        rationale: typeof args.rationale === 'string' ? args.rationale.slice(0, 200) : '',
        onStart,
        allHosts: args.all_hosts === true,
      });
    }
    if (call.name === 'read_file' || call.name === 'grep' || call.name === 'write_file' || call.name === 'edit_file') {
      if (!hosts.length) return noHostOutcome('file');
      if ((args.host != null && typeof args.host !== 'string') || (hosts.length > 1 && !args.host?.trim())) {
        return invalidToolArgs(call, 'AI_ARGS', '请用 host 指定唯一的目标资产。可用资产：' + hostListText() + '。', 'host');
      }
      const host = pickHost(args.host);
      if (!host) {
        return { channel: 'file', failed: true, text: 'host 不在本轮目标范围内（可用主机：' + hostListText() + '）。' };
      }
      const requiredText = call.name === 'grep' ? ['pattern', 'path'] : ['file_path'];
      const missingText = requiredText.find((field) => typeof args[field] !== 'string' || !args[field].trim());
      if (missingText) return invalidToolArgs(call, 'AI_ARGS', '请提供非空的 ' + missingText + '。', missingText);
      if (call.name === 'read_file') {
        return tagHosts(await readFile(args.file_path, { startLine: args.start_line, lines: args.lines, host }), host);
      }
      if (call.name === 'grep') {
        return tagHosts(await grepFile({
          pattern: args.pattern,
          path: args.path,
          include: args.include,
          caseSensitive: args.case_sensitive === true,
          maxResults: args.max_results,
          host,
        }), host);
      }
      const mode = call.name === 'write_file' ? 'write' : String(args.mode || '').trim().toLowerCase();
      if (!['write', 'append', 'replace'].includes(mode) || (call.name === 'edit_file' && mode === 'write')) {
        return invalidToolArgs(call, 'AI_ARGS', 'mode 必须是 append 或 replace。', 'mode');
      }
      let changes;
      if (mode === 'replace') {
        changes = args.replacements === undefined ? [args] : args.replacements;
        if (!Array.isArray(changes) || !changes.length || changes.length > 20) {
          return invalidToolArgs(call, 'AI_ARGS', 'replacements 必须包含 1–20 项替换。', 'replacements');
        }
        for (const change of changes) {
          if (typeof change?.old_string !== 'string' || !change.old_string.length) {
            return invalidToolArgs(call, 'AI_ARGS', '请提供从当前文件逐字复制的 old_string。', 'old_string');
          }
          if (typeof change.new_string !== 'string') {
            return invalidToolArgs(call, 'AI_ARGS', '请提供字符串 new_string。删除原文时请显式传入空字符串。', 'new_string');
          }
        }
      } else if (typeof args.content !== 'string' || (mode === 'append' && !args.content)) {
        const message = mode === 'append' ? '请通过 content 提供非空的追加内容。' : '请通过 content 提供要写入的字符串。';
        return invalidToolArgs(call, 'AI_ARGS', message, 'content');
      }
      const hasPlaceholder = mode === 'replace'
        ? changes.some((change) => change.new_string.includes('[redacted]'))
        : args.content.includes('[redacted]');
      if (hasPlaceholder) {
        return invalidToolArgs(call, 'AI_FILE_REDACTED', '待写入文本含有 [redacted] 脱敏占位符。请根据原始需求重新生成该文本；修改现有文件时，只替换需要改动的原文。', mode === 'replace' ? 'new_string' : 'content');
      }
      return tagHosts(await serializeFileWrite(host, args.file_path, signal,
        () => modifyFile(args.file_path, args, host, mode, changes, call.name, onStart)), host);
    }
    if (call.name === 'wait') return waitJob(args);
    if (call.name === 'cancel') return cancelJob(args);
    if (call.name === 'read_terminal_screen') {
      if (onStart) onStart();
      const screen = await readScreen();
      return { channel: 'screen', text: screen ? clip(screen, 8000) : '（当前拿不到终端屏幕内容，可能面板未打开或会话已断开）' };
    }
    if (call.name === 'ask_user') {
      const question = typeof args.question === 'string' ? args.question.trim().slice(0, 400) : '';
      if (!question) throw aiToolError('AI_ARGS', 'question required');
      const options = (Array.isArray(args.options) ? args.options : [])
        .map((o) => String(o == null ? '' : o).trim().slice(0, 200))
        .filter(Boolean)
        // 面板用选项文本作行 key，主进程也按文本校验回包，重复项会同时打乱这两处
        .filter((o, i, arr) => arr.indexOf(o) === i)
        .slice(0, 6);
      if (!options.length) throw aiToolError('AI_ARGS', 'options required');
      const picked = await requestChoice({ question, options });
      if (!picked) {
        return { channel: 'ask', text: '用户没有做出选择（这一轮已被停止）。不要重复同一个问题，按已知信息给出结论，或直接说明还缺什么。' };
      }
      return { channel: 'ask', text: '用户选择：' + picked };
    }
    if (call.name === 'web_search') {
      const query = typeof args.query === 'string' ? args.query.trim().slice(0, 400) : '';
      if (!query) throw aiToolError('AI_ARGS', 'query required');
      return webSearchTool(query, { onStart });
    }
    if (call.name === 'list_dir') return listDirTool(args, { onStart });
    if (call.name === 'upload_file') return uploadTool(args, { onStart, onProgress });
    if (call.name === 'download_file') return downloadTool(args, { onStart, onProgress });
    if (call.name === 'fetch_url') return fetchUrlTool(args, { onStart, onProgress });
    if (call.name === 'copy_between_hosts') return copyHostsTool(args, { onStart, onProgress });
    if (call.name === 'list_assets') {
      if (onStart) onStart();
      const rows = typeof ctx.listAssets === 'function' ? ctx.listAssets() : [];
      if (!rows.length) return { channel: 'assets', text: '本会话范围内没有可见资产。' };
      const stateText = { ready: '可达(通道已就绪)', connecting: '连接中', failed: '最近连接失败', unknown: '未探测', none: '未配置SSH' };
      const text = '共 ' + rows.length + ' 台资产：\n' + rows.map((r) => '- ' + r.name
        + ' · ' + r.host + (r.ssh && r.port && r.port !== 22 ? ':' + r.port : '')
        + ' · ' + (stateText[r.sshState] || r.sshState)).join('\n')
        + '\n以上即本会话的全部可见资产与执行范围：ready 状态的资产可直接执行（不可达的会被跳过并说明）。'
        + '不得对清单外的机器执行或声称其在范围内；只有用户明确要求扩大范围时才引导其点「+」追加资产。';
      return { channel: 'assets', text };
    }
    if (call.name === 'read_local_file') return readLocalFile(args);
    if (call.name === 'todowrite') {
      // 计划有专属卡片，不再额外发一张命令卡
      const todos = normalizeTodos(args.todos);
      if (!todos.length) throw aiToolError('AI_ARGS', 'todos required');
      const text = typeof ctx.updateTodos === 'function' ? ctx.updateTodos(todos) : '';
      return { channel: 'todo', text: text || summarizeTodos(todos) };
    }
    if (call.name === 'skill') {
      if (onStart) onStart();
      const id = typeof args.id === 'string' ? args.id.trim().slice(0, 80) : '';
      if (!id) throw aiToolError('AI_ARGS', 'id required');
      const body = typeof ctx.loadSkill === 'function' ? ctx.loadSkill(id) : '';
      if (!body) return { channel: 'skill', failed: true, text: '没有找到技能「' + id + '」。可用的技能以系统提示里的清单为准，不要臆造。' };
      return { channel: 'skill', text: clip(body, 8000) };
    }
    if (call.name === 'explore') {
      // 子代理有专属卡片（任务、步数、结论），不再额外发命令卡
      const task = typeof args.task === 'string' ? args.task.trim().slice(0, 4000) : '';
      if (!task) throw aiToolError('AI_ARGS', 'task required');
      if (typeof ctx.runExplore !== 'function') return { channel: 'agent', failed: true, text: '当前环境不支持子代理。' };
      return ctx.runExplore(task);
    }
    throw aiToolError('AI_UNKNOWN_TOOL', 'unknown tool: ' + String(call.name).slice(0, 60));
  }

  // 可见性统一走 TOOL_VIEW：会话形态、平台、开关这几件事只在这里判一次，
  // 目录裁剪让模型看不到注定失败的工具（例如 Windows 主机上的 POSIX 文件工具）。
  const searchReady = !!(settings.search && settings.search.enabled && settings.search.apiKey);
  const allWindows = ctx.familyHint === 'windows';
  const visible = (name) => {
    const rule = TOOL_VIEW[name];
    if (!rule) return true;
    if (rule.mode === 'terminal') return !ctx.workspace && !ctx.subagent;
    if (rule.mode === 'workspace') return !!ctx.workspace;
    if (rule.mode === 'primary') return !ctx.subagent;
    if (rule.readScreen && !settings.readScreen) return false;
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
  return { definitions, invoke };
}

module.exports = { createTools, cancelSessionJobs, commandBrief, isReadOnly };
