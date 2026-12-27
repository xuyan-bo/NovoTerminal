<template>
  <div class="ai-pin">
    <div class="pin-head">
      <el-icon><Warning v-if="pending.nk === 'ask'" /><QuestionFilled v-else /></el-icon>
      <span class="pin-title">{{ pinTitle(pending) }}</span>
      <!-- 目标主机跟标题同排：审批一次覆盖整批机器，标签比单独一行更省高度 -->
      <span
        v-for="h in (pending.hosts || []).slice(0, 2)"
        :key="h.host + (h.sessionId || '')"
        class="pin-host mono"
        :title="h.assetName || h.host"
      >{{ h.assetName || h.host }}</span>
      <span v-if="pending.hosts && pending.hosts.length > 2" class="pin-host pin-more mono">+{{ pending.hosts.length - 2 }}</span>
      <span class="pin-wait mono">{{ elapsed(pending.askedAt) }}</span>
    </div>
    <!-- 命令类审批支持「改完再执行」：命令原文在这里可编辑，执行时以改后的版本为准 -->
    <template v-if="pending.nk === 'ask' && (pending.command || pending.editing)">
      <el-input
        v-if="pending.editing"
        :model-value="pending.editCommand" @update:model-value="$emit('editCommand', pending, $event)"
        type="textarea"
        :autosize="{ minRows: 2, maxRows: 6 }"
        class="approve-edit"
      />
      <div v-else class="cmd-line mono">{{ pending.command }}</div>
      <button
        v-if="!pending.editing && pending.name === 'run_command'"
        type="button"
        class="link-btn"
        @click="$emit('editApproval', pending)"
      >{{ $t('ai.approveEdit') }}</button>
      <button v-else-if="pending.editing" type="button" class="link-btn" @click="$emit('cancelApprovalEdit', pending)">
        {{ $t('ai.approveEditCancel') }}
      </button>
    </template>
    <div v-if="pending.reason" class="step-note">{{ pending.reason }}</div>
    <div v-if="pending.nk === 'ask'" class="ask-btns">
      <el-button type="primary" size="small" @click="$emit('decide', pending, 'allow')">
        {{ pending.editing ? $t('ai.approveRunEdited') : $t('ai.approveAllow') }}
      </el-button>
      <el-button v-if="pending.save && pending.save.length && !pending.editing" size="small" @click="$emit('decide', pending, 'always')">
        {{ $t(workspace ? 'ai.approveAlwaysSession' : 'ai.approveAlways') }}
      </el-button>
      <el-button size="small" @click="$emit('decide', pending, 'deny')">
        {{ $t('ai.approveDeny') }}
      </el-button>
    </div>
    <div v-else class="choice-list">
      <div class="choice-q">{{ pending.question }}</div>
      <button
        v-for="(o, i) in pending.options"
        :key="o"
        type="button"
        class="choice"
        @click="$emit('pick', pending, o)"
      >
        <span class="k">{{ i + 1 }}</span>{{ o }}
      </button>
      <div class="choice-other">
        <el-input
          :model-value="pending.other" @update:model-value="$emit('other', pending, $event)"
          :placeholder="$t('ai.choiceOtherPh')"
          @keyup.enter="$emit('submitOther', pending)"
        />
        <el-button type="primary" :disabled="!String(pending.other || '').trim()" @click="$emit('submitOther', pending)">
          {{ $t('ai.choiceOtherSend') }}
        </el-button>
      </div>
    </div>
  </div>
</template>

<script>
import { elapsed, pinTitle } from '@/src/components/panels/ai/messages/presentation';

export default {
  props: { pending: { type: Object, required: true }, workspace: Boolean, tickNow: Number },
  emits: ['editCommand', 'other', 'editApproval', 'cancelApprovalEdit', 'decide', 'pick', 'submitOther'],
  methods: { elapsed, pinTitle },
};
</script>

<style scoped>
.mono { font-family: var(--font-mono); }
.cmd-line {
  padding: 5px 9px; margin-bottom: 5px; background: var(--bg-elevated);
  border: none; border-radius: 5px;
  font-family: var(--font-mono);
  font-size: calc(12px * var(--fs-scale)); color: var(--text); white-space: pre-wrap; word-break: break-all;
}
.approve-edit { margin: 2px 0 4px; }
.approve-edit :deep(.el-textarea__inner) {
  font-family: var(--mono, monospace);
  font-size: calc(11px * var(--fs-scale));
}
.link-btn {
  padding: 0; margin: 0 0 4px;
  border: 0; background: none; cursor: pointer;
  font-size: calc(11px * var(--fs-scale));
  color: var(--accent);
}
.link-btn:hover { text-decoration: underline; }
.step-note { font-size: calc(11px * var(--fs-scale)); color: var(--text-3); line-height: 1.6; }
.ask-btns { margin-top: 7px; display: flex; flex-wrap: wrap; gap: 6px; }
/* Element Plus 默认给相邻按钮再加 12px 左边距，和这里的 gap 叠成一道大缝 */
.ask-btns :deep(.el-button + .el-button) { margin-left: 0; }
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
/* 审批 / 选择：必须被看见，所以从折叠体里提出来贴在输入框上方；
   左侧 2px 提醒色脊线表明「这里在等你」，卡片本身用凹陷底色，不抢主区注意力 */
.ai-pin {
  flex: 0 1 auto;
  max-height: 45%;
  overflow-y: auto;
  padding: 12px 14px;
  background: var(--bg-sunken);
  border: 1px solid var(--border);
  border-left: 2px solid var(--warning);
  border-radius: var(--r-sm);
}
.is-workspace .ai-pin { width: calc(100% - 56px); max-width: 812px; margin: 0 auto 10px; }
.pin-head { display: flex; align-items: center; gap: 6px; font-size: calc(12px * var(--fs-scale)); color: var(--text); }
.pin-head .el-icon { font-size: calc(13px * var(--fs-scale)); color: var(--warning); }
.pin-title { flex: 0 1 auto; min-width: 0; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
/* 多机审批：主机做成标题后的小标签，最多两个，其余折成 +N */
.pin-host {
  flex: 0 0 auto;
  max-width: 28%;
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
.pin-more { color: var(--text-3); }
.pin-wait { margin-left: auto; font-size: calc(11px * var(--fs-scale)); color: var(--text-3); white-space: nowrap; }
</style>
