<template>
  <div class="ai-input">
    <AiMessageQueue
      v-if="queued.length"
      :queued="queued"
      @attachments="$emit('showQueuedAttachments', $event)"
      @steer="$emit('steerQueued', $event)"
      @edit="$emit('editQueued', $event)"
      @remove="$emit('removeQueued', $event)"
    />
    <div
      class="ai-box"
      :class="{ 'is-focus': boxFocused, 'is-drag': dragOver }"
      @dragover.prevent="onDragOver"
      @dragleave="onDragLeave"
      @drop.prevent="onDrop"
    >
      <div
        class="ai-box-grip"
        :class="{ dragging: boxDragging }"
        :title="$t('ai.resizeTip')"
        @mousedown.prevent="startBoxResize"
      ><i></i></div>
      <div v-if="attachments.length" class="ai-atts">
        <div
          v-for="a in attachments"
          :key="a.id"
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
            <span class="att-size mono">{{ fmtSize(a.size) }}</span>
          </template>
          <button
            type="button"
            class="att-x"
            :class="{ 'is-corner': a.kind === 'image' }"
            :title="$t('ai.attRemove')"
            @click.stop="$emit('removeAttachment', a)"
          >
            <el-icon><Close /></el-icon>
          </button>
        </div>
      </div>
      <textarea
        ref="boxEl"
        v-model="draft"
        @input="$emit('scheduleDraft', $event)"
        class="ai-box-input"
        rows="4"
        :style="boxInputStyle"
        :disabled="workspaceLoading"
        :placeholder="$t(running ? 'ai.placeholderBusy' : 'ai.placeholder')"
        @focus="boxFocused = true"
        @blur="boxFocused = false; $emit('flushDraft')"
        @keydown="onKeydown"
        @paste="onPaste"
      ></textarea>
      <div class="ai-bar">
        <el-dropdown trigger="click" placement="top-start" :append-to="popupContainer" @command="$emit('plusCommand', $event)">
          <button
            type="button"
            class="bar-btn bar-icon"
            :disabled="picking || workspaceLoading"
          >
            <el-icon :class="{ 'is-loading': picking }"><Loading v-if="picking" /><Plus v-else /></el-icon>
          </button>
          <template #dropdown>
            <el-dropdown-menu class="ai-drop">
              <el-dropdown-item command="attach">
                <div class="drop-item">
                  <el-icon><Paperclip /></el-icon>
                  <span>{{ $t('ai.menuAttach') }}</span>
                </div>
              </el-dropdown-item>
              <el-dropdown-item v-if="workspace" command="sessions">
                <div class="drop-item">
                  <el-icon><Monitor /></el-icon>
                  <span>{{ $t('ai.menuPickAssets') }}</span>
                </div>
              </el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
        <el-dropdown
          trigger="click"
          placement="top-start"
          :append-to="popupContainer"
          :disabled="workspaceLoading"
          @command="$emit('setPermission', $event)"
        >
          <button type="button" class="bar-btn" :class="'perm-' + permission">
            <el-icon><component :is="permissionIcon" /></el-icon>{{ $t('ai.perm.' + permission) }}<el-icon class="bar-caret"><ArrowDown /></el-icon>
          </button>
          <template #dropdown>
          <el-dropdown-menu class="ai-drop">
            <el-dropdown-item v-for="p in permissions" :key="p.id" :command="p.id" :disabled="savingPermission">
              <div class="drop-item" :class="{ on: p.id === permission }">
                <el-icon><component :is="p.icon" /></el-icon>
                <span>{{ $t('ai.perm.' + p.id) }}</span>
                <el-tooltip :content="$t('ai.permDesc.' + p.id)" placement="right" :append-to="popupContainer">
                  <el-icon class="drop-info"><InfoFilled /></el-icon>
                </el-tooltip>
              </div>
            </el-dropdown-item>
          </el-dropdown-menu>
          </template>
        </el-dropdown>
        <div class="ai-bar-actions">
          <el-select
            :model-value="modelKey"
            :disabled="workspaceLoading"
            class="model-select"
            :class="{ 'is-open': modelOpen }"
            :placeholder="$t('ai.model')"
            placement="top"
            :append-to="popupContainer"
            @visible-change="modelOpen = $event"
            @change="$emit('setModel', $event)"
          >
            <el-option-group v-for="g in modelGroups" :key="g.label" :label="g.label">
              <el-option v-for="m in g.options" :key="m.key" :label="m.label" :value="m.key" />
            </el-option-group>
          </el-select>
          <el-popover v-if="ctx.window" placement="top" trigger="click" :width="244" :append-to="popupContainer">
            <template #default>
            <div class="ctx-pop">
              <div class="ctx-line is-head"><span>{{ $t('ai.ctxTip') }}</span><b class="mono">{{ ctx.pct }}%</b></div>
              <div class="ctx-line"><span>{{ $t('ai.ctxWindow') }}</span><b class="mono">{{ fmtTok(ctx.window) }}</b></div>
              <div class="ctx-line is-sub"><span>{{ $t('ai.ctxOutput') }}</span><b class="mono">{{ fmtTok(ctx.reserve) }}</b></div>
              <div class="ctx-line"><span>{{ $t('ai.ctxUsed') }}</span><b class="mono">{{ fmtTok(ctx.used) }}</b></div>
              <template v-if="ctx.parts">
                <div class="ctx-line is-sub"><span>{{ $t('ai.ctxTools') }}</span><b class="mono">{{ fmtTok(ctx.parts.tools) }}</b></div>
                <div class="ctx-line is-sub"><span>{{ $t('ai.ctxPrompt') }}</span><b class="mono">{{ fmtTok(ctx.parts.system) }}</b></div>
                <div class="ctx-line is-sub"><span>{{ $t('ai.ctxHistory') }}</span><b class="mono">{{ fmtTok(ctx.parts.messages) }}</b></div>
              </template>
              <div class="ctx-line"><span>{{ $t('ai.ctxLeft') }}</span><b class="mono">{{ fmtTok(ctxLeft) }}</b></div>
              <el-button class="ctx-compact" :disabled="running || !hasMessages" :loading="compacting" @click="$emit('compactNow', $event)">
                {{ $t('ai.compactNow') }}
              </el-button>
            </div>
            </template>
            <template #reference>
              <button class="ctx-ring" type="button" :aria-label="$t('ai.ctxTip')">
                <el-progress
                  type="circle"
                  :width="28"
                  :stroke-width="4"
                  :percentage="ctx.pct"
                  :color="ctxColor"
                  :show-text="false"
                />
              </button>
            </template>
          </el-popover>
          <button
            v-if="running"
            type="button"
            class="stop-btn"
            :title="$t('ai.stopTip')"
            :disabled="stopping"
            @click="$emit('cancel')"
          >
            <el-icon v-if="stopping" class="is-loading"><Loading /></el-icon>
            <el-icon v-else><VideoPause /></el-icon>
          </button>
          <button
            type="button"
            class="send-btn"
            :title="$t(running ? 'ai.queueSendTip' : 'ai.sendTip')"
            @click="$emit('send')"
          >
            <el-icon><Promotion /></el-icon>
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script>
import AiMessageQueue from '@/src/components/panels/ai/composer/AiMessageQueue.vue';
import { fmtK } from '@/src/lib/ai/aiSession';

