<template>
  <div class="ai-panel" :class="{ 'is-workspace': workspace }">
    <!-- 工作台左侧栏：会话搜索 + 新建 + 会话列表，与终端内嵌壳的区分就在这一列；列表实现与历史弹窗共用 -->
    <aside v-if="workspace" class="ws-side" :style="{ width: sideWidth + 'px' }">
      <div class="ws-tools">
        <el-input v-model="historyKeyword" :placeholder="$t('ai.histSearch')" prefix-icon="Search" clearable class="ws-search" />
        <button type="button" class="ws-add" :title="$t('ai.wsNewSession')" :disabled="archiveBusy" @click="newSession">
          <el-icon :class="{ 'is-loading': archiveBusy }"><Loading v-if="archiveBusy" /><Plus v-else /></el-icon>
        </button>
      </div>
      <ai-session-list
        class="ws-list"
        compact
        :groups="historyGroups"
        :loading="historyLoading"
        :editing-id="editingId"
        :editing-title="editingTitle"
        :empty-text="$t(historyRows.length ? 'ai.histNoMatch' : 'ai.histEmpty')"
        @load="loadSession"
        @rename="startRename"
        @save-rename="saveRename"
        @cancel-rename="editingId = ''"
        @update:editing-title="editingTitle = $event"
        @delete="deleteSession"
        @menu="openSessMenu"
      />
    </aside>

    <!-- 会话右键菜单：置顶/重命名/导出/删除，动作全部回抛既有方法 -->
    <div
      v-if="sessMenu.visible"
      ref="sessMenuEl"
      class="sess-menu"
      :style="{ left: sessMenu.x + 'px', top: sessMenu.y + 'px' }"
      @contextmenu.prevent
    >
      <button type="button" class="sess-menu-item" @click="onSessMenu('pin')">
        <el-icon><Bottom v-if="sessMenu.row.pinned" /><Top v-else /></el-icon>
        <span>{{ $t(sessMenu.row.pinned ? 'ai.menuUnpin' : 'ai.menuPin') }}</span>
      </button>
      <button type="button" class="sess-menu-item" @click="onSessMenu('rename')">
        <el-icon><EditPen /></el-icon>
        <span>{{ $t('ai.histRename') }}</span>
      </button>
      <button type="button" class="sess-menu-item" @click="onSessMenu('export')">
        <el-icon><Download /></el-icon>
        <span>{{ $t('ai.menuExport') }}</span>
      </button>
      <div class="sess-menu-sep"></div>
      <button type="button" class="sess-menu-item is-danger" @click="onSessMenu('delete')">
        <el-icon><Delete /></el-icon>
        <span>{{ $t('ai.menuDeleteTask') }}</span>
      </button>
    </div>

    <!-- 侧栏与对话区之间的拖拽分隔条：按住左右拖动调整侧栏宽度 -->
    <div v-if="workspace" class="ws-resizer workspace-resizer" :title="$t('ai.wsResizeTip')" @mousedown.prevent="startSideResize"></div>

    <div class="ws-body">
    <teleport v-if="workspace" defer to="#workspace-mode-context">
      <div class="ws-top">
        <span class="ws-top-title">{{ sessionTitleText }}</span>
      </div>
    </teleport>
    <div v-if="!workspace" class="panel-head">
      <svg-icon name="ai" :size="14" class="head-logo" />
      <span class="panel-title">{{ $t('ai.title') }}</span>
      <span class="panel-host mono" :title="hostText">{{ hostText }}</span>
      <span v-if="targetChips.length > 1" class="panel-host-badge mono" :title="$t('ai.targetsBadgeTip', { n: targetChips.length })">
        +{{ targetChips.length - 1 }}
      </span>
      <button v-if="available" type="button" class="panel-ghost" :title="$t('ai.history')" @click="openHistory">
        <el-icon><Clock /></el-icon>
      </button>
      <button
        v-if="available"
        type="button"
        class="panel-ghost"
        :title="$t('ai.newSessionTip')"
        :disabled="archiveBusy"
        @click="newSession"
      >
        <el-icon :class="{ 'is-loading': archiveBusy }"><Loading v-if="archiveBusy" /><Plus v-else /></el-icon>
      </button>
      <button type="button" class="panel-close" :title="$t('ai.closeTip')" @click="$emit('close')">
        <el-icon><Close /></el-icon>
      </button>
    </div>

    <div v-if="!available" class="ai-offline">
      <el-icon><WarningFilled /></el-icon>
      <p>{{ $t('ai.offline') }}</p>
    </div>

    <div v-if="available && error" class="ai-error">
      <el-icon><WarningFilled /></el-icon>
      <span class="ai-error-text">{{ errorText }}</span>
      <a v-if="errorNeedsSettings" class="ai-error-link" @click="openSettings">{{ $t('ai.openSettings') }}</a>
      <button type="button" class="panel-close" @click="error = null"><el-icon><Close /></el-icon></button>
    </div>

    <div v-if="available" ref="mainEl" class="ai-main">
      <div ref="logEl" class="ai-log" :class="{ 'is-faded': !follow }" @scroll.passive="onLogScroll">
        <div v-if="!items.length && !sessionLoading" class="ai-empty">
          <p class="ai-empty-title">{{ $t('ai.welcomeTitle') }}</p>
          <ul class="ai-empty-caps">
            <li>{{ $t(workspace ? 'ai.capInspect' : 'ai.capTerminalInspect') }}</li>
            <li>{{ $t('ai.capTroubleshoot') }}</li>
            <li>{{ $t('ai.capDeploy') }}</li>
            <li>{{ $t(workspace ? 'ai.capLog' : 'ai.capTerminalLog') }}</li>
            <li>{{ $t(workspace ? 'ai.capChange' : 'ai.capTerminalChange') }}</li>
          </ul>
          <p v-if="workspace && !targetChips.length" class="ai-empty-warn">
            {{ $t('ai.workspaceNoAssets') }}
            <br />
            {{ $t('ai.workspacePickTip') }}
          </p>
          <p v-if="!hasService" class="ai-empty-warn">
            {{ $t('ai.noService') }}
            <a class="ai-error-link" @click="openSettings">{{ $t('ai.openSettings') }}</a>
          </p>
        </div>
        <AiMessageRow
          v-for="row in items"
          :key="row.key"
          :row="row"
          :running="running"
          :tick-now="row.running ? tickNow : 0"
          :cap-style="capStyle"
          @edit-text="row.editText = $event"
          @submit-edit="submitEdit"
          @cancel-edit="cancelEdit"
          @start-edit="startEdit"
          @copy-message="copyMessage"
          @open-attachment="openAttachment"
          @show-image-viewer="showImageViewer"
          @open-agent="openAgent"
          @toggle-node="toggleNode"
          @toggle-block="(key, open) => toggleBlock(row, key, open)"
        />
      </div>
      <!-- 会话进度条：每条用户提问一个刻度，悬停拉长并预览该轮内容，点击跳转到那次对话 -->
      <div
        v-if="workspace && railAnchors.length > 1"
        class="ai-rail"
        :style="{ height: Math.min(railAnchors.length * 12, 420) + 'px' }"
        @mouseleave="railHover = -1"
      >
        <button
          v-for="(a, i) in railAnchors"
          :key="a.key"
          type="button"
          class="rail-dot"
          :class="{ 'is-active': i === railActive, 'is-hot': i === railHover }"
          :aria-label="a.q"
          @mouseenter="onRailEnter(i, $event)"
          @focus="onRailEnter(i, $event)"
          @click="jumpAnchor(a, i)"
        ><i class="rail-bar"></i></button>
      </div>
      <div v-if="workspace && railTip" class="rail-tip" :style="{ top: railTipTop + 'px' }">
        <div v-if="railTip.q" class="rail-tip-q">{{ railTip.q }}</div>
        <div v-if="railTip.a" class="rail-tip-a">{{ railTip.a }}</div>
      </div>
      <button v-show="!follow" type="button" class="back-tail" @click="goBottom">{{ $t('ai.backBottom') }}</button>
    </div>

    <el-dialog
      v-if="!workspace"
      v-model="historyOpen"
      width="920px"
      top="7vh"
      :close-on-click-modal="false"
      class="ai-hist"
      append-to-body
    >
      <template #header>
        <div class="hist-head">
          <el-icon class="dlg-icon"><Clock /></el-icon>
          <span class="hist-title">{{ $t('ai.historyTitle') }}</span>
          <span class="hist-sub mono">{{ historyAssetText }}</span>
        </div>
      </template>
      <div class="hist-tools">
        <el-input v-model="historyKeyword" :placeholder="$t('ai.histSearch')" prefix-icon="Search" clearable class="hist-search" />
        <el-select v-model="historySort" class="hist-sort">
          <el-option :label="$t('ai.histSortTime')" value="time" />
          <el-option :label="$t('ai.histSortName')" value="name" />
        </el-select>
        <span class="hist-count">{{ $t('ai.histCount', { n: historyCount }) }}</span>
      </div>
      <div v-loading="historyLoading" class="hist-list">
        <ai-session-list
          :groups="historyGroups"
          :loading="false"
          :editing-id="editingId"
          :editing-title="editingTitle"
          :empty-text="$t(historyRows.length ? 'ai.histNoMatch' : 'ai.histEmpty')"
          @load="loadSession"
          @rename="startRename"
          @save-rename="saveRename"
          @cancel-rename="editingId = ''"
          @update:editing-title="editingTitle = $event"
          @delete="deleteSession"
        />
      </div>
      <template #footer>
        <div class="hist-foot">
          <el-button @click="historyOpen = false">{{ $t('ai.histClose') }}</el-button>
        </div>
      </template>
    </el-dialog>

    <AiAgentDialog
      ref="agentDialog"
      v-model:agent-open="agentOpen"
      :agent-view="agentView"
      :tick-now="agentOpen ? tickNow : 0"
      @toggle="toggleAgentEntry"
    />

    <HomeAssetPickerDialog
      v-if="workspace"
      :visible="targetDlg.visible"
      :title="$t('ai.menuPickAssets')"
      :selected="targetIds"
      tree-only
      require-ai-control
      @update:visible="targetDlg.visible = $event"
      @save="onTargetsSaved"
    />

    <!-- 等审批/等选择是「必须看见」的：置顶在输入框上方，不埋在折叠的过程段里 -->
    <AiApprovalCard
      v-if="pending"
      :pending="pending"
      :workspace="workspace"
      :tick-now="tickNow"
      @edit-command="(node, text) => node.editCommand = text"
      @other="(node, text) => node.other = text"
      @edit-approval="editApproval"
      @cancel-approval-edit="cancelApprovalEdit"
      @decide="decide"
      @pick="pick"
      @submit-other="submitOther"
    />
    <AiTargetBar
      v-if="workspace || targetChips.length > 1"
      :workspace="workspace"
      :scope-chips="scopeChips"
      @remove="removeTarget"
    />
    <AiComposer
      v-if="available"
      ref="composer"
      v-model:input="input"
      :queued="queued"
      :attachments="attachments"
      :workspace="workspace"
      :workspace-loading="workspaceLoading"
      :popup-container="popupContainer"
      :running="running"
      :picking="picking"
      :permissions="permissions"
      :saving-permission="savingPermission"
      :permission="permission"
      :permission-icon="permissionIcon"
      :model-key="modelKey"
      :model-groups="modelGroups"
      :ctx="ctx"
      :has-messages="items.length > 0"
      :compacting="compacting"
      :stopping="stopping"
      @add-files="addFiles"
      @open-attachment="openAttachment"
      @show-image-viewer="showImageViewer"
      @remove-attachment="removeAttachment"
      @show-queued-attachments="showQueuedAttachments"
      @steer-queued="steerQueued"
      @edit-queued="editQueued"
      @remove-queued="removeQueued"
      @schedule-draft="scheduleDraft"
      @flush-draft="flushDraft"
      @plus-command="onPlusCommand"
      @set-permission="setPermission"
      @set-model="setModel"
      @compact-now="compactNow"
      @cancel="cancel"
      @send="send"
    />
    </div><!-- /ws-body -->
  </div>
  <el-image-viewer v-if="viewerOpen" :url-list="viewerList" @close="viewerOpen = false" />
