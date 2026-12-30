<template>
  <div class="ai-item" :data-row-key="row.key">
    <template v-if="row.kind === 'user' || row.kind === 'steer'">
      <div v-if="row.editing" class="msg-edit">
        <el-input
          :model-value="row.editText" @update:model-value="$emit('editText', $event)"
          type="textarea"
          :autosize="{ minRows: 2, maxRows: 12 }"
          :maxlength="8000"
          resize="none"
          class="msg-edit-input"
          @keydown.enter.exact.prevent="$emit('submitEdit', row)"
          @keydown.esc.prevent="$emit('cancelEdit', row)"
        />
        <div class="msg-edit-foot">
          <span class="msg-edit-note">{{ $t('ai.editHint') }}</span>
          <el-button size="small" @click="$emit('cancelEdit', row)">{{ $t('msg.cancel') }}</el-button>
          <el-button type="primary" size="small" :disabled="!String(row.editText || '').trim()" @click="$emit('submitEdit', row)">
            {{ $t('ai.editSend') }}
          </el-button>
        </div>
      </div>
      <!-- 插话也是用户消息：气泡、复制与编辑入口和普通提问保持一致，只多一行排队说明 -->
      <template v-else-if="row.kind === 'steer'">
        <div class="msg-user">{{ row.text }}<span v-if="steerNote(row)" class="steer-wait">{{ steerNote(row) }}</span>
          <div v-if="row.attachments && row.attachments.length" class="msg-atts is-steer">
            <span v-for="a in row.attachments" :key="a.id || a.name" class="steer-att">
              <el-icon><Paperclip /></el-icon>{{ a.name }}
            </span>
          </div>
        </div>
      </template>
      <template v-else>
        <div v-if="row.text" class="msg-user" :class="{ 'is-failed': row.failed }">{{ row.text }}</div>
        <div v-if="row.attachments && row.attachments.length" class="msg-atts">
          <div
            v-for="a in row.attachments"
            :key="a.id || a.name"
            class="att-chip"
            :class="{ 'is-image': a.kind === 'image' }"
            :title="a.kind === 'image' ? $t('ai.attPreview') : $t('ai.attOpen')"
            @click="a.kind !== 'image' && $emit('openAttachment', a)"
          >
            <el-image
              v-if="a.kind === 'image'"
              class="att-thumb"
              :src="a.preview"
              fit="cover"
              @click.stop="$emit('showImageViewer', a)"
            />
            <template v-else>
              <el-icon class="att-file"><Document /></el-icon>
              <span class="att-name">{{ a.name }}</span>
            </template>
          </div>
        </div>
      </template>
      <div v-if="!row.editing && (row.id || row.at)" class="msg-tools">
        <span v-if="row.at" class="msg-time mono">{{ fmtTime(row.at) }}</span>
        <button type="button" class="msg-tool" :title="$t('ai.copyMsg')" @click="$emit('copyMessage', row)">
          <el-icon><DocumentCopy /></el-icon>
        </button>
        <button type="button" class="msg-tool" :title="$t('ai.editMsg')" :disabled="!canEdit(row)" @click="$emit('startEdit', row)">
          <el-icon><EditPen /></el-icon>
        </button>
      </div>
    </template>
    <div v-else-if="row.kind === 'note'" class="step-note is-center">{{ row.text }}</div>
    <!-- 一次提问不再是一座卡片：思考/命令按正文打断成若干过程段，正文始终留在时间线上 -->
    <div v-else class="turn">
      <template v-for="seg in segments(row)" :key="seg.k">
        <div v-if="seg.t === 'say'" class="answer" :class="{ 'is-mid': !seg.tail }">
          <ai-markdown :text="seg.node.text" :cursor="!!seg.node.typing && !!seg.node.text" />
        </div>
        <div v-else-if="seg.t === 'zip'" class="zip-line mono">
          <el-icon><Scissor /></el-icon>{{ $t('ai.zipLine', { moved: seg.node.moved, from: fmtTok(seg.node.from), to: fmtTok(seg.node.to) }) }}
        </div>
        <AiTodoCard v-else-if="seg.t === 'todo'" :todos="seg.node.todos" :running="running" />
        <!-- 子代理入口：只留一行「机器人 + 探查 Agent | 任务」，步骤与结论点开弹窗再看，时间线不被刷满 -->
        <button
          v-else-if="seg.t === 'agent'"
          type="button"
          class="agent-row"
          :class="'is-' + (seg.node.state || 'running')"
          :title="$t('ai.agentOpen')"
          @click="$emit('openAgent', seg.node)"
        >
          <svg-icon class="agent-ico" name="agent" :size="13" />
          <span class="agent-name">{{ $t('ai.agentTitle') }}</span>
          <span class="agent-sep">|</span>
          <span class="agent-task" :title="seg.node.task">{{ agentRowText(seg.node) }}</span>
          <el-icon v-if="['queued', 'running'].includes(seg.node.state)" class="is-loading agent-spin"><Loading /></el-icon>
          <el-icon class="agent-arrow"><ArrowRight /></el-icon>
        </button>
        <div v-else class="blk" :class="blkLive(row, seg) ? 'is-live' : 'is-done'">
          <button type="button" class="turn-head" @click="$emit('toggleBlock', seg.k, !blkOpen(row, seg))">
            <el-icon class="h-ico" :class="{ 'is-loading': blkLive(row, seg) }"><Loading v-if="blkLive(row, seg)" /><CircleCheck v-else /></el-icon>
            <span class="h-title">{{ $t(blkLive(row, seg) ? 'ai.turnRunning' : 'ai.turnDone') }}</span>
            <span class="h-stat mono">{{ blkStat(seg) }}</span>
            <span class="h-count">{{ blkCount(seg) }}</span>
            <el-icon class="h-caret"><ArrowDown v-if="blkOpen(row, seg)" /><ArrowRight v-else /></el-icon>
          </button>
          <!-- 折叠体不用 v-show：收起时走高度与透明度过渡，过程段不会「啪」地消失 -->
          <div class="fold" :class="{ 'is-open': blkOpen(row, seg) }">
            <div class="fold-inner">
              <div class="turn-body" :data-live="blkLive(row, seg) ? '1' : ''" :style="capStyle">
                <div v-for="n in seg.nodes" :key="n.key" class="act" :class="actClass(n)">
                  <button type="button" class="act-head" :aria-expanded="Boolean(n.open)" @click="$emit('toggleNode', n)">
                    <svg-icon v-if="!isElementIcon(nodeIcon(n))" class="a-ico" :name="nodeIcon(n)" :size="12" />
                    <el-icon v-else class="a-ico"><component :is="nodeIcon(n)" /></el-icon>
                    <span class="a-title" :class="{ mono: n.nk === 'ask' }">{{ nodeTitle(n) }}<span v-if="n.nk === 'cmd' && n.command" class="a-obj mono">{{ n.command }}</span></span>
                    <span
                      v-if="n.hosts && n.hosts.length"
                      class="a-hosts mono"
                      :title="n.hosts.map((h) => h.assetName || h.host).join('、')"
                    >{{ hostsTagText(n.hosts) }}</span>
                    <span class="a-stat mono">{{ nodeStat(n) }}</span>
                    <el-icon class="a-caret"><ArrowDown v-if="n.open" /><ArrowRight v-else /></el-icon>
                  </button>
                  <div class="fold" :class="{ 'is-open': n.open }">
                    <div class="fold-inner">
                      <div class="act-detail">
                        <div v-if="n.nk === 'think'" class="think-text mono" :class="{ typing: n.running }" :data-think-key="n.key" :style="capStyle">{{ n.text }}</div>
                        <template v-else>
                          <div v-if="n.nk !== 'choice'" class="cmd-line mono">{{ n.nk === 'ask' ? n.command : n.command || toolName(n.name) }}</div>
                          <div v-if="n.hosts && n.hosts.length > 1" class="host-rows">
                            <div v-for="h in n.hosts" :key="h.host + (h.sessionId || '')" class="host-row">
                              <span class="h-dot" :class="h.state"></span>
                              <span class="h-name mono">{{ h.assetName || h.host }}</span>
                              <span class="h-stat mono">{{ hostStateText(h) }}</span>
                            </div>
                          </div>
                          <div v-if="n.nk === 'cmd' && n.auto" class="step-note">{{ $t('ai.autoRanNote') }}</div>
                          <div v-if="n.reason" class="step-note">{{ n.reason }}</div>
                          <div v-if="n.nk === 'cmd' && n.progress" class="xfer">
                            <div class="xfer-bar"><div class="xfer-fill" :style="{ width: xferPct(n) + '%' }"></div></div>
                            <div class="xfer-note mono">{{ xferNote(n) }}</div>
                          </div>
                          <ul v-if="n.rows && n.rows.length" class="ops-results">
                            <li v-for="(result, resultIndex) in n.rows" :key="resultIndex" class="ops-result">
                              <el-icon class="ops-state" :class="result.state" aria-hidden="true">
                                <component :is="resultStateIcon(result.state)" />
                              </el-icon>
                              <span class="ops-subject">
                                <span>{{ resultLabel(result.label) }}</span>
                                <span v-if="result.target" class="ops-target">{{ result.target }}</span>
                              </span>
                              <span class="ops-state-text">{{ $t('ai.opsState.' + result.state) }}</span>
                              <span v-if="result.detail" class="ops-detail">{{ result.detail }}</span>
                            </li>
                          </ul>
                          <details v-if="n.rows && n.rows.length && n.output" class="ops-raw">
                            <summary>{{ $t('ai.opsRaw') }}</summary>
                            <div class="cmd-out mono" :data-out-key="n.key" :style="capStyle">{{ n.output }}</div>
                          </details>
                          <div v-else-if="n.nk === 'cmd' && n.output" class="cmd-out mono" :data-out-key="n.key" :style="capStyle">{{ n.output }}</div>
                          <div v-if="n.nk === 'choice'" class="choice-list">
                            <div class="choice-q">{{ n.question }}</div>
                            <div
                              v-for="(o, i) in n.options"
                              :key="o"
                              class="choice is-static"
                              :class="{ 'is-picked': n.picked === o, 'is-dim': !!n.picked && n.picked !== o }"
                            >
                              <span class="k">{{ i + 1 }}</span>{{ o }}
                            </div>
                            <div v-if="n.picked && !n.options.includes(n.picked)" class="choice-custom mono">
                              {{ $t('ai.choiceCustom') }}{{ n.picked }}
                            </div>
                          </div>
                        </template>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </template>
      <div v-if="rowLiveText(row)" class="turn-live">
        <span class="dots"><b></b><b></b><b></b></span>
        <span class="txt">{{ rowLiveText(row) }}</span>
        <span v-if="row.live && tickNow - row.liveStart > LIVE_TIMER_MS" class="lbl mono">{{ elapsed(row.liveStart) }}</span>
      </div>
      <div v-if="row.truncated" class="turn-truncated">
        <el-icon><WarningFilled /></el-icon>{{ $t(row.clipped ? 'ai.clippedTip' : 'ai.truncatedTip') }}
      </div>
      <div v-if="turnFoot(row)" class="turn-usage mono">{{ turnFoot(row) }}</div>
    </div>
  </div>
