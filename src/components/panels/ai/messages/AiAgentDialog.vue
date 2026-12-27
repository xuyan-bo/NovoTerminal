<template>
  <el-dialog :model-value="agentOpen" @update:model-value="$emit('update:agentOpen', $event)" width="880px" top="7vh" class="ai-agent" append-to-body>
    <template #header>
      <div class="ag-head">
        <span class="ag-ico"><svg-icon name="agent" :size="14" /></span>
        <span class="ag-title">{{ $t('ai.agentTitle') }}</span>
        <span class="ag-state" :class="'is-' + (agentView ? agentView.state : 'done')">
          {{ agentStateText(agentView || {}) }}
        </span>
        <span class="ag-stat mono">
          {{ $t('ai.agentSteps', { n: (agentView && agentView.steps) || 0 }) }}<template v-if="agentView && agentView.ms"> · {{ fmtMs(agentView.ms) }}</template>
        </span>
      </div>
    </template>
    <div v-if="agentView" class="ag-body">
      <!-- 上半：主助手交给它的任务原文 -->
      <div class="ag-sec">{{ $t('ai.agentPromptTitle') }}</div>
      <div class="ag-prompt">{{ agentView.task }}</div>
      <!-- 中段：子代理自己的过程流，和主对话一样按「思考 / 正文 / 命令」铺开，不加外层包裹 -->
      <div class="ag-sec">{{ $t('ai.agentProcessTitle') }}</div>
      <div ref="agLogEl" class="ag-stream" @scroll.passive="onAgentScroll">
        <template v-for="(e, ei) in agentView.entries || []" :key="ei">
          <!-- 思考：仍在生成时展开，收尾自动折叠成一行，点开再看 -->
          <div v-if="e.k === 'think'" class="act" :class="e.running ? 'is-think is-live' : 'is-think'">
            <button type="button" class="act-head" @click="$emit('toggle', e)">
              <el-icon class="a-ico"><MagicStick /></el-icon>
              <span class="a-title">{{ $t(e.running ? 'ai.thinkRunning' : 'ai.thinkDone') }}</span>
              <span class="a-stat mono">{{ agentThinkStat(e) }}</span>
              <el-icon class="a-caret"><ArrowDown v-if="e.open" /><ArrowRight v-else /></el-icon>
            </button>
            <div class="fold" :class="{ 'is-open': e.open }">
              <div class="fold-inner">
                <div class="act-detail"><div class="think-text mono" :class="{ typing: e.running }">{{ e.text }}</div></div>
              </div>
            </div>
          </div>
          <div v-else-if="e.k === 'say'" class="ag-say"><ai-markdown :text="e.text" /></div>
          <!-- 步骤：复用外层的 .act 折叠结构，完成即收起成一行，点开看输出 -->
          <div v-else class="act" :class="agentActClass(e)">
            <button type="button" class="act-head" @click="$emit('toggle', e)">
              <svg-icon v-if="!isElementIcon(stepIcon(e))" class="a-ico" :name="stepIcon(e)" :size="12" />
              <el-icon v-else class="a-ico"><component :is="stepIcon(e)" /></el-icon>
              <span class="a-title"><span class="a-obj mono">{{ e.label || toolName(e.tool) }}</span></span>
              <span class="a-stat mono">{{ agentStepStat(e) }}</span>
              <el-icon class="a-caret"><ArrowDown v-if="e.open" /><ArrowRight v-else /></el-icon>
            </button>
            <div class="fold" :class="{ 'is-open': e.open }">
              <div class="fold-inner">
                <div class="act-detail">
                  <div v-if="e.out" class="cmd-out mono">{{ e.out }}</div>
                  <div v-else-if="e.state !== 'running'" class="step-note">{{ $t('ai.agentNoOutput') }}</div>
                </div>
              </div>
            </div>
          </div>
        </template>
        <div v-if="!(agentView.entries || []).length" class="ag-empty">{{ $t('ai.agentNoSteps') }}</div>
        <div v-if="agentView.state === 'running'" class="ag-live">
          <el-icon class="is-loading"><Loading /></el-icon>
          <span>{{ $t('ai.agentRunning') }}</span>
        </div>
      </div>
      <!-- 结论区高度固定：没出来先占位，出来时淡入，弹窗不会突然长高 -->
      <div class="ag-sec">{{ $t('ai.agentSummaryTitle') }}</div>
      <div class="ag-sum">
        <div v-if="agentView.summary" class="ag-sum-text"><ai-markdown :text="agentView.summary" /></div>
        <div v-else class="ag-sum-wait">
          {{ $t(agentView.state === 'running' ? 'ai.agentSummaryWait' : 'ai.agentEmptySummary') }}
        </div>
      </div>
    </div>
    <template #footer>
      <div class="hist-foot">
        <el-button @click="$emit('update:agentOpen', false)">{{ $t('ai.histClose') }}</el-button>
      </div>
    </template>
  </el-dialog>