</template>

<script>
import { ElImageViewer } from 'element-plus';
import { api, store } from '@/src/store';
import { t } from '@/src/i18n';
import { AI_PERMISSIONS } from '@/src/constants';
import { EMPTY_CTX } from '@/src/lib/ai/aiSession';
import HomeAssetPickerDialog from '@/src/components/home/HomeAssetPickerDialog.vue';
import AiMessageRow from '@/src/components/panels/ai/messages/AiMessageRow.vue';
import AiApprovalCard from '@/src/components/panels/ai/messages/AiApprovalCard.vue';
import AiAgentDialog from '@/src/components/panels/ai/messages/AiAgentDialog.vue';
import AiComposer from '@/src/components/panels/ai/composer/AiComposer.vue';
import AiSessionList from '@/src/components/panels/ai/history/AiSessionList.vue';
import AiTargetBar from '@/src/components/panels/ai/targets/AiTargetBar.vue';
import { toolName, pinTitle, dayKey } from '@/src/components/panels/ai/messages/presentation';
import { turnEvents } from '@/src/components/panels/ai/messages/turnEvents';
import { streaming, streamingComputed } from '@/src/components/panels/ai/messages/streaming';
import { approval, approvalComputed } from '@/src/components/panels/ai/messages/approval';
import { attachments } from '@/src/components/panels/ai/composer/attachments';
import { send } from '@/src/components/panels/ai/composer/send';
import { model, modelComputed } from '@/src/components/panels/ai/composer/model';
import { targetScope, targetScopeComputed } from '@/src/components/panels/ai/targets/targetScope';
import { restore } from '@/src/components/panels/ai/history/restore';
import { conversations, conversationsComputed } from '@/src/components/panels/ai/history/conversations';
import { drafts } from '@/src/components/panels/ai/history/drafts';