</template>

<script>
import AiMarkdown from '@/src/components/common/AiMarkdown.vue';
import AiTodoCard from '@/src/components/panels/ai/messages/AiTodoCard.vue';
import { t } from '@/src/i18n';
import { isElementIcon } from '@/src/lib/icons';
import { toolDisplay, actClass, nodeIcon, resultStateIcon, xferPct } from '@/src/lib/ai/aiToolDisplay';
import { fmtS, fmtK, fmtBytes, splitSegments, isBadStep } from '@/src/lib/ai/aiSession';
import { toolName, nodeStat, elapsed, fmtTime } from '@/src/components/panels/ai/messages/presentation';

/** 占位行先显示 3 秒再出秒表：几百毫秒就结束的请求跳着读数反而显得慢。 */
const LIVE_TIMER_MS = 3000;
export default {
  components: { AiMarkdown, AiTodoCard },
  props: { row: { type: Object, required: true }, tickNow: Number, running: Boolean, capStyle: Object },
  emits: ['submitEdit', 'cancelEdit', 'openAttachment', 'showImageViewer', 'copyMessage', 'startEdit', 'openAgent', 'toggleNode', 'editText', 'toggleBlock'],
  data() {
    return { LIVE_TIMER_MS };
  },
  methods: {
    isElementIcon, actClass, nodeIcon, nodeStat, elapsed, toolName, fmtTime,
    fmtTok: fmtK,
    rowLiveText(row) {
      if (row.live) return row.live;
      if (!row.running) return '';
      // 「在长」按最近 600ms 内有没有新分片算：模型停下来规划工具调用时，占位动画就该补上来
      const fresh = (n) => this.tickNow - (n.lastAt || 0) < 600;
      const streaming = (row.nodes || []).some((n) => (n.nk === 'say' && n.typing && n.text && fresh(n))
        || (n.nk === 'think' && n.running && fresh(n))
        || (n.nk === 'cmd' && ['queued', 'running'].includes(n.state))
        || (n.nk === 'agent' && n.state === 'running'));
      return streaming ? '' : this.$t('ai.liveIdle');
    },

    segments(turn) {
      return splitSegments(turn);
    },
    /** 只有还在进行中的末段算「live」：正文一出现或整轮结束，上一段过程就自动收起。 */
    blkLive(turn, seg) {
      return turn.running && !!seg.tail;
    },
    blkOpen(turn, seg) {
      const st = turn.blk[seg.k];
      return st == null ? this.blkLive(turn, seg) || seg.nodes.some((node) => node.rows?.length) : !!st;
    },
    blkStat(seg) {
      // 段内耗时只累计思考与命令本身，网络等待不计；没有可计的时间就不显示
      let ms = 0;
      for (const n of seg.nodes) {
        // startedAt 缺省时按「没有可计时间」处理，绝不能拿 0 去减 tickNow（会算出纪元级耗时）
        if (n.nk === 'think') ms += n.running ? Math.max(0, this.tickNow - (n.startedAt || this.tickNow)) : n.ms || 0;
        else if (n.nk === 'cmd') ms += n.ms || 0;
      }
      return ms > 0 ? fmtS(ms) : '';
    },
    blkCount(seg) {
      const parts = [];
      if (seg.nodes.length) parts.push(this.$t('ai.turnSteps', { n: seg.nodes.length }));
      const cmds = seg.nodes.filter((n) => n.nk === 'cmd').length;
      if (cmds) parts.push(this.$t('ai.turnCmds', { n: cmds }));
      const bad = seg.nodes.filter(isBadStep).length;
      if (bad) parts.push(this.$t('ai.turnFailed', { n: bad }));
      return parts.join(' · ');
    },
    turnFoot(turn) {
      const parts = [];
      if (turn.label) parts.push(turn.label);
      if (turn.ms != null) parts.push(fmtS(turn.ms));
      const u = turn.usage;
      if (u && (u.promptTokens || u.completionTokens)) {
        parts.push(this.$t('ai.turnUsage', { in: fmtK(u.promptTokens), out: fmtK(u.completionTokens) }));
      }
      return parts.join(' · ');
    },
    resultStateIcon,
    resultLabel(label) {
      if (toolDisplay(label)) return this.toolName(label);
      const gap = label.indexOf(' ');
      const type = gap > 0 ? label.slice(0, gap) : '';
      return ['exists', 'sha256', 'size', 'mode', 'contains', 'service'].includes(type)
        ? this.$t('ai.opsCheck.' + type) + label.slice(gap) : label;
    },
    nodeTitle(node) {
      if (node.nk === 'think') return this.$t(node.running ? 'ai.thinkRunning' : 'ai.thinkDone');
      if (node.nk === 'cmd') {
        // 标题只说这步在干嘛；对象（命令/路径/搜索词）由模板拆进 .a-obj 等宽字体。
        // 中文标签不能用 mono：等宽字体的中文字形在行盒里偏高 1-2px，会让左侧图标看着不居中
        return this.toolName(node.name);
      }
      const cmd = node.command || node.name;
      if (node.nk === 'ask') {
        if (!node.decided) return this.$t('ai.askTitle', { cmd });
        if (node.decided === 'allow') return this.$t('ai.askAllowed', { cmd });
        if (node.decided === 'always') return this.$t('ai.askAlways', { cmd });
        if (node.decided === 'deny') return this.$t('ai.askDenied', { cmd });
        return this.$t('ai.askTimeout', { cmd });
      }
      // 等待时问题在卡片正文里，标题只标状态，否则长问题会被头部裁成半句话
      if (node.state === 'waiting') return this.$t('ai.choiceAsk');
      return node.picked ? this.$t('ai.choicePicked') : this.$t('ai.choiceSkipped');
    },
    xferPct,
    xferNote(node) {
      const p = node.progress;
      if (!p) return '';
      const parts = [];
      if (p.total > 0) parts.push(this.$t('ai.xferFiles', { done: p.done, total: p.total }));
      if (p.bytes > 0) parts.push(fmtBytes(p.bytes) + (p.totalBytes > 0 ? ' / ' + fmtBytes(p.totalBytes) : ''));
      if (p.name) parts.push(p.name);
      return parts.join(' · ');
    },
    hostStateText(h) {
      if (h.state === 'stopped') return t('ai.stateStopped');
      if (h.state === 'failed') return t('ai.hostFailed');
      if (h.state === 'denied') return t('ai.decided.deny');
      // 超时转后台的那台还没结束：既不是成功也没有退出码，别让它显示成「完成」
      if (h.state === 'unknown') return t('ai.stateUnknown');
      if (h.state === 'background') return t('ai.stateBackground');
      // 还没有退出码（执行中占位、或连接失败没走到命令）时不编造 exit ?
      if (h.exitCode == null) return h.state === 'done' ? '' : t('ai.stateRunning');
      return 'exit ' + h.exitCode;
    },

    /** 命令卡头部的目标标签：逐台拆条后写资产名；聚合卡超过 3 台折叠成「N 台」 */
    hostsTagText(hosts) {
      if (hosts.length > 3) return t('ai.hostsTag', { n: hosts.length });
      return hosts.map((h) => h.assetName || h.host).join('、');
    },
    steerNote(row) {
      if (row.kind !== 'steer') return '';
      if (row.state === 'queued') return this.$t('ai.steerWait');
      return row.state === 'dropped' ? this.$t('ai.steerDropped') : '';
    },

    /** 只有落进记录的那条消息才能回退：排队中/已被丢弃的插话在记录里没有对应行。 */
    canEdit(row) {
      return !this.running && (row.kind !== 'steer' || row.state === 'injected');
    },

    /** 入口行右侧：跑着时实时报它在做什么，结束后报状态 */
    agentRowText(node) {
      if (node.state === 'running') {
        const steps = (node.entries || []).filter((e) => e.k === 'step');
        const cur = steps[steps.length - 1];
        if (!cur) return node.task || this.$t('ai.agentRunning');
        // 正在跑这一步就报命令原文；这步跑完、还没发下一条时报「正在规划下一步」
        return cur.state === 'running'
          ? (cur.label || this.toolName(cur.tool))
          : this.$t('ai.agentPlanning');
      }
      if (node.state === 'failed') return this.$t('ai.agentFailed');
      if (node.state === 'canceled') return this.$t('ai.agentCanceled');
      return this.$t('ai.agentFinished');
    },

  },
};
</script>

