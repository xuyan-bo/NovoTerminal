<template>
  <!--
    AI 模式：全局运维控制台。
    与 SSH 终端内的内嵌面板分工——终端里那块是「本机增强模式」（读屏、跟 cwd、宿主上下文），
    这里是「跨资产工作台」：资产范围常驻展示在输入框上方（默认「全部资产」，点「+」可限定
    具体资产），目标通过后台 SSH 通道静默执行，不建页签。同一个对话引擎
    （AiAssistantPanel + aiManager），能力差异见 systemPrompt 与 aiTools 的 workspace 分支。
  -->
  <div class="ai-workspace-view">
    <ai-assistant-panel
      session-id="ai-workspace"
      tab-id="ai-workspace"
      :connected="true"
      host-text=""
      cwd=""
      :read-screen="() => ''"
      :open="true"
      :default-side-width="defaultSideWidth"
      workspace
      @running-change="() => {}"
    />
  </div>
</template>

<script>
import AiAssistantPanel from '@/src/components/panels/AiAssistantPanel.vue';
import { releaseAllWorkspaceTargets } from '@/src/store';

export default {
  name: 'AiWorkspaceView',
  components: { AiAssistantPanel },
  props: {
    defaultSideWidth: { type: Number, required: true },
  },
  beforeUnmount() {
    releaseAllWorkspaceTargets();
  },
};
</script>

<style>
/* 面板自身带 var(--bg-app) 主题背景，这里只负责铺满视图区域，不写死颜色 */
.ai-workspace-view {
  flex: 1;
  min-height: 0;
  min-width: 0;
  display: flex;
}
.ai-workspace-view .ai-panel {
  width: 100%;
  border-left: none;
}
/* 侧栏拖拽期间的全局拖拽态：压掉文本选中，光标保持列调整形 */
body.ws-col-resizing {
  user-select: none;
  cursor: col-resize;
}
</style>