const BOX_MIN_H = 88;
export default {
  components: { AiMessageQueue },
  props: {
    queued: Array,
    attachments: Array,
    permissions: Array,
    modelGroups: Array,
    workspaceLoading: Boolean,
    popupContainer: Object,
    running: Boolean,
    workspace: Boolean,
    picking: Boolean,
    savingPermission: Boolean,
    hasMessages: Boolean,
    compacting: Boolean,
    stopping: Boolean,
    input: String,
    modelKey: String,
    permission: String,
    permissionIcon: String,
    ctx: Object,
  },
  emits: [
    'update:input', 'scheduleDraft', 'flushDraft', 'send', 'cancel', 'compactNow',
    'addFiles', 'openAttachment', 'showImageViewer', 'removeAttachment',
    'showQueuedAttachments', 'steerQueued', 'editQueued', 'removeQueued',
    'plusCommand', 'setPermission', 'setModel',
  ],
  data() {
    return { boxFocused: false, dragOver: false, boxHeight: 0, boxDragging: false, modelOpen: false };
  },
  computed: {
    draft: {
      get() { return this.input; },
      set(value) { this.$emit('update:input', value); },
    },
    boxInputStyle() {
      return this.boxHeight ? { height: this.boxHeight + 'px' } : {};
    },
    /** 圆环配色分两档：60% 起变黄提醒，85%（主进程触发压缩的水位）变红。 */
    ctxColor() {
      if (this.ctx.pct >= 85) return '#f56c6c';
      return this.ctx.pct >= 60 ? '#e6a23c' : '#409eff';
    },
    ctxLeft() {
      // 减掉单次输出预留：否则「剩余」把同一块空间数了两遍，圆环与明细对不上
      return Math.max(0, (this.ctx.window || 0) - (this.ctx.used || 0) - (this.ctx.reserve || 0));
    },
  },
  created() {
    this._boxMove = null;
    this._boxUp = null;
  },
  beforeUnmount() {
    this._boxUp?.();
  },
  methods: {
    focus() {
      this.$refs.boxEl?.focus();
    },
    fmtTok: fmtK,
    onPaste(e) {
      const items = e.clipboardData && e.clipboardData.items;
      if (!items) return;
      const files = [];
      for (const item of items) {
        if (item.kind === 'file') {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
      if (!files.length) return;
      e.preventDefault();
      this.$emit('addFiles', files);
    },

    onDragOver(e) {
      this.dragOver = true;
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    },

    onDragLeave(e) {
      if (e.currentTarget && e.currentTarget.contains && e.currentTarget.contains(e.relatedTarget)) return;
      this.dragOver = false;
    },

    onDrop(e) {
      this.dragOver = false;
      const files = e.dataTransfer && e.dataTransfer.files ? Array.from(e.dataTransfer.files) : [];
      if (files.length) this.$emit('addFiles', files);
    },

    fmtSize(n) {
      if (!n) return '';
      return n >= 1024 * 1024 ? (n / 1024 / 1024).toFixed(1) + 'M' : Math.ceil(n / 1024) + 'K';
    },

    onKeydown(e) {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        this.$emit('send', e.ctrlKey || e.metaKey ? 'steer' : 'queue');
      }
    },
    /** 输入区贴在面板底部，所以拖动手柄放在顶边：向上拖变高，向下拖变矮。 */
    startBoxResize(e) {
      const el = this.$refs.boxEl;
      if (!el) return;
      const startY = e.clientY;
      const startH = el.getBoundingClientRect().height;
      const max = Math.max(BOX_MIN_H, Math.floor(window.innerHeight * 0.46));
      this.boxDragging = true;
      this._boxMove = (ev) => {
        this.boxHeight = Math.min(max, Math.max(BOX_MIN_H, startH + (startY - ev.clientY)));
      };
      this._boxUp = () => {
        this.boxDragging = false;
        document.removeEventListener('mousemove', this._boxMove);
        document.removeEventListener('mouseup', this._boxUp);
        this._boxMove = null;
        this._boxUp = null;
      };
      document.addEventListener('mousemove', this._boxMove);
      document.addEventListener('mouseup', this._boxUp);
    },
  },
};
</script>

<style scoped src="@/src/components/panels/ai/composer/attachments.css"></style>
<style>
/* 下拉菜单挂在 body 上，scoped 样式够不到，单独收在面板命名空间里 */
.ai-drop .drop-item { display: flex; align-items: center; gap: 7px; font-size: calc(13px * var(--fs-scale)); color: var(--text); }
.ai-drop .drop-item.on { color: var(--accent); }
.ai-drop .drop-info { font-size: calc(12px * var(--fs-scale)); color: var(--text-3); cursor: help; }
.ai-drop .drop-info:hover { color: var(--accent); }
</style>
<style scoped>
.mono { font-family: var(--font-mono); }
.ai-input { flex: 0 0 auto; border-top: 1px solid var(--border); background: var(--bg-panel); padding: 7px 9px 9px; }
/* 工作台：输入区不再是一整条带底色的底栏，而是内容面上一张浮起的卡；
   上方只留 6px，和范围条的 6px 底部内边距合成 12px，不再拉开一大截空白 */
.is-workspace .ai-input { padding: 6px 28px 16px; border-top: none; background: transparent; }
/* 排队最多占输入区上方一小截，多条时内部滚动，不能把日志区挤没 */
.is-workspace .ai-queue { max-width: 812px; margin: 0 auto 8px; width: 100%; }
/* 输入卡：整块只有它带描边和浅影，用来在满屏文字里指出「这里是你说话的地方」 */
.ai-box {
  border: 1px solid var(--border-strong);
  border-radius: var(--r-card);
  background: var(--bg-panel);
  box-shadow: var(--shadow-1);
  overflow: hidden;
  transition: border-color var(--dur-1) var(--ease), box-shadow var(--dur-1) var(--ease);
}
.is-workspace .ai-box { max-width: 812px; margin: 0 auto; }
.ai-box.is-focus { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
.ai-box.is-drag { border-color: var(--accent); background: var(--accent-soft); }
.ai-atts { display: flex; gap: 6px; padding: 8px 8px 0; flex-wrap: wrap; }
.ai-atts .att-chip { flex: none; }
.ai-box-grip {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 10px;
  background: none;
  cursor: ns-resize;
  user-select: none;
}
.ai-box-grip i {
  width: 26px;
  height: 3px;
  border-radius: var(--r-pill);
  background: color-mix(in srgb, var(--border) 85%, transparent);
  transition: background var(--dur-1) var(--ease);
}
.ai-box-grip:hover i,
.ai-box-grip.dragging i {
  background: var(--accent);
}
.ai-box-input {
  display: block;
  width: 100%;
  min-height: 88px;
  max-height: 46vh;
  resize: none;
  overflow-y: auto;
  padding: 12px 14px 4px;
  font-size: calc(13px * var(--fs-scale));
  line-height: 1.7;
  font-family: inherit;
  background: none;
  color: var(--text);
  border: none;
  outline: none;
}
.ai-box-input::placeholder { color: var(--text-3); }
.ai-box-input::-webkit-scrollbar { width: 6px; }
.ai-box-input::-webkit-scrollbar-track { background: transparent; }
.ai-box-input::-webkit-scrollbar-thumb { background: var(--border); border-radius: 3px; }
.ai-box-input::-webkit-scrollbar-thumb:hover { background: var(--text-3); }
.ai-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 2px; padding: 6px 8px 8px; }
/* 预留模型下拉和运行中的三个操作按钮所需的空间，窄面板下整组换行。 */
.ai-bar-actions { display: flex; flex: 1 1 160px; min-width: 0; justify-content: flex-end; align-items: center; gap: 2px; }
.bar-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 7px;
  font-size: calc(12px * var(--fs-scale));
  border: 1px solid transparent;
  border-radius: var(--r-ctl);
  background: none;
  color: var(--text-2);
  cursor: pointer;
  white-space: nowrap;
}
.bar-btn:hover { background: var(--bg-hover); color: var(--text); }
.bar-icon { padding: 0 6px; color: var(--text-3); }
.bar-icon :deep(.el-icon) { font-size: calc(15px * var(--fs-scale)); }
.bar-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.bar-caret { font-size: calc(11px * var(--fs-scale)); opacity: 0.7; }
.bar-btn.perm-auto { color: var(--warning); }
.bar-btn.perm-full { color: var(--danger); }
/* Element Plus 默认把选中文字绝对定位、根节点宽度 100%，直接 fit-content 会塌成只剩箭头；
   把 placeholder 放回文档流、放宽根宽度限制后，宽度就自然跟着模型名走。
   胶囊底色只在悬停或下拉展开时出现；收起且鼠标移开即恢复透明 */