export default {
  name: 'AiAssistantPanel',
  emits: ['close', 'running-change', 'need-input'],
  components: { ElImageViewer, HomeAssetPickerDialog, AiMessageRow, AiApprovalCard, AiAgentDialog, AiComposer, AiSessionList, AiTargetBar },
  props: {
    /** 当前存活的 SSH 会话 ID；重连后会变，届时重新拉历史。 */
    sessionId: { type: String, default: '' },
    /** 宿主页签的 id（tab.id）：aiTargets 以它为键，重连换 sessionId 后目标范围不丢。 */
    tabId: { type: String, default: '' },
    /** 只有握手完成（status==='ready'）才允许提问，connecting 时 exec 通道还不存在。 */
    connected: { type: Boolean, default: false },
    hostText: { type: String, default: '' },
    cwd: { type: String, default: '' },
    /** 终端屏幕文本由宿主组件提供——xterm 实例的所有权在 TerminalView。 */
    readScreen: { type: Function, required: true },
    /** AI 工作台模式（首页旁的固定页签）：不绑定 SSH 会话，0 目标可聊天、执行走后台通道。 */
    workspace: { type: Boolean, default: false },
    defaultSideWidth: { type: Number, default: 0 },
    /** 面板此刻是否可见：审批/反问到达时据此决定要不要留一行「面板已自动展开」。 */
    open: { type: Boolean, default: true },
    popupContainer: Object,
  },
  data() {
    return {
      /** 渲染行：提问气泡、逻辑回合、答复气泡、提示行。 */
      items: [],
      degradedAiSessions: [],
      input: '',
      /** 待发送附件：文件已落地到数据目录临时区，这里只留 id 与预览。 */
      attachments: [],
      picking: false,
      viewerOpen: false,
      viewerList: [],
      /** 运行中输入的后续消息：先排在这里，当前回合结束再依次送出。 */
      queued: [],
      running: false,
      /** 已点停止、等主进程收尾：按钮转圈并禁用，避免这段时间看起来「点了没反应」 */
      stopping: false,
      compacting: false,
      error: null,
      /** 自动跟随底部；用户往上翻阅时暂停，出现「回到底部」胶囊。 */
      follow: true,
      /** 右侧会话进度条：当前悬停/激活的刻度与预览卡片纵向位置（相对 .ai-main）。 */
      railHover: -1,
      railActive: 0,
      railTipTop: 0,
      /** 思考全文/命令输出的展开上限，按会话区高度算，见 syncCap。 */
      actCap: 240,
      /** 心跳时间戳，驱动「处理中 3.2s」「等待选择 12.4s」这类实时统计。 */
      tickNow: Date.now(),
      savingPermission: false,
      /** 本会话的审批级别覆盖；为空表示沿用设置里的默认值（新会话即此状态）。 */
      sessionPermission: '',
      /** 本会话选用的模型；同样只在会话内生效，随下一次请求递给主进程。 */
      sessionModel: null,
      modelKey: '',
      /** 圆环水位：窗口跟着本会话当前模型，用量是主进程真正要发给模型的那份估算。 */
      ctx: { ...EMPTY_CTX },
      permissions: AI_PERMISSIONS,
      /** 历史会话弹框：列表来自磁盘上的会话记录，当前会话未归档时以「live」虚拟行插在最前。 */
      historyOpen: false,
      /** 子代理详情弹窗：持的是时间线上那个节点本身，运行中打开也能跟着更新 */
      agentOpen: false,
      agentView: null,
      historyLoading: false,
      workspaceLoading: false,
      /** 会话内容正在载入（启动恢复/切换会话）：空列表时先隐藏欢迎页，避免欢迎语一闪而过 */
      sessionLoading: false,
      historyRows: [],
      /** 正在后台运行的已归档会话 id（转圈图标） */
      runningSessionIds: [],
      /** 卡在审批/反问上等用户回话的会话 id：侧栏换提醒图标，不再转圈 */
      waitingSessionIds: [],
      runningConvs: {},
      /** 各会话最后查看时的 updatedAt；之后有新内容且未再查看才显示绿点 */
      seenRecords: {},
      historyAsset: null,
      historyKeyword: '',
      historySort: 'time',
      editingId: '',
      editingTitle: '',
      archiveBusy: false,
      /** 这条对话对应的记录文件；空表示还没归档过。 */
      recordId: '',
      sessionTitle: '',
      /** 多机目标选择弹窗（首页资产选择器）显隐。 */
      targetDlg: { visible: false },
      convKey: '',
      /** 切走后仍在后台跑的会话快照，按 convKey 存放（含 convKey），点它可切回；done 落记录后清除。
       *  必须是字典而不是单槽：工作台可能同时有多场未落盘的会话，单槽会被后离开的那场顶掉，
       *  先离开的会话直接从侧栏消失。 */
      liveRows: {},
      /** 按会话身份保管的输入草稿（文字 + 待发附件）：切走再切回能接着写，不会串到别的会话 */
      drafts: {},
      /** 最近一份「尚未发送、只有草稿」的会话身份：点「+」优先回到它，而不是新建空白。
       *  发送时（输入框清空 / record 事件）即清掉；只认工作台，内嵌面板没有草稿工作区概念。 */
      draftSlotKey: '',
      /** 按会话身份保管的排队消息：切走/切回时不串会话、不丢消息 */
      queuedByConv: {},
      // 会话右键菜单：x/y 为定位于视口的坐标，row 为目标行（不含 live 行）
      sessMenu: { visible: false, x: 0, y: 0, row: null },
      /** 工作台左侧栏宽度：拖拽分隔条调整，区间收在 [180, 460] */
      sideWidth: this.defaultSideWidth,
    };
  },
  computed: {
    ...streamingComputed,
    ...approvalComputed,
    ...modelComputed,
    ...targetScopeComputed,
    ...conversationsComputed,
    available() {
      // 工作台不依赖 SSH 会话握手：0 目标也能聊天，执行类工具由主进程报错引导选资产
      return !!(this.sessionId && (this.workspace || this.connected));
    },

    capStyle() {
      return { maxHeight: this.actCap + 'px' };
    },

    ai() {
      const settings = store.snapshot.settings || {};
      return settings.ai || {};
    },

    errorText() {
      if (!this.error) return '';
      const key = 'err.' + this.error.code;
      const mapped = t(key);
      if (mapped === key) return this.error.message || t('err.AI_REQUEST');
      // AI_REQUEST 是个大口袋：真正的原因只在 message 里，别用「请求失败」把它盖掉
      if (this.error.code === 'AI_REQUEST' && this.error.message) return this.error.message;
      return mapped;
    },

    errorNeedsSettings() {
      return ['AI_NO_SERVICE', 'AI_NO_MODEL', 'AI_NO_KEY', 'AI_AUTH', 'AI_URL', 'AI_REDIRECT', 'AI_VISION'].includes(this.error && this.error.code);
    },
  },
  watch: {
    sessionId() {
      this.clearConversation();
    },
    connected() {
      this.clearConversation();
    },
    /** 会话区节点是 v-if 出来的，连上之后才有实测高度可依。 */
    available(val) {
      if (val) this.$nextTick(() => this.observeLog());
    },
    /** 收起只藏不销毁；重新显示时容器恢复布局可能夹回滚动位置，强制保持跟随后贴底。 */
    open(val) {
      if (!val) return;
      this.$nextTick(() => {
        this.observeLog();
        this.follow = true;
        this.scrollToEnd();
      });
    },
    /** 宿主半圆要显示「正在跑」的提示点；心跳只在回合进行中走。 */
    running(val) {
      this.$emit('running-change', val);
      this.setTicker(val);
    },
    /** 设置里改了服务或默认模型后，面板的下拉要跟着落到一个真实存在的选项上。 */
    modelGroups() {
      const alive = this.modelGroups.some((g) => g.options.some((o) => o.key === this.modelKey));
      if (!alive) this.pickDefaultModel();
    },
  },
  created() {
    this._offEvent = null;
    this._lastSent = {};
    this._workspaceConnections = new Map();
    this._workspaceReconnectAvailable = new Set();
    this._workspaceTouched = false;
    this._draftTimer = null;
    this._savedDraftKeys = new Set();
    this._deletedConvs = new Set();
    this._restoredConvs = new Map();
    this._terminalRevision = 0;
    this._aiLibraryRevision = store.aiLibraryRevision;
    this._flushDraft = () => this.flushDraft();
    // 正在发给主进程、还没被接手的提问：切走再切回时用它补视图，主进程落盘后作废
    // 按会话身份存放：并行会话可能同时卡在建连间隙里，单槽会让先发的那条提问再也补不回来
    this._pendingSends = {};
    this._historyLoad = null;
    this._historyFloor = null;
    // 被用户手动停止过的会话：排队消息暂停自动续发，避免「刚停下又自己开一轮」
    this._holdQueues = {};
    this._queueSeq = 0;
    this._disposed = false;
    this.newLiveScope();
    this._tick = null;
    this._ro = null;
    this._thinkPending = false;
    this._bodyPending = false;
    this._typeBufs = new Map();
    this._typeTimer = null;
    this._typeDrain = false;
    // 右键菜单的全局监听用稳定引用，卸载时才能精确摘除
    this._sessMenuClose = (e) => {
      const el = this.$refs.sessMenuEl;
      if (el && (e.target === el || el.contains(e.target))) return;
      this.closeSessMenu();
    };
    this._sessMenuEsc = (e) => { if (e.key === 'Escape') this.closeSessMenu(); };
    this._sessMenuBlur = () => this.closeSessMenu();
    this.subscribe();
    this.clearConversation();
    // 工作台启动后要等会话列表和历史回包才知道该显示哪一场，先别让首屏把欢迎页露出来
    if (this.workspace) this.sessionLoading = true;
  },
  mounted() {
    this.scrollToEnd();
    this.observeLog();
    // 工作台的会话列表常驻侧栏：进页面就得有数据，不依赖用户点开历史弹窗。
    // 没有进行中的现场时默认打开最近一次会话，而不是停在一张空白的新会话页。
    if (this.workspace) {
      window.addEventListener('beforeunload', this._flushDraft);
      const keyAtMount = this.convKey;
      Promise.resolve(this.refreshHistory()).then(() => {
        // 拉列表期间用户已经新建会话/开始输入就别再插手：顶掉空会话后，
        // 这条提问会发进刚打开的旧会话，回答也就串到别人名下
        if (this._disposed || this._loadSeq || this._workspaceTouched || this.items.length || this.recordId
          || this.convKey !== keyAtMount || this.input.trim() || this.attachments.length) return null;
        const latest = this.historyRowsView
          .filter((s) => !s.isLive)
          .slice()
          .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))[0];
        if (latest && latest.id) return this.loadSession(latest);
        return null;
      }).finally(() => {
        // 已经触发过 loadSession 的由它自己收尾；这里只负责“确实没有会话可开”的情况
        if (!this._disposed && this.convKey === keyAtMount && !this._loadSeq) this.sessionLoading = false;
      });
    }
  },
  beforeUnmount() {
    window.removeEventListener('beforeunload', this._flushDraft);
    if (this._aiLibraryRevision === store.aiLibraryRevision) this.flushDraft();
    else clearTimeout(this._draftTimer);
    this._disposed = true;
    if (this._railRaf) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this._railRaf);
      else clearTimeout(this._railRaf);
      this._railRaf = 0;
    }
    if (!this.workspace) this.clearAttachments();
    this.setTicker(false);
    this.stopTypewriter();
    if (this._ro) {
      this._ro.disconnect();
      this._ro = null;
    }
    if (this._offEvent) {
      this._offEvent();
      this._offEvent = null;
    }
    if (this._offAiState) {
      this._offAiState();
      this._offAiState = null;
    }
    this.closeSessMenu();
  },
  methods: {
    ...turnEvents,
    ...streaming,
    ...approval,
    ...attachments,
    ...send,
    ...model,
    ...targetScope,
    ...restore,
    ...conversations,
    ...drafts,
    toolName, pinTitle, dayKey,
    toggleBlock(row, key, open) {
      row.blk[key] = open;
      if (open) this.stick();
    },
    openAgent(node) {
      this.agentView = node;
      this.agentOpen = true;
    },
    toggleAgentEntry(entry) {
      entry.open = !entry.open;
      if (entry.open) this.$refs.agentDialog?.scrollAgentLog();
    },
    subscribe() {
      if (this._offEvent || !api.onAiEvent) return;
      this._offEvent = api.onAiEvent((ev) => {
        if (this._disposed || !ev) return;
        if (ev.type === 'sessions-restored') {
          this.onSessionsRestored(ev.records);
          return;
        }
        if (ev.sessionId !== this.sessionId) return;
        if (ev.type === 'hostHealth') {
          const checked = new Set(ev.checked || []);
          this.degradedAiSessions = [...this.degradedAiSessions.filter((id) => !checked.has(id)), ...(ev.degraded || [])];
          return;
        }
        // 审批/反问的出现与解除要让侧栏图标跟着在「转圈」和「铃铛」之间切换：
        // 列表接口不会主动推送，靠下一个事件顺手刷一把，否则会一直停在旧图标上
        if (['approval', 'approval-resolved', 'ask', 'ask-resolved'].includes(ev.type)) this.refreshHistory(true);
        // 工作台并行会话：其他会话（后台跑着的）事件不能灌进当前视图，只同步侧栏
        if (this.workspace && ev.convKey && ev.convKey !== this.convKey) {
          this.noteDispatched(ev);
          if (ev.type === 'record' || ev.type === 'title') {
            if (ev.type === 'record') this.markConvRunning(ev.convKey, ev.recordId);
            this.refreshHistory(true);
          }
          if (ev.type === 'done') {
            // 后台会话结束：它的转圈先就地收掉，列表刷新只是兜底
            this.markConvIdle(ev.recordId, ev.convKey);
            // 只有真的落了记录才撤掉 live 快照行；失败的回合没记录，行还得留着供切回
            if (ev.recordId && this.liveRows[ev.convKey]) delete this.liveRows[ev.convKey];
            // 没落记录的失败回合：快照行留着，但必须收掉「还在跑」的转圈，否则一直转
            else if (this.liveRows[ev.convKey]) {
              this.liveRows[ev.convKey] = { ...this.liveRows[ev.convKey], running: false };
            }
            delete this._lastSent[ev.convKey];
            // 后台会话收尾不亮列表 loading：用户正在看别的会话，整列闪一下很突兀
            this.refreshHistory(true);
          }
          return;
        }
        this.receiveConversationEvent(ev);
      });
      // AI 后台通道与终端会话共用 ssh:state 广播：按 sessionId 回填 chips 的状态点
      if (api.onSshState && !this._offAiState) {
        this._offAiState = api.onSshState((ev) => {
          if (this._disposed || !ev || !ev.sessionId) return;
          for (const [assetId, s] of Object.entries(store.aiSessions)) {
            if (!s || s.sessionId !== ev.sessionId) continue;
            if (ev.type === 'ready') s.state = 'ready';
            else if (ev.type === 'ended' || ev.type === 'error') {
              s.state = 'error';
              if (this.workspace && this._workspaceReconnectAvailable.delete(assetId)
                && (this.scopeAll || Object.entries(store.aiTargets).some(([key, ids]) => key.startsWith('ws:') && ids.includes(assetId)))) {
                this.connectWorkspaceTarget(assetId, true);
              }
            }
          }
        });
      }
    },

    toggleNode(node) {
      node.open = !node.open;
      if (!node.open) return;
      this.stick();
      // 手动展开时输出块直接落到末尾：与处理中的贴底行为一致，结果/错误都在结尾
      this.$nextTick(() => {
        // 组件模板有 el-image-viewer 这个根级兄弟，是 Vue3 多根组件，$el 是占位锚点而非元素；
        // 查询目标都在会话区里，一律用 logEl 起查
        const root = this.$refs.logEl;
        if (!root || !root.querySelector) return;
        const el = root.querySelector('.cmd-out[data-out-key="' + node.key + '"]')
          || root.querySelector('.think-text[data-think-key="' + node.key + '"]');
        if (el) el.scrollTop = el.scrollHeight;
      });
    },

    /** 侧栏宽度拖拽：mousedown 起挂全局 mousemove/mouseup，拖完摘掉并清掉全局拖拽态 */
    startSideResize(e) {
      const startX = e.clientX;
      const startW = this.sideWidth;
      const onMove = (ev) => {
        this.sideWidth = Math.min(500, Math.max(220, startW + (ev.clientX - startX)));
      };
      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        document.body.classList.remove('ws-col-resizing');
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
      document.body.classList.add('ws-col-resizing');
    },

    /** 渲染端自己抛的错（参数拼装、桥接缺失、克隆失败）主进程看不到，落一行日志才查得动。 */
    logFail(scope, e, meta) {
      if (!api.logWrite) return;
      try {
        Promise.resolve(api.logWrite({
          level: 'error',
          source: 'ai-ui',
          message: 'ai ' + scope + ' failed',
          meta: {
            code: (e && e.code) || '',
            message: String((e && e.message) || e || '').slice(0, 300),
            ...(meta || {}),
          },
        })).catch(() => {});
      } catch (_) { /* 日志失败不能影响交互 */ }
    },

    openSettings() {
      store.settingsDialog = true;
    },
  },
};
</script>