<style scoped src="@/src/components/panels/ai/messages/activity.css"></style>
<style scoped src="@/src/components/panels/ai/composer/attachments.css"></style>
<style scoped>
.mono { font-family: var(--font-mono); }
.ai-item { font-size: calc(13px * var(--fs-scale)); flex: none; }
/* 切回工作台时只排版视口附近的消息，离屏行保留上次测得的高度。 */
.is-workspace .ai-item {
  content-visibility: auto;
  contain-intrinsic-block-size: auto 96px;
  scroll-margin-top: 8px;
}
.msg-user {
  margin-left: auto;
  width: fit-content;
  max-width: 76%;
  background: color-mix(in srgb, var(--accent) 12%, var(--bg-elevated-solid));
  border: 1px solid color-mix(in srgb, var(--accent) 24%, var(--border));
  color: var(--text);
  border-radius: var(--r-sm);
  padding: 9px 13px;
  line-height: 1.7;
  white-space: pre-wrap;
  word-break: break-word;
}
/* 发送失败的消息留在原位，用描边标出来：文字不能因为一次失败就消失 */
.msg-user.is-failed {
  background: color-mix(in srgb, var(--danger) 10%, transparent);
  border-color: color-mix(in srgb, var(--danger) 50%, transparent);
}
.msg-tools {
  display: flex; align-items: center; gap: 2px; width: fit-content;
  margin: 3px 2px 0 auto; opacity: 0; transition: opacity var(--dur-1) var(--ease);
}
.ai-item:hover .msg-tools { opacity: 1; }
.msg-time { font-size: calc(11px * var(--fs-scale)); color: var(--text-3); margin-right: 3px; font-family: var(--font-mono); }
.msg-tool {
  display: inline-flex; align-items: center; justify-content: center;
  width: 22px; height: 20px; padding: 0; border: none; border-radius: var(--r-ctl);
  background: none; color: var(--text-3); font-size: calc(12px * var(--fs-scale)); cursor: pointer;
}
.msg-tool:hover:not(:disabled) { background: var(--bg-hover); color: var(--text); }
.msg-tool:disabled { opacity: 0.4; cursor: not-allowed; }
.msg-edit { width: fit-content; max-width: 76%; min-width: 260px; margin-left: auto; }
.msg-edit-input { width: 100%; }
.msg-edit-input :deep(.el-textarea__inner) {
  background: var(--bg-elevated); border: 1px solid color-mix(in srgb, var(--border) 85%, transparent); border-radius: var(--r-panel);
  color: var(--text); font-family: inherit; font-size: calc(13px * var(--fs-scale)); line-height: 1.7;
  padding: 7px 10px; box-shadow: none; resize: none;
}
.msg-edit-input :deep(.el-textarea__inner:focus) { border-color: color-mix(in srgb, var(--accent) 55%, var(--border)); }
.msg-edit-foot { display: flex; align-items: center; gap: 8px; margin-top: 6px; }
.msg-edit-note { flex: 1; min-width: 0; font-size: calc(11px * var(--fs-scale)); color: var(--text-3); line-height: 1.5; }
.msg-edit-foot .el-button + .el-button { margin-left: 0; }
.msg-atts {
  display: flex; gap: 5px; flex-wrap: wrap; justify-content: flex-end;
  margin-left: auto; width: fit-content; max-width: 76%; margin-top: 6px;
}
.msg-atts .att-chip.is-image { cursor: zoom-in; }
.steer-wait { display: inline-block; margin-left: 6px; font-size: calc(11px * var(--fs-scale)); }
.msg-atts.is-steer { display: flex; margin-top: 4px; }
.steer-att { display: inline-flex; align-items: center; gap: 3px; max-width: 180px; font-size: calc(11px * var(--fs-scale)); color: var(--text-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.steer-att .el-icon { flex: none; }
/* 一次提问 = 一个逻辑回合，但视觉上不是一座卡片：正文平铺在时间线上，过程按段折叠并缩进在左侧细线里 */
.turn {
  display: flex; flex-direction: column; gap: 5px;
}
.blk { display: flex; flex-direction: column; }
/* 过程段收成一行：常态是灰字 + 右侧时长/命令数，悬停才浮一块浅底，展开后是缩进在左细线里的步骤清单 */
.turn-head {
  display: flex; align-items: center; gap: 8px; width: 100%; height: 28px; padding: 0 8px 0 6px;
  border: none; border-radius: var(--r-ctl); background: none;
  color: var(--text-2); cursor: pointer; font-size: calc(12.5px * var(--fs-scale)); text-align: left;
  transition: background var(--dur-1) var(--ease), color var(--dur-1) var(--ease);
}
.turn-head:hover { background: var(--bg-hover); color: var(--text); }
.turn-head .h-ico { font-size: calc(12px * var(--fs-scale)); color: var(--text-3); flex: none; }
.blk.is-live .h-ico { color: var(--accent); }
.blk.is-done .h-ico { color: var(--success); }
.h-title { font-weight: 500; color: var(--text-2); white-space: nowrap; }
.blk.is-done .h-title { color: var(--text-3); font-weight: 400; }
.h-stat { margin-left: auto; color: var(--text-3); white-space: nowrap; }
.h-count { color: var(--text-3); font-size: calc(11px * var(--fs-scale)); white-space: nowrap; }
.h-caret { font-size: calc(11px * var(--fs-scale)); color: var(--text-3); flex: none; }
.turn-body {
  margin: 2px 0 0 5px; padding: 2px 0 2px 12px; border-left: 1px solid var(--border);
  display: flex; flex-direction: column; gap: 2px; overflow-y: auto;
}
.turn-body > * { flex: none; }
.zip-line {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 3px 0;
  font-size: calc(11px * var(--fs-scale));
  color: var(--text-3);
}
.zip-line .el-icon { font-size: calc(12px * var(--fs-scale)); color: var(--accent); }
/* 子代理入口：一行「机器人 + 探查 Agent | 任务 ›」，细节都收进弹窗，时间线保持清爽 */
.agent-row {
  display: flex; align-items: center; gap: 7px;
  width: 100%; margin: 2px 0 5px; padding: 5px 8px;
  border: 1px solid transparent; border-radius: 7px;
  background: transparent;
  font-family: inherit;
  font-size: calc(12px * var(--fs-scale));
  color: inherit;
  text-align: left; cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease;
}
.agent-row:hover {
  background: color-mix(in srgb, var(--accent) 7%, transparent);
  border-color: color-mix(in srgb, var(--accent) 20%, var(--border));
}
.agent-row .agent-ico { flex: none; color: var(--text-2); }
.agent-row .agent-name { flex: none; font-weight: 600; color: var(--text); }
.agent-row .agent-sep { flex: none; color: color-mix(in srgb, var(--text-3) 70%, transparent); }
.agent-row .agent-task {
  flex: 1; min-width: 0;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  color: var(--text-3);
}
.agent-row .agent-spin { flex: none; font-size: calc(11px * var(--fs-scale)); color: var(--accent); }
.agent-row .agent-arrow { flex: none; font-size: calc(10px * var(--fs-scale)); color: var(--text-3); }
.agent-row.is-running .agent-ico { color: var(--accent); }
.agent-row.is-done .agent-ico { color: var(--success); }
.agent-row.is-failed .agent-ico { color: var(--danger); }
.agent-row.is-canceled .agent-ico { color: var(--text-3); }

.xfer { margin: 6px 0 2px; }
.xfer-bar {
  height: 4px; border-radius: var(--r-pill); overflow: hidden;
  background: color-mix(in srgb, var(--border) 85%, transparent);
}
.xfer-fill {
  height: 100%; border-radius: var(--r-pill); background: var(--accent);
  transition: width 0.3s ease;
}
.xfer-note {
  margin-top: 5px; font-size: calc(11px * var(--fs-scale));
  color: var(--text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.turn-live {
  display: flex; align-items: center; gap: 8px; padding: 3px 4px;
  font-size: calc(12px * var(--fs-scale)); color: var(--text-2);
}
.turn-live .dots { display: inline-flex; gap: 3px; }
.turn-live .dots b {
  width: 4px; height: 4px; border-radius: 50%; background: var(--accent);
  animation: ai-bounce 1.1s infinite ease-in-out;
}
.turn-live .dots b:nth-child(2) { animation-delay: 0.16s; }
.turn-live .dots b:nth-child(3) { animation-delay: 0.32s; }
.turn-live .lbl { color: var(--text-3); margin-left: auto; }
@keyframes ai-bounce { 0%, 70%, 100% { transform: translateY(0); opacity: 0.45; } 35% { transform: translateY(-4px); opacity: 1; } }
.turn-usage { font-size: calc(11px * var(--fs-scale)); color: var(--text-3); text-align: right; padding-top: 2px; }
/* 正文：无气泡无卡片，纯排版；字号行高由 .ai-item + markdown 样式共同决定 */
.answer { color: var(--text); font-size: calc(13px * var(--fs-scale)); line-height: 1.85; }
/* 被后续过程打断的正文只是过程交代，压成次要层级，让最后那段结论保持视觉主位 */
.answer.is-mid { color: var(--text-2); font-size: calc(12.5px * var(--fs-scale)); line-height: 1.75; }
.choice-list { display: flex; flex-direction: column; gap: 6px; margin-top: 6px; }
.choice {
  text-align: left; padding: 6px 9px; border-radius: var(--r-ctl); cursor: pointer; font-size: calc(12px * var(--fs-scale));
  border: 1px solid color-mix(in srgb, var(--border) 85%, transparent); background: var(--bg-elevated); color: var(--text);
}
.choice:hover:not(.is-static) { border-color: color-mix(in srgb, var(--accent) 55%, var(--border)); color: var(--accent); background: var(--accent-soft); }
.choice .k { color: var(--text-3); margin-right: 7px; font-family: var(--font-mono); }
.choice.is-picked { border-color: color-mix(in srgb, var(--accent) 55%, var(--border)); color: var(--accent); background: var(--accent-soft); cursor: default; }
.choice.is-dim { opacity: 0.45; cursor: default; }
.choice.is-static { cursor: default; }
.choice-q { font-size: calc(12px * var(--fs-scale)); color: var(--text-2); line-height: 1.6; }
.choice-other { display: flex; align-items: center; gap: 6px; }
.choice-other .el-input { flex: 1; min-width: 0; }
.choice-custom { font-size: calc(11px * var(--fs-scale)); color: var(--text-2); line-height: 1.6; word-break: break-all; }
.turn-truncated {
  display: flex; align-items: flex-start; gap: 5px; padding: 2px 4px;
  font-size: calc(11px * var(--fs-scale)); line-height: 1.6; color: var(--warning);
}
.turn-truncated .el-icon { font-size: calc(12px * var(--fs-scale)); margin-top: 2.5px; }
/* 命令卡头部的主机数徽标与逐台结果行 */
.a-hosts {
  flex: none;
  max-width: 150px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: calc(10px * var(--fs-scale));
  line-height: 16px;
  padding: 0 6px;
  border: 1px solid color-mix(in srgb, var(--border) 85%, transparent);
  border-radius: var(--r-pill);
  color: var(--text-2);
}
.host-rows { display: flex; flex-direction: column; gap: 3px; margin: 6px 0; }
.host-row { display: flex; align-items: center; gap: 7px; font-size: calc(11px * var(--fs-scale)); }
.h-dot { width: 7px; height: 7px; border-radius: 50%; flex: none; }
.h-dot.done { background: var(--success); }
.h-dot.failed { background: var(--danger); }
.h-dot.stopped { background: var(--warning); }
.h-dot.background { background: var(--accent); }
.ops-results { list-style: none; margin: 0; padding: 0; }
.ops-result {
  display: grid;
  grid-template-columns: 14px minmax(0, 1fr) auto;
  align-items: start;
  gap: 3px 8px;
  padding: 7px 0;
  border-bottom: 1px solid var(--border);
}
.ops-state { margin-top: 2px; color: var(--text-3); }
.ops-state.passed { color: var(--success); }
.ops-state.failed { color: var(--danger); }
.ops-state.unknown, .ops-state.stopped { color: var(--warning); }
.ops-state.running { color: var(--accent); }
.ops-subject, .ops-detail { min-width: 0; overflow-wrap: anywhere; }
.ops-target { display: block; color: var(--text-3); }
.ops-state-text { color: var(--text-2); white-space: nowrap; }
.ops-detail { grid-column: 2 / -1; color: var(--text-2); white-space: pre-wrap; }
.ops-raw { margin-top: 6px; color: var(--text-2); }
.ops-raw summary { cursor: pointer; }
.h-name { color: var(--text); }
.h-stat { margin-left: auto; color: var(--text-3); }
</style>