</template>

<script>
import AiMarkdown from '@/src/components/common/AiMarkdown.vue';
import { isElementIcon } from '@/src/lib/icons';
import { toolDisplay } from '@/src/lib/ai/aiToolDisplay';
import { fmtS } from '@/src/lib/ai/aiSession';
import { nodeStat, toolName, elapsed } from '@/src/components/panels/ai/messages/presentation';

export default {
  components: { AiMarkdown },
  props: { agentOpen: Boolean, agentView: Object, tickNow: Number },
  emits: ['update:agentOpen', 'toggle'],
  data() {
    return { agFollow: true };
  },
  created() {
    this._agThinkPending = false;
  },
  watch: {
    agentOpen(open) {
      if (!open) return;
      this.agFollow = this.agentView?.state === 'running';
      this.followOutput();
      if (this.agFollow) this.scrollAgentThink();
    },
  },
  methods: {
    isElementIcon, toolName, nodeStat, elapsed,
    followOutput() {
      if (this.agFollow) this.scrollAgentLog();
    },
    /** 子代理卡片的状态文字：运行中 / 已交回结论 / 已停止 / 失败。 */
    agentStateText(node) {
      if (node.state === 'running') return this.$t('ai.agentRunning');
      if (node.state === 'canceled') return this.$t('ai.agentCanceled');
      if (node.state === 'failed') return this.$t('ai.agentFailed');
      return this.$t('ai.agentDone');
    },

    /** 子代理步骤耗时：模板只能取实例成员，模块里的 fmtS 要包一层 */
    fmtMs(ms) {
      return fmtS(ms);
    },

    /** 步骤行沿用外层过程块的状态类名：运行中、完成、失败 */
    agentActClass(entry) {
      if (entry.state === 'running') return 'is-live';
      return entry.failed ? 'is-deny' : 'is-ok';
    },

    /** 步骤右侧统计复用命令卡那套口径（耗时、退出码、失败） */
    agentStepStat(entry) {
      return this.nodeStat({
        nk: 'cmd',
        state: entry.state === 'running' ? 'running' : (entry.failed ? 'failed' : 'done'),
        exitCode: entry.exitCode,
        ms: entry.elapsed,
      });
    },

    /** 思考行右侧：生成中显示计时，结束后显示耗时 */
    agentThinkStat(entry) {
      return this.nodeStat({ nk: 'think', running: !!entry.running, startedAt: entry.startedAt, ms: entry.ms });
    },

    /** 过程流是否贴底：滚轮往上翻就停止跟随，避免一边看一边被拽回去 */
    onAgentScroll(ev) {
      const el = ev.target;
      if (!el) return;
      this.agFollow = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    },

    /** 子代理过程流跟着最新内容滚：运行中打开弹窗也不用一直手动往下拖 */
    scrollAgentLog() {
      this.$nextTick(() => {
        const el = this.$refs.agLogEl;
        if (el) el.scrollTop = el.scrollHeight;
      });
    },

    /** 子代理思考块有最大高度，流式输出超出后自动滚到末尾，和主对话的思考块一致 */
    scrollAgentThink() {
      if (this._agThinkPending) return;
      this._agThinkPending = true;
      this.$nextTick(() => {
        this._agThinkPending = false;
        const root = this.$refs.agLogEl;
        if (!root || !root.querySelector) return;
        const el = root.querySelector('.think-text.typing');
        if (el) el.scrollTop = el.scrollHeight;
      });
    },

    /** 子代理步骤的图标沿用过程行那一套，缺省用搜索图标。 */
    stepIcon(step) {
      return toolDisplay(step?.tool)?.icon || 'Search';
    },
  },
};
</script>