<style scoped src="@/src/components/panels/ai/history/sidebar.css"></style>
<style scoped src="@/src/components/panels/ai/messages/viewport.css"></style>
<style scoped>
.mono { font-family: var(--font-mono); }
.ai-panel {
  flex: 1;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg-app);
}
/* 工作台壳：左侧会话栏 + 右侧对话区，与终端内嵌壳（纯对话区）的布局分野。
   工作台是整页视图，内容面用 --bg-panel、侧栏退回 --bg-app：两层灰阶靠 1px 发丝线分隔，
   内嵌面板没有侧栏，整块仍旧是画布色 */
.ai-panel.is-workspace {
  flex-direction: row;
  background: var(--bg-panel);
}
.ws-body {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: transparent;
}
.ws-top {
  display: flex;
  align-items: center;
  max-width: 100%;
  gap: 8px;
}
.ws-top-title {
  min-width: 0;
  font-size: calc(13px * var(--fs-scale));
  font-weight: 600;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.panel-head {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 10px 9px 12px;
  border-bottom: 1px solid color-mix(in srgb, var(--border) 70%, transparent);
  background: var(--bg-panel);
}
.head-logo { color: var(--accent); font-size: calc(14px * var(--fs-scale)); }
.panel-title { font-size: calc(13px * var(--fs-scale)); font-weight: 700; letter-spacing: 0.4px; color: var(--accent); }
.panel-host { flex: 1; min-width: 0; font-size: calc(11px * var(--fs-scale)); color: var(--text-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: right; }
/* 多机范围时头部只补一枚 +N 徽标：指示作用范围，不带交互入口 */
.panel-host-badge { flex: none; font-size: calc(11px * var(--fs-scale)); line-height: 15px; padding: 0 6px; border-radius: var(--r-pill); background: var(--accent); color: var(--on-solid); }
.panel-ghost,
.panel-close {
  border: none;
  background: none;
  color: var(--text-3);
  cursor: pointer;
  width: 22px;
  height: 22px;
  border-radius: var(--r-ctl);
  font-size: calc(14px * var(--fs-scale));
  line-height: 1;
  flex: none;
}
.panel-ghost:hover,
.panel-close:hover { background: var(--bg-hover); color: var(--text); }
.ai-error {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px 6px 12px;
  font-size: calc(12px * var(--fs-scale));
  color: var(--danger);
  background: color-mix(in srgb, var(--danger) 10%, transparent);
  border-bottom: 1px solid color-mix(in srgb, var(--border) 70%, transparent);
}
.ai-error-text { flex: 1; min-width: 0; }
.ai-error-link { color: var(--accent); cursor: pointer; white-space: nowrap; }
.ai-error-link:hover { text-decoration: underline; }
.ai-offline {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 0 18px;
  color: var(--text-3);
  font-size: calc(13px * var(--fs-scale));
  line-height: 1.7;
  text-align: center;
}
.ai-offline .el-icon { font-size: calc(22px * var(--fs-scale)); }
</style>

<style>
/* 历史会话弹框：append-to-body 后节点不在本组件作用域内，只管弹窗骨架；
   会话行渲染已抽到 AiSessionList（弹窗与工作台侧栏共用），行级样式随组件走。
   头/脚高度与内边距沿用 main.css 的弹窗骨架（52/56px），这里只把正文改成无纵向内边距。 */
.ai-hist { display: flex; flex-direction: column; max-height: 84vh; }
.ai-hist .el-dialog__body { flex: 1; min-height: 0; display: flex; flex-direction: column; padding: 0 20px; }
.ai-hist .hist-head { display: flex; align-items: baseline; gap: 10px; padding-right: 24px; }
.ai-hist .hist-title { font-size: calc(16px * var(--fs-scale)); font-weight: 600; color: var(--text); }
.ai-hist .hist-sub { font-size: calc(11px * var(--fs-scale)); color: var(--text-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ai-hist .hist-tools { flex: none; display: flex; align-items: center; gap: 8px; padding: 12px 0 10px; border-bottom: 1px solid color-mix(in srgb, var(--border) 70%, transparent); }
.ai-hist .hist-search { width: 220px; }
.ai-hist .hist-sort { width: 96px; }
.ai-hist .hist-count { margin-left: auto; font-size: calc(11px * var(--fs-scale)); color: var(--text-3); white-space: nowrap; }
.ai-hist .hist-list { flex: none; height: 430px; overflow-y: auto; padding: 4px 0 10px; }
.ai-hist .hist-foot { display: flex; align-items: center; justify-content: flex-end; }
</style>
