import { api } from '@/src/store';
import { toolDisplay } from '@/src/lib/ai/aiToolDisplay';
import { nextKey, updatePlan, updateAgent, isUserRow, newTurn, closeTurn } from '@/src/lib/ai/aiSession';

const ACTIVE_ONLY = new Set(['compress', 'delta', 'think', 'call', 'toolProgress', 'tool', 'approval', 'ask']);

const handlers = {
  state(panel, ev) {
    panel.running = !!ev.running;
    panel.compacting = !!ev.compacting;
    if (!panel.running) panel.stopping = false;
    // done 事件会先把 running 置 false，这里不能比对新旧值；插话接续新一轮时 state 保持 true，不会误发
    if (!panel.running) panel.flushQueue();
  },

  steer(panel, ev) {
    panel.putSteerBubble(ev, ev.state);
    // 引导被采纳后主进程会换 turnId：先收掉旧的处理块，后续事件自会新建一块，
    // 这样引导气泡位于两块之间，而不是孤零零浮在整段对话最底下。
    if (ev.state === 'injected') panel.closeRunningTurn();
    panel.stick();
  },

  todo(panel, ev) {
    const turn = panel.turnOf(ev);
    panel.endThink(turn);
    panel.closeSay(turn);
    updatePlan(panel.items, turn, ev.todos);
    panel.stick();
  },

  agent(panel, ev) {
    const turn = panel.turnOf(ev);
    panel.endThink(turn);
    panel.closeSay(turn);
    const { node, typing, discarded } = updateAgent(turn, ev);
    if (typing) panel.type(typing, ev.text || '');
    if (discarded) panel._typeBufs.delete(discarded);
    // 只有自己贴着底、且这一轮还在跑时才跟随；用户往上翻看历史时不再被拽回去
    if (panel.agentOpen && node.state === 'running') panel.$refs?.agentDialog?.followOutput();
    panel.busy(turn, ev.state === 'done' ? panel.$t('ai.liveNext') : panel.$t('ai.agentRunning'));
    panel.stick();
  },

  context(panel, ev) {
    panel.ctx = { window: ev.window, used: ev.used, pct: ev.pct, parts: ev.parts || null, reserve: ev.reserve || 0 };
  },

  compress(panel, ev) {
    const turn = (ev.manual && panel.items.findLast((item) => item.kind === 'turn')) || panel.turnOf(ev);
    if (ev.manual) turn.running = false;
    panel.endThink(turn);
    panel.closeSay(turn);
    turn.nodes.push({ key: nextKey(), nk: 'zip', moved: ev.moved, from: ev.from, to: ev.to });
    panel.stick();
  },

  delta(panel, ev) {
    const turn = panel.turnOf(ev);
    panel.endThink(turn);
    turn.live = '';
    // 同一段正文要一直并在一行里追加：中间插进来的思考不能把答复切成两行。
    // 命令/审批用 closeSay 收掉真正的段落边界，边界之后的正文另起一行留在时间线上。
    const say = turn.nodes.findLast((n) => n.nk === 'say' && n.typing);
    if (say) {
      say.lastAt = Date.now();
      panel.type(say, ev.text || '');
    } else {
      // 新起一段正文时首片内容也要进去：以前建完空节点就把这一片丢了，切回会话后
      // 首段正文会少开头（非流式网关只有一片时整段答复都看不到）
      const node = { key: nextKey(), nk: 'say', text: '', typing: true, lastAt: Date.now() };
      turn.nodes.push(node);
      // 打字机必须拿数组里的响应式代理：直接改刚 push 的原始对象不会触发重渲染，首段正文就不会逐字出
      panel.type(turn.nodes[turn.nodes.length - 1], ev.text || '');
    }
    panel.stick();
  },

  think(panel, ev) {
    const turn = panel.turnOf(ev);
    turn.live = '';
    if (ev.state === 'end') {
      const node = turn.nodes.findLast((n) => n.nk === 'think' && n.running);
      if (node) {
        node.running = false;
        node.ms = ev.ms;
        node.open = false;
      }
      panel.busy(turn, panel.$t('ai.liveRequest'));
      return;
    }
    let node = turn.nodes[turn.nodes.length - 1];
    if (!node || node.nk !== 'think' || !node.running) {
      node = { key: nextKey(), nk: 'think', text: '', ms: null, running: true, startedAt: Date.now(), open: true, lastAt: Date.now() };
      turn.nodes.push(node);
      node = turn.nodes[turn.nodes.length - 1];
    }
    node.lastAt = Date.now();
    panel.type(node, ev.text || '');
    panel.stick();
    panel.scrollThink();
  },

  call(panel, ev) {
    const turn = panel.turnOf(ev);
    panel.endThink(turn);
    panel.closeSay(turn);
    panel.busy(turn, panel.liveCallLabel(ev.name));
    panel.stick();
  },

  toolProgress(panel, ev) {
    // 只更新已经在跑的卡片：进度是纯展示，不该为它新建回合或改动正文
    const turn = (ev.turnId && panel.items.findLast((i) => i.kind === 'turn' && i.turnId === ev.turnId))
      || panel.items.findLast((i) => i.kind === 'turn' && i.running);
    if (!turn) return;
    const node = turn.nodes.find((n) => n.nk === 'cmd' && n.callId === ev.callId);
    if (!node || node.state !== 'running') return;
    node.progress = {
      done: Number(ev.done) || 0,
      total: Number(ev.total) || 0,
      bytes: Number(ev.bytes) || 0,
      totalBytes: Number(ev.totalBytes) || 0,
      name: ev.name || '',
    };
  },

  tool(panel, ev) {
    const turn = panel.turnOf(ev);
    panel.endThink(turn);
    panel.closeSay(turn);
    // 多机扇出按主机拆成多条命令卡：同一 callId 会有 N 条事件，按 hostKey 区分，不能合并。
    // 第一条逐台结果到达时，撤掉工具启动时那条不带 hostKey 的「执行中」占位卡。
    if (ev.hostKey) {
      const ph = turn.nodes.find((n) => n.nk === 'cmd' && n.callId === ev.callId
        && !n.hostKey && ['queued', 'running'].includes(n.state) && !n.output);
      if (ph) turn.nodes.splice(turn.nodes.indexOf(ph), 1);
    }
    let node = turn.nodes.find((n) => n.nk === 'cmd' && n.callId === ev.callId
      && (n.hostKey || '') === (ev.hostKey || ''));
    if (!node) {
      node = {
        key: nextKey(), nk: 'cmd', callId: ev.callId, name: ev.name, command: ev.command || '',
        channel: ev.channel || 'exec', state: 'running', auto: !!ev.auto, output: '',
        exitCode: null, ms: null, open: false, hostKey: ev.hostKey || '', hosts: ev.hosts || null,
      };
      turn.nodes.push(node);
    }
    node.state = ev.state;
    node.auto = !!ev.auto || node.auto;
    // 结果事件带 hosts 就覆盖；不带（非扇出工具）且不是逐台卡时清掉占位残留，
    // 否则「执行中」占位附的目标清单会一直挂在完成卡上渲染出无意义的 exit ? 行
    if (ev.hosts) node.hosts = ev.hosts;
    else if (!ev.hostKey) node.hosts = null;
    if (ev.state === 'running' || ev.state === 'queued') {
      panel.busy(turn, '');
    } else {
      node.channel = ev.channel || node.channel;
      node.command = ev.command || node.command;
      node.exitCode = ev.exitCode == null ? node.exitCode : ev.exitCode;
      node.ms = ev.ms;
      node.output = ev.output || node.output;
      if (Array.isArray(ev.rows)) node.rows = ev.rows;
      node.progress = undefined;
      panel.busy(turn, turn.nodes.some((item) => item.nk === 'cmd' && ['queued', 'running'].includes(item.state)) ? '' : panel.$t('ai.liveNext'));
    }
    panel.stick();
  },

  rewritten(panel, ev) {
    let target = ev.id ? panel.items.find((row) => isUserRow(row) && row.id === ev.id) : null;
    if (!target && Number.isInteger(ev.ordinal)) target = panel.items.filter((row) => row.kind === 'user')[ev.ordinal];
    // 只撤发起这条回退的那一行：本地已经撤过、或已被新气泡顶替时 id 对不上，再动就会误删新提问
    if (!target || (ev.id && target.id && target.id !== ev.id)) return;
    const at = panel.items.indexOf(target);
    if (at >= 0) {
      panel.items.splice(at + 1);
      panel.items.splice(at, 1);
    }
  },

  approval(panel, ev) {
    const turn = panel.turnOf(ev);
    panel.endThink(turn);
    panel.closeSay(turn);
    turn.live = '';
    const node = {
      key: nextKey(), nk: 'ask', requestId: ev.requestId, name: ev.name, command: ev.command || '',
      reason: ev.reason || '', readOnly: !!ev.readOnly, decided: '', askedAt: Number(ev.askedAt) || Date.now(),
      hosts: ev.hosts || null, save: Array.isArray(ev.save) ? ev.save : null, open: false,
    };
    turn.nodes.push(node);
    panel.needInput(panel.pinTitle(node));
    panel.stick();
  },

  'approval-resolved'(panel, ev) {
    const node = panel.findNode((n) => n.nk === 'ask' && n.requestId === ev.requestId);
    if (node) {
      node.settled = true;
      node.decided = ev.reason ? (ev.reason === 'canceled' ? 'canceled' : 'ended') : ev.decision;
      if (ev.command) node.command = ev.command;
      node.editing = false;
      node.editCommand = '';
    }
  },

  ask(panel, ev) {
    const turn = panel.turnOf(ev);
    panel.endThink(turn);
    panel.closeSay(turn);
    turn.live = '';
    turn.nodes.push({
      key: nextKey(), nk: 'choice', requestId: ev.requestId, question: ev.question || '',
      options: ev.options || [], picked: '', other: '', state: 'waiting', askedAt: Number(ev.askedAt) || Date.now(), open: false,
    });
    panel.needInput(panel.$t('ai.needChoice'));
    panel.stick();
  },

  'ask-resolved'(panel, ev) {
    const node = panel.findNode((n) => n.nk === 'choice' && n.requestId === ev.requestId);
    if (node) {
      node.settled = true;
      node.picked = ev.choice || '';
      node.state = ev.choice ? 'picked' : 'skipped';
    }
  },

  'screen-request'(panel, ev) {
    if (api.aiScreenReply) api.aiScreenReply({ sessionId: panel.sessionId, requestId: ev.requestId, text: panel.screenText() });
  },

  record(panel, ev) {
    // 提问一发出主进程就先落了一次盘（updatedAt 即此刻），这里立刻认领记录身份：
    // 侧栏的时间与排序当场就跟上，也不会同时出现「未归档」快照行与记录行两条；
    // 不必等整轮答完才刷新。内嵌面板的「新会话」依赖 archiveSession 清空主进程槽位，
    // 提前认领会让它走成「已落盘直接开新的」分支，所以只在工作台生效。
    if (!ev.recordId || !panel.workspace) return;
    panel.recordId = ev.recordId;
    // 这一场已经发出首条消息、正式成为会话：清掉草稿槽，下次「+」才新建而非回到它
    if (panel.draftSlotKey === panel.convKey) panel.draftSlotKey = '';
    panel.markConvRunning();
    panel.refreshHistory(true);
  },

  title(panel, ev) {
    // 主进程用模型给会话自动起的标题：头部展示与历史列表同步换名；
    // 用户手动改过名的话主进程根本不会发这条事件，这里不必再做取舍。
    if (ev.title) panel.sessionTitle = ev.title;
    if (ev.recordId) {
      const hit = panel.historyRows.find((x) => x.id === ev.recordId);
      if (hit) hit.title = ev.title;
    }
  },

  done(panel, ev) {
    panel.running = false;
    panel.stopping = false;
    // 主动停止要立刻到位；正常结束则让积压继续按拍排空，避免收尾瞬间整段贴出
    if (ev.error && ev.error.code === 'AI_CANCELED') panel.flushTypewriter();
    else panel.drainTypewriter();
    const turn = panel.turnOf(ev);
    panel.endThink(turn);
    panel.closeSay(turn);
    turn.ms = ev.ms;
    turn.usage = ev.usage || null;
    turn.truncated = !!ev.truncated;
    turn.clipped = !!ev.clipped;
    turn.label = ev.error ? panel.$t(panel.turnLabelKey(ev.error.code)) : '';
    const hasPendingAnswer = turn.nodes.some((node) => node.nk === 'say' && panel._typeBufs.get(node)?.trim());
    const dropped = closeTurn(turn) && !hasPendingAnswer;
    if (dropped) panel.removeTurn(turn);
    // 主动停止时这一轮可能一个字都没产出，回合整条被收掉后对话里只剩自己的提问，
    // 看上去就像消息没发出去：单独补一行提示，明确告诉用户是「已被终止」而非无响应
    if (dropped && ev.error && ev.error.code === 'AI_CANCELED') {
      panel.items.push({ key: nextKey(), kind: 'note', text: panel.$t('err.AI_CANCELED') });
    }
    // 第一轮提问起记录就存在，主进程把 id 带回来，面板立刻知道自己是「哪一条历史」。
    // 工作台的目标范围同时从 live 本地键迁到记录键：会话隔离的键随记录落定，
    // 之后 scopeKey 直接读记录键，live 键删除
    if (ev.recordId) {
      if (panel.workspace) delete panel.liveRows[panel.convKey];
      panel.recordId = ev.recordId;
    }
    // 结束就收掉侧栏转圈，不等下一次列表刷新
    panel.markConvIdle(ev.recordId);
    // 工作台侧栏常驻：一轮答完时间与排序都要跟上，静默刷一把即可，不亮 loading 免得每次都闪
    if (ev.recordId && panel.workspace) panel.refreshHistory(true);
    panel.error = ev.error && ev.error.code !== 'AI_CANCELED' ? ev.error : null;
    const lastSent = panel._lastSent[panel.convKey];
    if (ev.error?.code === 'AI_VISION' && lastSent?.length) {
      panel.attachments = [...lastSent, ...panel.attachments].slice(0, 6);
    }
    delete panel._lastSent[panel.convKey];
    panel.stick();
  },
};