<style scoped src="@/src/components/panels/ai/messages/activity.css"></style>
<style scoped>
.mono { font-family: var(--font-mono); }
/* 子代理弹窗：任务、逐步动作、交回的结论三段，运行中点开也跟着刷新 */
.ag-head { display: flex; align-items: center; gap: 8px; }
.ag-ico {
  display: inline-flex; align-items: center; justify-content: center;
  width: 22px; height: 22px; flex: none;
  border-radius: 6px;
  background: color-mix(in srgb, var(--accent) 16%, transparent);
  color: var(--accent);
}
.ag-title { font-size: calc(13px * var(--fs-scale)); font-weight: 600; color: var(--text); }
.ag-state {
  padding: 0 6px;
  border: 1px solid var(--border); border-radius: 999px;
  background: var(--bg-app);
  font-size: calc(10px * var(--fs-scale)); color: var(--text-3);
}
.ag-state.is-running { border-color: color-mix(in srgb, var(--accent) 40%, var(--border)); color: var(--accent); }
.ag-state.is-done { color: var(--success); }
.ag-stat { margin-left: auto; font-size: calc(10px * var(--fs-scale)); color: var(--text-3); }
.ag-body { display: flex; flex-direction: column; gap: 6px; height: min(74vh, 700px); }
.ag-sec { flex: none; font-size: calc(11px * var(--fs-scale)); font-weight: 600; color: var(--text-3); }
.ag-prompt {
  flex: none; height: 120px; overflow: auto;
  padding: 8px 10px;
  border: 1px solid var(--border); border-radius: 7px;
  background: color-mix(in srgb, var(--bg-panel) 70%, transparent);
  font-size: calc(12px * var(--fs-scale)); color: var(--text-2);
  line-height: 1.7; white-space: pre-wrap;
}
/* 过程流：固定占满中间剩余高度，内容再长也在内部滚，弹窗本身不跳 */
.ag-stream {
  flex: 1 1 auto; min-height: 0; overflow: auto;
  padding: 2px 2px 2px 0;
  display: flex; flex-direction: column; gap: 2px;
}
/* 与主对话 .turn-body 一致：过程条目不能被 flex 压缩，否则展开的思考块会被压成只剩标题 */
.ag-stream > * { flex: none; }
.ag-say {
  padding: 1px 2px;
  font-size: calc(12px * var(--fs-scale));
  color: var(--text-2);
  line-height: 1.7;
  animation: card-row-in 0.18s ease both;
}
/* 复用外层 .act：折叠体、箭头、输出块都走同一套样式，这里只压掉外层留的左边距 */
.ag-stream .act { animation: none; }
.ag-stream .act-head { padding-left: 0; }
.ag-stream .act-detail { margin: 1px 0 3px 20px; }
.ag-stream .cmd-out { max-height: 200px; }
.ag-stream .think-text { max-height: 220px; }
.ag-empty { font-size: calc(11px * var(--fs-scale)); color: var(--text-3); }
.ag-live {
  display: flex; align-items: center; gap: 6px;
  padding-left: 2px;
  font-size: calc(11px * var(--fs-scale)); color: var(--accent);
}
.ag-sum {
  flex: none; height: 168px; overflow: auto;
  padding: 8px 10px;
  border: 1px solid var(--border); border-radius: 7px;
  background: var(--bg-app);
  font-size: calc(12px * var(--fs-scale)); color: var(--text-2);
  line-height: 1.75;
}
/* 结论出现时淡入，而不是「啪」地插进来 */
.ag-sum-text { animation: card-row-in 0.28s ease both; }
.ag-sum-wait { color: var(--text-3); font-size: calc(11px * var(--fs-scale)); }
@keyframes card-row-in {
  from { opacity: 0; transform: translateY(2px); }
  to { opacity: 1; transform: none; }
}
</style>
