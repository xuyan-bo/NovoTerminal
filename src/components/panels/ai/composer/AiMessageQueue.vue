<template>
  <div class="ai-queue">
    <div v-for="(q, i) in queued" :key="q.id" class="ai-queue-row">
      <span class="q-no mono">{{ i + 1 }}</span>
      <span class="q-text">{{ q.text }}</span>
      <button
        v-if="q.attachments && q.attachments.length"
        type="button"
        class="q-btn q-att-btn"
        :title="q.attachments.map((a) => a.name).join('、')"
        @click="$emit('attachments', q)"
      >
        <el-icon class="q-att"><Paperclip /></el-icon>
        <span class="q-att-n mono">{{ q.attachments.length }}</span>
      </button>
      <button type="button" class="q-btn" :title="$t('ai.queueSteer')" @click="$emit('steer', q)">
        <el-icon><Promotion /></el-icon>
      </button>
      <button type="button" class="q-btn" :title="$t('ai.queueEdit')" @click="$emit('edit', q)">
        <el-icon><EditPen /></el-icon>
      </button>
      <button type="button" class="q-btn" :title="$t('ai.queueRemove')" @click="$emit('remove', q)">
        <el-icon><Close /></el-icon>
      </button>
    </div>
  </div>
</template>

<script>
export default {
  props: { queued: { type: Array, required: true } },
  emits: ['attachments', 'steer', 'edit', 'remove'],
};
</script>

<style scoped>
.mono { font-family: var(--font-mono); }
.ai-queue { display: flex; flex-direction: column; gap: 3px; margin-bottom: 5px; max-height: 116px; overflow-y: auto; }
.ai-queue-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 25px;
  padding: 3px 5px 3px 8px;
  border: 1px solid color-mix(in srgb, var(--border) 85%, transparent);
  border-radius: var(--r-ctl);
  background: var(--bg-elevated);
}
.q-no { flex: none; font-size: calc(11px * var(--fs-scale)); color: var(--text-3); }
.q-text {
  flex: 1;
  min-width: 0;
  font-size: calc(11px * var(--fs-scale));
  color: var(--text-2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.q-btn {
  flex: none;
  width: 20px;
  height: 20px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: var(--r-ctl);
  background: none;
  color: var(--text-3);
  font-size: calc(11px * var(--fs-scale));
  cursor: pointer;
}
.q-btn:hover { background: var(--bg-hover); color: var(--text); }
.q-att { flex: none; font-size: calc(11px * var(--fs-scale)); color: var(--text-3); }
.q-att-btn { display: inline-flex; align-items: center; gap: 2px; width: auto; padding: 0 4px; }
.q-att-n { font-size: calc(11px * var(--fs-scale)); }
</style>