export const turnEvents = {
  /**
   * 事件都带 turnId：命中已有回合就并进同一条逻辑回合；
   * turnId 还没同步过来（本轮第一个事件）时挂到进行中的回合，实在没有就新建一个。
   */
  turnOf(ev) {
    if (ev.turnId) {
      const hit = this.items.findLast((i) => i.kind === 'turn' && i.turnId === ev.turnId);
      if (hit) return hit;
    }
    const live = this.items.findLast((i) => i.kind === 'turn' && i.running);
    if (live) {
      if (ev.turnId) live.turnId = ev.turnId;
      return live;
    }
    return this.startTurn(ev.turnId || '');
  },

  startTurn(turnId) {
    const turn = newTurn(turnId);
    turn.live = this.$t('ai.liveRequest');
    turn.liveStart = Date.now();
    this.items.push(turn);
    this.stick();
    return turn;
  },

  /** 占位动画：只在没有内容到达的间隙出现，内容一到就消失，不进记录。 */
  busy(turn, label) {
    if (turn.live === label) return;
    turn.live = label;
    turn.liveStart = Date.now();
  },

  endThink(turn) {
    for (const n of turn.nodes) {
      if (n.nk === 'think' && n.running) {
        n.running = false;
        // startedAt 缺失（切回会话时从快照还原的节点）时不能拿 0 去减，否则会算出
        // 「1797180317.9s」这种纪元级耗时，并把这条折叠块的时长永久写歪
        n.ms = n.startedAt ? Math.max(0, Date.now() - n.startedAt) : 0;
        n.open = false;
      }
    }
  },

  /** 同一段正文只保留一个正在打字的 say；后面来了命令或审批就收掉光标。 */
  closeSay(turn) {
    for (const n of turn.nodes) {
      if (n.nk === 'say' && n.typing) n.typing = false;
    }
  },

  onEvent(ev) {
    // 回合已收尾（完成/停止）后迟到的流式增量不再上屏：否则 turnOf 会新建一条回合继续出字，
    // 用户先看到「已终止」、过一会又冒出回复，像是停止没生效
    if (!this.running && ACTIVE_ONLY.has(ev.type)) return;
    if (Object.hasOwn(handlers, ev.type)) handlers[ev.type](this, ev);
  },

  putSteerBubble(item, state) {
    if (!item || !item.id) return;
    const hit = this.items.find((i) => i.kind === 'steer' && i.id === item.id);
    if (hit) {
      hit.state = state;
      if (item.attachments) hit.attachments = item.attachments;
      return;
    }
    this.items.push({
      key: nextKey(), kind: 'steer', id: item.id, text: item.text || '', state,
      attachments: item.attachments || [],
    });
  },

  findNode(match) {
    for (const row of this.items) {
      if (row.kind !== 'turn') continue;
      const hit = row.nodes.find(match);
      if (hit) return hit;
    }
    return null;
  },

  /** 需要用户参与（审批/反问）时通知宿主展开面板；面板本来收着才留一行说明。 */
  needInput(why) {
    if (!this.open) this.items.push({ key: nextKey(), kind: 'note', text: this.$t('ai.autoExpanded', { why }) });
    this.$emit('need-input', why);
  },

  /** 收尾标注要跟着结束原因变：网关报错、鉴权失败说成「已停止」会把故障伪装成用户点了停止。 */
  turnLabelKey(code) {
    if (code === 'AI_MAX_TURNS') return 'ai.turnUnfinished';
    return code === 'AI_CANCELED' ? 'ai.turnStopped' : 'ai.turnError';
  },

  /** 参数还在流式生成时说不出命令内容，占位只能报到工具这一级。 */
  liveCallLabel(name) {
    if (name === 'run_command') return this.$t('ai.liveCallCmd');
    if (toolDisplay(name)?.label) return this.$t('ai.liveCallTool', { tool: this.toolName(name) });
    return this.$t('ai.liveCallNext');
  },
};
