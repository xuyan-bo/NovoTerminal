<template>
  <div class="todo-card">
    <div class="todo-head">
      <span class="todo-badge"><el-icon><List /></el-icon></span>
      <span class="todo-title">{{ $t('ai.todoTitle') }}</span>
      <span class="todo-count mono">{{ completed }}/{{ todos.length }}</span>
    </div>
    <div class="todo-bar"><i :style="{ width: percent + '%' }"></i></div>
    <div class="todo-rows">
      <div v-for="(t, ti) in todos" :key="ti" class="todo-row" :class="['is-' + t.status, { 'is-live': running }]">
        <!-- 转圈动画要挂在 el-icon 上：Element 的 .is-loading 是给它自己加的 -->
        <el-icon class="t-ico" :class="{ 'is-loading': t.status === 'in_progress' && running }">
          <CircleCheckFilled v-if="t.status === 'completed'" />
          <Loading v-else-if="t.status === 'in_progress'" />
          <Minus v-else />
        </el-icon>
        <span class="t-text">{{ t.content }}</span>
      </div>
    </div>
  </div>
</template>

<script>
export default {
  props: {
    todos: { type: Array, default: () => [] },
    running: Boolean,
  },
  computed: {
    completed() {
      return this.todos.filter((item) => item.status === 'completed').length;
    },
    percent() {
      return this.todos.length ? Math.round(this.completed / this.todos.length * 100) : 0;
    },
  },
};
</script>

<style scoped>
.mono { font-family: var(--font-mono); }
.todo-card {
  margin: 4px 0 8px;
  padding: 9px 11px 8px;
  border: 1px solid color-mix(in srgb, var(--border) 88%, transparent);
  border-radius: 8px;
  background: linear-gradient(180deg,
    color-mix(in srgb, var(--bg-panel) 92%, transparent),
    color-mix(in srgb, var(--bg-panel) 68%, transparent));
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.05);
}
.todo-head { display: flex; align-items: center; gap: 7px; }
.todo-badge {
  display: inline-flex; align-items: center; justify-content: center;
  width: 20px; height: 20px; flex: none;
  border-radius: 6px;
  background: color-mix(in srgb, var(--accent) 16%, transparent);
  color: var(--accent);
  font-size: 12px;
}
.todo-title { font-size: calc(12px * var(--fs-scale)); font-weight: 600; color: var(--text); }
.todo-count {
  margin-left: auto; padding: 0 6px;
  border: 1px solid var(--border); border-radius: 999px;
  background: var(--bg-app);
  font-size: calc(10px * var(--fs-scale)); color: var(--text-3);
}
.todo-bar {
  height: 3px; margin: 8px 0 6px;
  border-radius: 2px; overflow: hidden;
  background: color-mix(in srgb, var(--border) 70%, transparent);
}
.todo-bar i {
  display: block; height: 100%; border-radius: 2px;
  background: linear-gradient(90deg, var(--accent), color-mix(in srgb, var(--accent) 45%, var(--success)));
  transition: width 0.45s cubic-bezier(0.22, 0.61, 0.36, 1);
}
.todo-rows { display: flex; flex-direction: column; gap: 1px; }
.todo-row {
  display: flex; align-items: flex-start; gap: 7px;
  padding: 3px 4px; border-radius: 5px;
  font-size: calc(12px * var(--fs-scale));
  color: var(--text-2);
  line-height: 1.55;
  animation: card-row-in 0.22s ease both;
}
.todo-row .t-ico { flex: none; margin-top: 1px; font-size: calc(13px * var(--fs-scale)); color: var(--text-3); }
/* 进行中的一步：不做整行底色，只让文字里扫过一道蓝光，和命令执行时的提示同一路数。
   扫光只在会话运行中才走：对话已经结束、计划还留在进行中时不该继续动 */
.todo-row.is-in_progress { color: var(--text); }
.todo-row.is-in_progress.is-live .t-text {
  background-image: linear-gradient(100deg,
    var(--text) 30%,
    var(--accent) 46%,
    color-mix(in srgb, var(--accent) 55%, var(--text)) 52%,
    var(--text) 68%);
  background-size: 260% 100%;
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
  animation: todo-shine 2.6s linear infinite;
}
.todo-row.is-in_progress .t-ico { color: var(--accent); }
.todo-row.is-completed { color: var(--text-3); }
.todo-row.is-completed .t-text {
  text-decoration: line-through;
  text-decoration-color: color-mix(in srgb, var(--text-3) 60%, transparent);
}
.todo-row.is-completed .t-ico { color: var(--success); }
@keyframes todo-shine {
  0% { background-position: 120% 0; }
  100% { background-position: -60% 0; }
}
</style>