.model-select {
  --el-select-width: auto;
  width: fit-content;
  font-size: calc(14px * var(--fs-scale));
  flex: 0 1 auto;
  min-width: 0;
  max-width: 260px;
}
.model-select :deep(.el-select__wrapper) {
  min-height: 2em;
  padding: 0.15em 0.7em;
  gap: 0.35em;
  border: 1px solid transparent;
  border-radius: 999px;
  font-size: inherit;
  line-height: 1.45;
  background: transparent;
  box-shadow: none;
  color: var(--text-2);
  cursor: pointer;
  transition: background-color 0.15s, border-color 0.15s;
}
.model-select :deep(.el-select__selection) { flex: 0 1 auto; min-width: 0; }
.model-select :deep(.el-select__placeholder) { position: static; width: auto; max-width: 100%; transform: none; }
.model-select :deep(.el-select__wrapper.is-hovering),
.model-select.is-open :deep(.el-select__wrapper) {
  background: var(--bg-hover);
  border-color: var(--border);
  box-shadow: none;
}
.model-select :deep(.el-select__wrapper.is-focused) { box-shadow: none; }
.model-select :deep(.el-select__caret) { font-size: 0.95em; }
/* 输入卡下方不再挂常驻提示行 */
/* 上下文环与发送键同一尺寸（28），右侧留出间隙：贴在一起会看成一个双色按钮 */
.ctx-ring { flex: none; margin: 0 6px 0 8px; border: 0; padding: 0; border-radius: 50%; background: none; cursor: pointer; }
.ctx-ring:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.ctx-compact { margin-top: 8px; width: 100%; }
.ctx-pop { min-width: 176px; }
.ctx-line { display: flex; align-items: baseline; justify-content: space-between; gap: 16px; font-size: calc(12px * var(--fs-scale)); line-height: 1.9; }
.ctx-line.is-head { font-weight: 600; margin-bottom: 2px; }
.ctx-line.is-sub { padding-left: 10px; font-size: calc(11px * var(--fs-scale)); opacity: 0.72; }
.send-btn {
  width: 28px;
  height: 28px;
  flex: none;
  border-radius: 50%;
  border: 1px solid var(--accent);
  background: var(--accent);
  color: var(--on-solid);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: calc(13px * var(--fs-scale));
}
.send-btn:hover { filter: brightness(1.08); }
.stop-btn {
  width: 28px;
  height: 28px;
  flex: none;
  /* 与上下文环同侧留同样的间隙，两个圆钮贴在一起会被看成一个控件 */
  margin-right: 6px;
  border-radius: 50%;
  border: 1px solid var(--danger);
  background: none;
  color: var(--danger);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: calc(13px * var(--fs-scale));
}
.stop-btn:hover { background: color-mix(in srgb, var(--danger) 12%, transparent); }
.stop-btn:disabled { cursor: default; opacity: 0.65; }
.stop-btn:disabled:hover { background: none; }
</style>
