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
        <div v-for="row in items" :key="row.key" v-memo="rowMemo(row)" class="ai-item" :data-row-key="row.key">
          <template v-if="row.kind === 'user' || row.kind === 'steer'">
            <div v-if="row.editing" class="msg-edit">
              <el-input
                v-model="row.editText"
                type="textarea"
                :autosize="{ minRows: 2, maxRows: 12 }"
                :maxlength="8000"
                resize="none"
                class="msg-edit-input"
                @keydown.enter.exact.prevent="submitEdit(row)"
                @keydown.esc.prevent="cancelEdit(row)"
              />
              <div class="msg-edit-foot">
                <span class="msg-edit-note">{{ $t('ai.editHint') }}</span>
                <el-button size="small" @click="cancelEdit(row)">{{ $t('msg.cancel') }}</el-button>
                <el-button type="primary" size="small" :disabled="!String(row.editText || '').trim()" @click="submitEdit(row)">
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
                  @click="a.kind !== 'image' && openAttachment(a)"
                >
                  <el-image
                    v-if="a.kind === 'image'"
                    class="att-thumb"
                    :src="a.preview"
                    fit="cover"
                    @click.stop="showImageViewer(a)"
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
              <button type="button" class="msg-tool" :title="$t('ai.copyMsg')" @click="copyMessage(row)">
                <el-icon><DocumentCopy /></el-icon>
              </button>
              <button type="button" class="msg-tool" :title="$t('ai.editMsg')" :disabled="!canEdit(row)" @click="startEdit(row)">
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
              <!-- 计划卡：模型维护的多步任务，直接平铺在时间线上，不折进过程块 -->
              <div v-else-if="seg.t === 'todo'" class="todo-card">
                <div class="todo-head">
                  <span class="todo-badge"><el-icon><List /></el-icon></span>
                  <span class="todo-title">{{ $t('ai.todoTitle') }}</span>
                  <span class="todo-count mono">{{ todoDone(seg.node) }}/{{ (seg.node.todos || []).length }}</span>
                </div>
                <div class="todo-bar"><i :style="{ width: todoPct(seg.node) + '%' }"></i></div>
                <div class="todo-rows">
                  <div v-for="(t, ti) in seg.node.todos" :key="ti" class="todo-row" :class="['is-' + t.status, { 'is-live': running }]">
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
              <!-- 子代理入口：只留一行「机器人 + 探查 Agent | 任务」，步骤与结论点开弹窗再看，时间线不被刷满 -->
              <button
                v-else-if="seg.t === 'agent'"
                type="button"
                class="agent-row"
                :class="'is-' + (seg.node.state || 'running')"
                :title="$t('ai.agentOpen')"
                @click="openAgent(seg.node)"
              >
                <svg-icon class="agent-ico" name="agent" :size="13" />
                <span class="agent-name">{{ $t('ai.agentTitle') }}</span>
                <span class="agent-sep">|</span>
                <span class="agent-task" :title="seg.node.task">{{ agentRowText(seg.node) }}</span>
                <el-icon v-if="['queued', 'running'].includes(seg.node.state)" class="is-loading agent-spin"><Loading /></el-icon>
                <el-icon class="agent-arrow"><ArrowRight /></el-icon>
              </button>
              <div v-else class="blk" :class="blkLive(row, seg) ? 'is-live' : 'is-done'">
                <button type="button" class="turn-head" @click="toggleBlk(row, seg)">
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
                        <button type="button" class="act-head" :aria-expanded="Boolean(n.open)" @click="toggleNode(n)">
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

    <!-- 子代理详情：从时间线上的入口点开，步骤与结论都在这里看，不占对话区 -->
    <el-dialog v-model="agentOpen" width="880px" top="7vh" class="ai-agent" append-to-body>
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
              <button type="button" class="act-head" @click="toggleAgentEntry(e)">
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
              <button type="button" class="act-head" @click="toggleAgentEntry(e)">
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
          <el-button @click="agentOpen = false">{{ $t('ai.histClose') }}</el-button>
        </div>
      </template>
    </el-dialog>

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
    <div v-if="pending" class="ai-pin">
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
          v-model="pending.editCommand"
          type="textarea"
          :autosize="{ minRows: 2, maxRows: 6 }"
          class="approve-edit"
        />
        <div v-else class="cmd-line mono">{{ pending.command }}</div>
        <button
          v-if="!pending.editing && pending.name === 'run_command'"
          type="button"
          class="link-btn"
          @click="editApproval(pending)"
        >{{ $t('ai.approveEdit') }}</button>
        <button v-else-if="pending.editing" type="button" class="link-btn" @click="cancelApprovalEdit(pending)">
          {{ $t('ai.approveEditCancel') }}
        </button>
      </template>
      <div v-if="pending.reason" class="step-note">{{ pending.reason }}</div>
      <div v-if="pending.nk === 'ask'" class="ask-btns">
        <el-button type="primary" size="small" @click="decide(pending, 'allow')">
          {{ pending.editing ? $t('ai.approveRunEdited') : $t('ai.approveAllow') }}
        </el-button>
        <el-button v-if="pending.save && pending.save.length && !pending.editing" size="small" @click="decide(pending, 'always')">
          {{ $t(workspace ? 'ai.approveAlwaysSession' : 'ai.approveAlways') }}
        </el-button>
        <el-button size="small" @click="decide(pending, 'deny')">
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
          @click="pick(pending, o)"
        >
          <span class="k">{{ i + 1 }}</span>{{ o }}
        </button>
        <div class="choice-other">
          <el-input
            v-model="pending.other"
            :placeholder="$t('ai.choiceOtherPh')"
            @keyup.enter="submitOther(pending)"
          />
          <el-button type="primary" :disabled="!String(pending.other || '').trim()" @click="submitOther(pending)">
            {{ $t('ai.choiceOtherSend') }}
          </el-button>
        </div>
      </div>
    </div>

    <!-- 资产执行范围：工作台常驻（未选资产时是「全部资产」），内嵌面板选了额外资产才出现。
         范围条只摆 chips、不写计数描述，且只占一行——放不下的收进 +N，
         不折行也不用横向滚动条。目标通过输入框的「+」增删，状态点由 ssh:state 驱动 -->
    <div v-if="workspace || targetChips.length > 1" class="ai-targets">
      <div class="tg-row">
        <div ref="chipWrap" class="tg-chips">
          <span
            v-for="t in scopeChips"
            :key="t.assetId"
            class="t-chip"
            :class="{ 'is-cur': t.cur }"
          >
            <span v-if="!t.noTag" class="tg-dot" :class="t.state" :title="$t('conn.' + t.state)"></span>
            <span class="tg-name mono" :title="t.name">{{ t.name }}</span>
            <span v-if="t.cur && !t.noTag" class="tg-cur">{{ $t('ai.targetsCurrent') }}</span>
            <span
              v-else-if="!t.noTag"
              class="tg-x"
              :title="$t('ai.targetsRemove')"
              @click="removeTarget(t.assetId)"
            ><el-icon :size="10"><Close /></el-icon></span>
          </span>
          <el-tooltip
            v-if="chipOverflow > 0"
            placement="top"
            :content="scopeChips.map((t) => t.name).join('、')"
          >
            <span class="t-chip is-more mono">+{{ chipOverflow }}</span>
          </el-tooltip>
        </div>
      </div>
    </div>

    <div v-if="available" class="ai-input">
      <div v-if="queued.length" class="ai-queue">
        <div v-for="(q, i) in queued" :key="q.id" class="ai-queue-row">
          <span class="q-no mono">{{ i + 1 }}</span>
          <span class="q-text">{{ q.text }}</span>
          <button
            v-if="q.attachments && q.attachments.length"
            type="button"
            class="q-btn q-att-btn"
            :title="q.attachments.map((a) => a.name).join('、')"
            @click="showQueuedAttachments(q)"
          >
            <el-icon class="q-att"><Paperclip /></el-icon>
            <span class="q-att-n mono">{{ q.attachments.length }}</span>
          </button>
          <button type="button" class="q-btn" :title="$t('ai.queueSteer')" @click="steerQueued(q)">
            <el-icon><Promotion /></el-icon>
          </button>
          <button type="button" class="q-btn" :title="$t('ai.queueEdit')" @click="editQueued(q)">
            <el-icon><EditPen /></el-icon>
          </button>
          <button type="button" class="q-btn" :title="$t('ai.queueRemove')" @click="removeQueued(q)">
            <el-icon><Close /></el-icon>
          </button>
        </div>
      </div>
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
            @click="a.kind !== 'image' && openAttachment(a)"
          >
            <el-image
              v-if="a.kind === 'image'"
              class="att-thumb"
              :src="a.preview"
              fit="cover"
              @click.stop="showImageViewer(a)"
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
              @click.stop="removeAttachment(a)"
            >
              <el-icon><Close /></el-icon>
            </button>
          </div>
        </div>
        <textarea
          ref="boxEl"
          v-model="input"
          @input="scheduleDraft($event)"
          class="ai-box-input"
          rows="4"
          :style="boxInputStyle"
          :disabled="workspaceLoading"
          :placeholder="$t(running ? 'ai.placeholderBusy' : 'ai.placeholder')"
          @focus="boxFocused = true"
          @blur="boxFocused = false; flushDraft()"
          @keydown="onKeydown"
          @paste="onPaste"
        ></textarea>
        <div class="ai-bar">
          <el-dropdown trigger="click" placement="top-start" @command="onPlusCommand">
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
          <el-dropdown trigger="click" placement="top-start" :disabled="workspaceLoading" @command="setPermission">
            <button type="button" class="bar-btn" :class="'perm-' + permission">
              <el-icon><component :is="permissionIcon" /></el-icon>{{ $t('ai.perm.' + permission) }}<el-icon class="bar-caret"><ArrowDown /></el-icon>
            </button>
            <template #dropdown>
            <el-dropdown-menu class="ai-drop">
              <el-dropdown-item v-for="p in permissions" :key="p.id" :command="p.id" :disabled="savingPermission">
                <div class="drop-item" :class="{ on: p.id === permission }">
                  <el-icon><component :is="p.icon" /></el-icon>
                  <span>{{ $t('ai.perm.' + p.id) }}</span>
                  <el-tooltip :content="$t('ai.permDesc.' + p.id)" placement="right">
                    <el-icon class="drop-info"><InfoFilled /></el-icon>
                  </el-tooltip>
                </div>
              </el-dropdown-item>
            </el-dropdown-menu>
            </template>
          </el-dropdown>
          <span class="ai-bar-space"></span>
          <el-select
            :model-value="modelKey"
            :disabled="workspaceLoading"
            class="model-select"
            :class="{ 'is-open': modelOpen }"
            :placeholder="$t('ai.model')"
            placement="top"
            @visible-change="modelOpen = $event"
            @change="setModel"
          >
            <el-option-group v-for="g in modelGroups" :key="g.label" :label="g.label">
              <el-option v-for="m in g.options" :key="m.key" :label="m.label" :value="m.key" />
            </el-option-group>
          </el-select>
          <el-popover v-if="ctx.window" placement="top" trigger="click" :width="244">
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
              <el-button class="ctx-compact" :disabled="running || !items.length" :loading="compacting" @click="compactNow">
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
            @click="cancel()"
          >
            <el-icon v-if="stopping" class="is-loading"><Loading /></el-icon>
            <el-icon v-else><VideoPause /></el-icon>
          </button>
          <button
            type="button"
            class="send-btn"
            :title="$t(running ? 'ai.queueSendTip' : 'ai.sendTip')"
            @click="send()"
          >
            <el-icon><Promotion /></el-icon>
          </button>
        </div>
      </div>
    </div>
    </div><!-- /ws-body -->
  </div>
  <el-image-viewer v-if="viewerOpen" :url-list="viewerList" @close="viewerOpen = false" />
</template>

<script>
import { ElImageViewer, ElMessageBox } from 'element-plus';
import { api, unwrap, store, setAiTargets, setAiSession, dropAiSession, releaseAiTarget, releaseAiTargets, retainWorkspaceTargetTransport, aiTargetRefCount, findAsset, sshAssets } from '@/src/store';
import { t } from '@/src/i18n';
import { AI_PERMISSIONS } from '@/src/constants';
import { computed } from 'vue';
import AiMarkdown from '@/src/components/common/AiMarkdown.vue';
import HomeAssetPickerDialog from '@/src/components/home/HomeAssetPickerDialog.vue';
import AiSessionList from '@/src/components/panels/AiSessionList.vue';
import { isElementIcon } from '@/src/lib/icons';
import {
  nextKey, nextUserId, pad2, clip, fmtS, fmtK, fmtBytes,
  isUserRow, EMPTY_CTX, newTurn, splitSegments, isBadStep, closeTurn, rowsFromRecord,
} from '@/src/lib/aiSession';

const LINE_LIMIT = 120;
const BOX_MIN_H = 88;
const DAY_MS = 86400000;
const CAP_RATIO = 0.42;
const CAP_MIN = 140;
const TICK_MS = 200;
/** 占位行先显示 3 秒再出秒表：几百毫秒就结束的请求跳着读数反而显得慢。 */
const LIVE_TIMER_MS = 3000;
/** 执行目标上限：与主进程 aiManager 的 TARGET_CAP 一致，超出部分提示分批。 */
const TARGET_CAP = 16;
/** 打字机节拍：流式分片整块追加会一顿一顿，这里把积压按拍匀速放出。 */
const TYPE_TICK_MS = 16;
const ATT_LIMIT = 6;
const ATT_ERROR_KEYS = {
  AI_ATTACH_TOO_LARGE: 'ai.attTooLarge',
  AI_ATTACH_BINARY: 'ai.attBinary',
  AI_ATTACH_LIMIT: 'ai.attLimit',
};
/** 没有命令行可显示的工具，过程行头部用本地化工具名。 */
const TOOL_LABELS = {
  verify: 'ai.toolVerify',
  run_checks: 'ai.toolRunChecks',
  job_list: 'ai.toolJobList',
  job_status: 'ai.toolJobStatus',
  query_evidence: 'ai.toolEvidence',
  run_workflow: 'ai.toolWorkflow',
  run_command: 'ai.toolRunCmd',
  wait: 'ai.toolWait',
  cancel: 'ai.toolCancel',
  read_terminal_screen: 'ai.toolReadScreen',
  read_file: 'ai.toolReadFile',
  grep: 'ai.toolGrep',
  write_file: 'ai.toolWriteFile',
  edit_file: 'ai.toolEditFile',
  web_search: 'ai.toolWebSearch',
  list_dir: 'ai.toolListDir',
  upload_file: 'ai.toolUploadFile',
  download_file: 'ai.toolDownloadFile',
  fetch_url: 'ai.toolFetchUrl',
  copy_between_hosts: 'ai.toolCopyHosts',
};
/** 过程行每个工具的图标：Element Plus 组件名（main.js 已全量注册）或 public/icons 里的自有 SVG 名；
 * 新工具与 TOOL_LABELS 各加一条。选型注意：Cpu/Monitor 这类底部带引脚/底座的字形视觉重心偏上，与文字对不齐。 */
const TOOL_ICONS = {
  verify: 'DocumentChecked',
  run_checks: 'List',
  job_list: 'Tickets',
  job_status: 'Timer',
  query_evidence: 'Search',
  run_workflow: 'Operation',
  run_command: 'terminal',
  wait: 'Timer',
  cancel: 'CircleClose',
  read_terminal_screen: 'View',
  read_file: 'Document',
  grep: 'Search',
  write_file: 'DocumentAdd',
  edit_file: 'EditPen',
  web_search: 'Search',
  list_dir: 'Folder',
  upload_file: 'Upload',
  download_file: 'Download',
  fetch_url: 'Link',
  copy_between_hosts: 'Sort',
};

export default {
  name: 'AiAssistantPanel',
  emits: ['close', 'running-change', 'need-input'],
  components: { AiMarkdown, ElImageViewer, HomeAssetPickerDialog, AiSessionList },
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
      dragOver: false,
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
      boxFocused: false,
      boxHeight: 0,
      boxDragging: false,
      savingPermission: false,
      /** 本会话的审批级别覆盖；为空表示沿用设置里的默认值（新会话即此状态）。 */
      sessionPermission: '',
      /** 本会话选用的模型；同样只在会话内生效，随下一次请求递给主进程。 */
      sessionModel: null,
      modelKey: '',
      /** 下拉展开状态：胶囊底色只在悬停或展开时出现，收起后不残留。 */
      modelOpen: false,
      /** 圆环水位：窗口跟着本会话当前模型，用量是主进程真正要发给模型的那份估算。 */
      ctx: { ...EMPTY_CTX },
      permissions: AI_PERMISSIONS,
      /** 历史会话弹框：列表来自磁盘上的会话记录，当前会话未归档时以「live」虚拟行插在最前。 */
      historyOpen: false,
      /** 子代理详情弹窗：持的是时间线上那个节点本身，运行中打开也能跟着更新 */
      agentOpen: false,
      agentView: null,
      /** 子代理过程流是否贴着底部：用户往上翻时不再自动跟滚 */
      agFollow: true,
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
      /** chips 两行折叠后藏掉的枚数；0 表示全部可见。 */
      chipOverflow: 0,
      /** 工作台左侧栏宽度：拖拽分隔条调整，区间收在 [180, 460] */
      sideWidth: this.defaultSideWidth,
    };
  },
  computed: {
    available() {
      // 工作台不依赖 SSH 会话握手：0 目标也能聊天，执行类工具由主进程报错引导选资产
      return !!(this.sessionId && (this.workspace || this.connected));
    },
    /**
     * 目标范围的存储键——会话隔离的关键：
     * - 内嵌面板按宿主页签 tab.id（SSH 会话 id 重连后会换，tab 与页签同寿命）；
     * - 工作台始终用同一个会话 ID。
     * 工作台里 A 会话限定的资产不再影响 B 会话。
     */
    scopeKey() {
      if (!this.workspace) return this.tabId || this.sessionId;
      return this.convKey;
    },

    /** 本会话的多机作用范围：store.aiTargets 以 scopeKey 记录，值是目标资产 id（不含宿主）。 */
    targetIds() {
      return store.aiTargets[this.scopeKey] || [];
    },
    /** chips 渲染行：宿主打头，连接就绪时另核对执行通道。 */
    targetChips() {
      const hostId = this.tabId || this.sessionId;
      const host = store.tabs.find((tb) => tb.id === hostId);
      const chips = [];
      if (host && host.assetId) {
        chips.push({
          assetId: host.assetId, name: host.assetName || host.host || host.assetId,
          state: this.degradedAiSessions.includes(this.sessionId) ? 'error' : 'ready', cur: true,
        });
      }
      for (const assetId of this.targetIds) {
        if (host && assetId === host.assetId) continue;
        const hit = findAsset(assetId);
        const asset = hit && hit.asset;
        const s = store.aiSessions[assetId];
        chips.push({
          assetId,
          name: (asset && (asset.name || asset.host)) || assetId,
          state: s && !this.degradedAiSessions.includes(s.sessionId) ? s.state : 'error',
          cur: false,
        });
      }
      return chips;
    },
    /** 是否默认「全部资产」范围（工作台、未固化子集）：主进程据此在提示词里声明完整范围 */
    scopeAll() {
      return !!(this.workspace && !this.targetIds.length);
    },

    /** 随提问递给主进程的额外目标：就绪后台会话的 sessionId 列表。主会话由 sessionId 自己表达。 */
    targetsPayload() {
      return this.targetIds
        .map((assetId) => store.aiSessions[assetId])
        .filter((s) => s && s.state === 'ready' && s.sessionId)
        .map((s) => s.sessionId);
    },
    /** 资产维度随提问下发，供会话落盘：失败/未就绪的目标也要带上，恢复会话时才能连回来。 */
    targetsAssetPayload() {
      return this.targetIds.map((assetId) => {
        const hit = findAsset(assetId);
        const asset = hit && hit.asset;
        return { assetId, assetName: (asset && (asset.name || asset.host)) || '' };
      });
    },
    /** 工作台的资产范围条渲染行：常驻展示。未选具体资产时是默认的「全部资产」选项——
     *  状态点取全部后台通道的聚合态；用户点「+」选定资产后即限定为所选，全部资产项随之取消。 */
    scopeChips() {
      if (!this.workspace || this.targetIds.length) return this.targetChips;
      return [{ assetId: '__all__', name: this.$t('ai.menuAllAssets'), cur: true, noTag: true }];
    },
    /** 唯一还在等人的节点（审批或反问）。回放的记录早已带结论，不会命中这里。 */
    pending() {
      for (let i = this.items.length - 1; i >= 0; i--) {
        const row = this.items[i];
        if (row.kind !== 'turn') continue;
        for (let j = row.nodes.length - 1; j >= 0; j--) {
          const n = row.nodes[j];
          if (n.nk === 'ask' && !n.decided) return n;
          if (n.nk === 'choice' && n.state === 'waiting') return n;
        }
      }
      return null;
    },
    capStyle() {
      return { maxHeight: this.actCap + 'px' };
    },
    boxInputStyle() {
      return this.boxHeight ? { height: this.boxHeight + 'px' } : {};
    },
    ai() {
      const settings = store.snapshot.settings || {};
      return settings.ai || {};
    },
    permission() {
      return this.sessionPermission || this.ai.permission || 'auto';
    },
    permissionIcon() {
      const hit = AI_PERMISSIONS.find((p) => p.id === this.permission);
      return (hit && hit.icon) || 'QuestionFilled';
    },
    hasService() {
      return !!(this.ai.services && this.ai.services.length);
    },
    /** 模型下拉按服务分组，key 用「服务/模型」拼出来，回给主进程时再拆成两个字段。 */
    modelGroups() {
      return (this.ai.services || [])
        .filter((s) => s.models && s.models.length)
        .map((s) => ({
          label: s.name || s.baseUrl,
          options: s.models.map((m) => ({ key: s.id + '::' + m.id, label: m.alias || m.id })),
        }));
    },
    modelRef() {
      const [serviceId, modelId] = String(this.modelKey || '').split('::');
      return serviceId && modelId ? { serviceId, modelId } : null;
    },
    /** 当前会话生效模型是否支持图片输入：旧配置缺该字段一律按支持收，不能悄悄关掉入口。 */
    supportsImages() {
      const ref = this.modelRef || this.ai.defaultRef;
      if (!ref) return true;
      const svc = (this.ai.services || []).find((s) => s.id === ref.serviceId);
      const model = svc && (svc.models || []).find((m) => m.id === ref.modelId);
      return !model || model.supportImages !== false;
    },
    sessionTitleText() {
      if (this.sessionTitle) return this.sessionTitle;
      if (!this.items.length) return t('ai.sessionNew');
      const first = this.items.find((i) => i.kind === 'user');
      const text = first ? (first.text || (first.attachments || []).map((a) => a.name).join(' ')) : '';
      return text ? clip(String(text).replace(/\s+/g, ' ').trim(), 40) : t('ai.untitled');
    },
    historyAssetText() {
      const a = this.historyAsset;
      if (!a) return this.hostText;
      return [a.assetName || a.host, a.host + ':' + a.port, String(a.protocol).toUpperCase()].filter(Boolean).join(' · ');
    },
    /** 有一张审批卡或反问卡在等用户回话：此时回合仍在进行，但不是机器在跑。 */
    awaitingInput() {
      for (const i of this.items) {
        if (i.kind !== 'turn') continue;
        for (const n of i.nodes) {
          if (n.nk === 'ask' && !n.decided) return true;
          if (n.nk === 'choice' && n.state === 'waiting') return true;
        }
      }
      return false;
    },
    /** 归档过的记录加上未归档的当前对话，过滤与排序都在这里收敛，模板只管分组渲染。 */
    historyRowsView() {
      const live = this.liveRow();
      const running = new Set(this.runningSessionIds);
      const waiting = new Set(this.waitingSessionIds);
      // 归档记录带运行/未读标记：运行中转圈，完成但没再查看显示绿点
      // 后台并行会话各占一行：凡是切走时还在跑、又还没落盘的，都从 liveRows 补回来，
      // 这样同时开几场会话不会互相顶掉，也不会从列表里凭空消失
      const recRows = this.historyRows.map((s) => ({
        ...s,
        running: running.has(s.id),
        // 等用户回话的会话不转圈；上一轮失败的会话给异常图标，手动停止不算失败
        waiting: s.id === this.recordId ? this.running && this.awaitingInput : waiting.has(s.id),
        failed: !!s.lastError && s.lastError !== 'AI_CANCELED',
        // 当前正在查看的不算未读
        unread: s.id !== this.recordId && !running.has(s.id)
          && (Number(s.updatedAt) || 0) > (Number(this.seenRecords[s.id]) || 0),
      }));
      const recordKeys = new Set(recRows.map((r) => 'ws:' + r.id));
      const pending = Object.values(this.liveRows)
        .filter((r) => r && r.convKey && !recordKeys.has(r.convKey)
          && (r.convKey !== this.convKey || !live))
        .map((r) => ({ ...r, waiting: r.running && waiting.has(r.id) }));
      const rows = (live && !recordKeys.has(live.convKey) ? [live] : []).concat(pending).concat(recRows);
      // 「当前会话」只认正在看的那一场：后台跑着、只是留在侧栏占位的 live 快照行不能被高亮，
      // 否则切到历史会话后新建的那条还挂着选中脊线，看起来像两个会话同时选中。
      for (const r of rows) {
        r.isCur = r.isLive ? (r.convKey || '') === this.convKey : (!!r.id && r.id === this.recordId);
      }
      const kw = this.historyKeyword.trim().toLowerCase();
      const hit = kw
        ? rows.filter((s) => ((s.title || '') + ' ' + (s.preview || '')).toLowerCase().includes(kw))
        : rows.slice();
      if (this.historySort === 'name') {
        hit.sort((a, b) => String(a.title || t('ai.untitled')).localeCompare(String(b.title || t('ai.untitled')), 'zh'));
      } else {
        hit.sort((a, b) => b.updatedAt - a.updatedAt);
      }
      return hit;
    },
    historyCount() {
      return this.historyRowsView.length;
    },
    historyGroups() {
      const order = ['Pinned', 'Today', 'Yesterday', 'Earlier'];
      const buckets = new Map();
      for (const s of this.historyRowsView) {
        const key = s.pinned && !s.isLive ? 'Pinned' : this.dayKey(s.updatedAt);
        if (!buckets.has(key)) buckets.set(key, { key, label: t('ai.day' + key), items: [] });
        buckets.get(key).items.push(s);
      }
      return order.filter((key) => buckets.has(key)).map((key) => buckets.get(key));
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
    /** 进度条刻度：每条用户提问一个锚点；只读行身份与提问文字，不碰流式正文，避免每拍跟着重算。 */
    railAnchors() {
      const out = [];
      for (const row of this.items) {
        if (row.kind !== 'user' && row.kind !== 'steer') continue;
        const text = String(row.text || '').trim();
        const files = (row.attachments || []).map((a) => a.name).filter(Boolean).join('、');
        if (!text && !files) continue;
        out.push({ key: row.key, q: text || files });
      }
      return out;
    },
    /** 悬停刻度的预览卡片：提问原文 + 该轮第一段正文摘要，遇到下一条提问即止。 */
    railTip() {
      const a = this.railAnchors[this.railHover];
      if (!a) return null;
      const at = this.items.findIndex((r) => r.key === a.key);
      if (at < 0) return null;
      const parts = [];
      for (let i = at + 1; i < this.items.length; i += 1) {
        const r = this.items[i];
        if (r.kind === 'user' || r.kind === 'steer') break;
        if (r.kind !== 'turn') continue;
        for (const n of r.nodes || []) {
          if (n.nk === 'say' && String(n.text || '').trim()) parts.push(String(n.text).trim());
        }
        if (parts.length) break;
      }
      return { q: clip(a.q, 80), a: clip(parts.join('\n\n'), 260) };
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
    /** 目标范围变化：重算 chips 两行折叠，并重新挂容器尺寸监听。 */
    targetChips() {
      this.chipOverflow = 0;
      this.$nextTick(() => {
        this.layoutChips();
        this.setupChipObserver();
      });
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
    this._boxMove = null;
    this._boxUp = null;
    this._tick = null;
    this._ro = null;
    this._thinkPending = false;
    this._bodyPending = false;
    this._typeBufs = new Map();
    this._typeTimer = null;
    this._typeDrain = false;
    this._rowDeps = new WeakMap();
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
    // 重开面板时目标范围可能已经存在（watch 不会触发），chips 折叠要在这里补一次
    this.$nextTick(() => {
      this.layoutChips();
      this.setupChipObserver();
    });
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
    if (this._chipRO) {
      this._chipRO.disconnect();
      this._chipRO = null;
    }
    if (this._boxUp) this._boxUp();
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
    /** 模板里要判别图标走 el-icon 还是 svg-icon，模块导入不会暴露给模板，必须挂到 methods */
    isElementIcon,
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

    pickDefaultModel() {
      const groups = this.modelGroups;
      if (!groups.length) { this.modelKey = ''; return; }
      const key = (ref) => (ref && ref.serviceId ? ref.serviceId + '::' + ref.modelId : '');
      const flat = groups.reduce((all, g) => all.concat(g.options), []);
      const wanted = key(this.sessionModel) || key(this.ai.defaultRef);
      if (this.workspace && this.sessionModel) {
        this.modelKey = wanted;
        return;
      }
      const hit = flat.find((o) => o.key === wanted) || flat.find((o) => o.key === key(this.ai.defaultRef)) || flat[0];
      this.modelKey = hit.key;
    },

    /** 会话断开或换成另一条会话：旧对话不属于当前主机，直接清空，连上后再拉历史。 */
    clearConversation() {
      this._terminalRevision += 1;
      this._histSeq = (this._histSeq || 0) + 1;
      this._historyLoad = null;
      this._historyFloor = null;
      this.running = false;
      this.compacting = false;
      this.stopping = false;
      this.sessionLoading = false;
      if (!this.workspace) {
        this._pendingSends = {};
        this._lastSent = {};
        this._holdQueues = {};
      }
      this.items = [];
      this.queued = [];
      this.clearAttachments();
      this.stopTypewriter();
      this.error = null;
      this.follow = true;
      this.railHover = -1;
      this.railActive = 0;
      this.ctx = { ...EMPTY_CTX };
      this.sessionPermission = '';
      this.sessionModel = null;
      this.sessionTitle = '';
      this.recordId = '';
      this.editingId = '';
      // 换会话/断开重连：范围键跟着换新，避免旧对话的限定范围泄进新对话。
      // 工作台例外：live 槽位身份（convKey）必须保持稳定，否则后台并行会话的句柄会丢
      this.pickDefaultModel();
      if (!this.available) return;
      if (!this.workspace) this.loadHistory();
    },

    noteDispatched(ev) {
      const key = ev.convKey || '';
      if (this._pendingSends[key]?.dispatched && (ev.type === 'record' || (ev.type === 'state' && ev.running))) {
        delete this._pendingSends[key];
      }
    },

    receiveConversationEvent(ev, replay = false) {
      const load = this._historyLoad;
      const floor = this._historyFloor;
      if (Number.isSafeInteger(ev.eventSeq)) {
        if (!replay && load?.sessionId === ev.sessionId && load.convId === (ev.convKey || '') && load.seq === this._histSeq) {
          load.events.push(ev);
          return;
        }
        this.noteDispatched(ev);
        if (floor?.sessionId === ev.sessionId && floor.convId === (ev.convKey || '') && ev.eventSeq <= floor.eventSeq) return;
      } else this.noteDispatched(ev);
      this.onEvent(ev);
    },

    async loadHistory(open = false) {
      if (!this.available || !api.aiHistory) return;
      // 回包前先记住会话身份：等回包期间用户切走的话，这份历史不能灌进切过去的那场会话
      const ck = this.convKey;
      const sessionId = this.sessionId;
      // 快速来回切同一场会话会并发两个回包：只认最后一次，否则先发后到的旧快照
      // 会盖掉新数据，表现为中间几段内容凭空消失
      const seq = (this._histSeq = (this._histSeq || 0) + 1);
      const previous = this._historyLoad;
      const events = previous?.sessionId === sessionId && previous.convId === ck ? previous.events : [];
      const load = { sessionId, convId: ck, seq, events };
      this._historyLoad = load;
      this.sessionLoading = true;
      try {
        // 这里不传 modelRef：下拉此时还停在设置默认模型上，主进程按会话覆盖值回退才是这条会话真正的窗口
        const r = unwrap(await api.aiHistory({ sessionId, convId: ck, open }));
        if (this._disposed || !r || this.sessionId !== sessionId || ck !== this.convKey || seq !== this._histSeq) return;
        this.sessionPermission = r.permissionOverride || '';
        // 没有覆盖也要显式回落到默认：否则模型下拉会停留在上一条会话选过的模型上
        this.sessionModel = r.modelOverride || null;
        this.pickDefaultModel();
        this.sessionTitle = r.title || '';
        this.recordId = r.recordId || '';
        // 上一条会话的报错不该跟着切换过来
        this.error = null;
        if (open && this.workspace) this.restoreDraft(ck, r.draft, r.draftAttachments);
        // 以 record 重建已完成的轮次（后台最新进展），再把主进程给的进行中节点补成一条现场 turn
        this.items = rowsFromRecord(r.record);
        const liveNodes = this.nodesFromLive(r.liveNodes);
        if (liveNodes.length) {
          const live = newTurn(r.turnId || '');
          live.nodes = liveNodes;
          live.live = '';
          this.items.push(live);
        }
        // 切回还在跑/已完成首轮的会话不经过 applySession：范围条要按槽位（或记录）
        // 记着的目标清单还原，否则限定会话切回来显示「全部资产」、之后每轮都被收窄。
        // 只在范围表还没有本会话的表项时才还原——用户本运行期增删过就以现表为准。
        const rTargets = Array.isArray(r.targetAssets) ? r.targetAssets.map((x) => x && x.assetId).filter(Boolean) : [];
        if (open && this.workspace) {
          this.resolveTargetAssets(rTargets);
        }
        for (const s of r.steering || []) this.putSteerBubble(s, 'queued');
        this.ctx = r.context || { ...EMPTY_CTX };
        // 上一轮还在跑：优先复用 liveNodes 构造出的进行中 turn（补审批卡片），
        // 没有现场 turn 时才新起一条，避免切回后出现空白的「处理中」占位。
        this.running = !!r.running;
        this.compacting = !!r.compacting;
        if (this.workspace && this.recordId && !this.running) this.markConvIdle(this.recordId, ck);
        if (!this.running) this.stopping = false;
        if (this.running && !this.compacting) {
          const liveTurn = this.items.filter((i) => i.kind === 'turn' && i.running).pop();
          const turn = liveTurn || this.startTurn(r.turnId || '');
          // 切回正在跑的会话时，这一轮可能还没产生任何可见节点（模型还在思考、等网关首包）：
          // 补上占位提示，否则面板里只剩自己那条提问气泡，像「回答已经丢了」。
          if (!turn.live && !this.turnHasContent(turn)) {
            turn.live = this.$t('ai.liveRequest');
            turn.liveStart = Date.now();
          }
          this.hydratePending(turn, r.pending);
        }
        if (this.workspace) this.queued = this.queuedByConv[this.convKey] || [];
        // 提问还没交给主进程时，这条会话在主进程里什么都没有：只按它重建会得到一张空白页
        this.restorePendingSend(ck);
        this._historyFloor = { sessionId, convId: ck, eventSeq: r.eventSeq };
        this.follow = true;
        this.scrollToEnd();
      } catch (e) {
        if (open && !this._disposed && this.sessionId === sessionId && ck === this.convKey && seq === this._histSeq) this.reportHistoryActionError(e);
      } finally {
        if (this._historyLoad === load) {
          const active = !this._disposed && this.sessionId === sessionId && ck === this.convKey && seq === this._histSeq;
          if (active) {
            for (const event of events) this.receiveConversationEvent(event, true);
            this.sessionLoading = false;
          }
          this._historyLoad = null;
          if (active && !this.running) this.flushQueue();
        }
      }
    },

    /**
     * 补回「在途提问」：发消息前要先让「全部资产」的后台通道就绪（异步、可能要几秒），
     * 这段间隙里主进程还没建会话槽位，切走再切回按主进程重建就只剩空白页。
     * 按发起时记下的消息 id 判断主进程是否已经接手：record 里已有同一个 id 就不再补。
     */
    restorePendingSend(ck) {
      const pend = this._pendingSends && this._pendingSends[ck || ''];
      if (!pend || pend.convKey !== (ck || '')) return;
      if (this.items.some((row) => isUserRow(row) && row.id === pend.id)) return;
      this.items.push({
        key: nextKey(), kind: 'user', text: pend.text, attachments: pend.attachments || [],
        id: pend.id, at: pend.at, accepted: false,
      });
      const turn = newTurn('');
      turn.live = this.$t('ai.liveRequest');
      turn.liveStart = pend.at || Date.now();
      this.items.push(turn);
      // 提问确实还在路上：输入框保持锁定，等待与计时照常进行
      this.running = true;
    },

    /** 这一轮有没有能直接看到的内容：纯空节点（还没吐字的思考/正文）不算，用来看要不要补占位提示。 */
    turnHasContent(turn) {
      return (turn.nodes || []).some((n) => n.nk === 'cmd' || n.nk === 'ask' || n.nk === 'choice'
        || n.nk === 'zip' || String(n.text || '').trim());
    },

    /** 主进程进行中节点快照 → 面板节点：一次性填入、不开打字机，避免切回时重播思考动画 */
    nodesFromLive(rows) {
      const out = [];
      for (const n of rows || []) {
        if (n.nk === 'think') {
          if (!String(n.text || '').trim()) continue;
          // startedAt 必须给真实时间：给 0 的话这一折的耗时会被算成纪元级天文数字
          out.push({
            key: nextKey(), nk: 'think', text: n.text || '', ms: null, running: true,
            startedAt: Date.now(), open: true,
          });
        } else if (n.nk === 'say') {
          // 未闭合的正文续上打字状态，切回后新 delta 才并进同一段，不会断成两块
          if (!String(n.text || '').trim()) continue;
          out.push({ key: nextKey(), nk: 'say', text: n.text || '', typing: !n.closed });
        } else if (n.nk === 'cmd') {
          out.push({ key: nextKey(), nk: 'cmd', callId: n.callId || '', hostKey: n.hostKey || '', name: n.name || '',
            command: n.command || '', channel: n.channel || 'exec', state: n.state || 'done', auto: !!n.auto,
            output: n.output || '', exitCode: n.exitCode == null ? null : n.exitCode,
            ms: n.ms ?? null, progress: n.progress, hosts: n.hosts || null, rows: n.rows || null, open: false });
        } else if (n.nk === 'zip') {
          out.push({ key: nextKey(), nk: 'zip', moved: n.moved, from: n.from, to: n.to });
        } else if (n.nk === 'todo') {
          out.push({ key: nextKey(), nk: 'todo', todos: n.todos || [] });
        } else if (n.nk === 'agent') {
          out.push({
            key: nextKey(), nk: 'agent', agentId: n.agentId || '', task: n.task || '', steps: n.steps || 0,
            entries: Array.isArray(n.entries) ? n.entries.map((e) => (e.k === 'say' ? e : { ...e, open: false, running: false })) : [],
            state: n.state === 'running' ? 'running' : (n.state || 'done'),
            summary: n.summary || '', startedAt: 0, ms: n.ms || null,
          });
        }
      }
      return out;
    },

    /**
     * 待审批/待选择随历史一起交回：结论要到用户点完才落进 record，
     * 所以面板重建（拆窗、重连、重开面板）后必须按主进程还在等的登记把卡片补回来，
     * 否则输入框被 running 锁死，用户只能点停止。
     */
    hydratePending(turn, list) {
      let restored;
      for (const p of list || []) {
        if (!p || !p.requestId || this.findNode((n) => n.requestId === p.requestId)) continue;
        const askedAt = Number(p.askedAt) || Date.now();
        if (p.kind === 'choice') {
          turn.nodes.push({
            key: nextKey(), nk: 'choice', requestId: p.requestId, question: p.question || '',
            options: p.options || [], picked: '', other: '', state: 'waiting', askedAt, open: false,
          });
        } else {
          turn.nodes.push({
            key: nextKey(), nk: 'ask', requestId: p.requestId, name: p.name || '', command: p.command || '',
            reason: p.reason || '', readOnly: !!p.readOnly, decided: '', askedAt, hosts: p.hosts || null,
            save: Array.isArray(p.save) ? p.save : null, open: false,
          });
        }
        if (!restored) restored = turn.nodes.at(-1);
        turn.live = '';
      }
      if (restored && !this.workspace && !this.open) {
        this.needInput(restored.nk === 'choice' ? this.$t('ai.needChoice') : this.pinTitle(restored));
      }
    },

    /**
     * 事件都带 turnId：命中已有回合就并进同一条逻辑回合；
     * turnId 还没同步过来（本轮第一个事件）时挂到进行中的回合，实在没有就新建一个。
     */
    turnOf(ev) {
      if (ev.turnId) {
        const hit = this.items.find((i) => i.kind === 'turn' && i.turnId === ev.turnId);
        if (hit) return hit;
      }
      const live = this.items.filter((i) => i.kind === 'turn' && i.running).pop();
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

    /** 占位行文案：整轮在跑但眼下没有任何东西在长（比如首片还没到、正在规划下一步），也要有处理中的动画 */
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

    /** 打字机平滑层：流式分片先进积压，按拍匀速放出——积压越多吐得越快，尾段保持逐字节奏。 */
    type(node, text) {
      if (!text) return;
      this._typeDrain = false;
      this._typeBufs.set(node, (this._typeBufs.get(node) || '') + text);
      if (!this._typeTimer) this._typeTimer = setInterval(() => this.typeTick(), TYPE_TICK_MS);
    },
    typeTick() {
      const draining = this._typeDrain;
      for (const [node, pending] of this._typeBufs) {
        if (!pending) { this._typeBufs.delete(node); continue; }
        // 短分片沿用逐字节奏，大量积压按比例追赶，避免收尾后还要等待整段打字。
        const cap = draining ? Math.max(20, Math.ceil(pending.length / 12)) : Math.max(8, Math.ceil(pending.length / 24));
        const ratio = draining ? 10 : 14;
        const step = pending.length > 12 ? Math.min(cap, Math.max(2, Math.ceil(pending.length / ratio))) : 1;
        node.text += pending.slice(0, step);
        this._typeBufs.set(node, pending.slice(step));
        if (node.nk === 'think' && node.running) this.scrollThink();
        else if (node.k === 'think' && node.running) this.scrollAgentThink();
      }
      this.stick();
      // 子代理弹窗里的文字也在走这台打字机，跟着一起贴底
      if (this.agentOpen && this.agFollow) this.scrollAgentLog();
      if (![...this._typeBufs.values()].some(Boolean)) this.stopTypewriter();
    },
    stopTypewriter() {
      if (this._typeTimer) {
        clearInterval(this._typeTimer);
        this._typeTimer = null;
      }
      this._typeBufs.clear();
      this._typeDrain = false;
    },
    /** 用户主动停止/切走时把积压文字一次吐完再停表：否则「已终止」之后还会继续慢慢冒字，像没停住。 */
    flushTypewriter() {
      for (const [node, pending] of this._typeBufs) {
        if (pending) node.text += pending;
      }
      this.stopTypewriter();
    },
    /** 正常结束不立刻贴完：剩余积压留给打字机平滑追完，避免快速回复在收尾瞬间整段蹦出来。 */
    drainTypewriter() {
      if (![...this._typeBufs.values()].some(Boolean)) {
        this.stopTypewriter();
        return;
      }
      this._typeDrain = true;
      if (!this._typeTimer) this._typeTimer = setInterval(() => this.typeTick(), TYPE_TICK_MS);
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
      if (ev.type === 'state') {
        this.running = !!ev.running;
        this.compacting = !!ev.compacting;
        if (!this.running) this.stopping = false;
        // done 事件会先把 running 置 false，这里不能比对新旧值；插话接续新一轮时 state 保持 true，不会误发
        if (!this.running) this.flushQueue();
        return;
      }
      // 回合已收尾（完成/停止）后迟到的流式增量不再上屏：否则 turnOf 会新建一条回合继续出字，
      // 用户先看到「已终止」、过一会又冒出回复，像是停止没生效
      if (!this.running && ['compress', 'delta', 'think', 'call', 'toolProgress', 'tool', 'approval', 'ask'].includes(ev.type)) return;
      if (ev.type === 'steer') {
        this.putSteerBubble(ev, ev.state);
        // 引导被采纳后主进程会换 turnId：先收掉旧的处理块，后续事件自会新建一块，
        // 这样引导气泡位于两块之间，而不是孤零零浮在整段对话最底下。
        if (ev.state === 'injected') this.closeRunningTurn();
        this.stick();
        return;
      }
      if (ev.type === 'todo') {
        const turn = this.turnOf(ev);
        this.endThink(turn);
        this.closeSay(turn);
        // 同一条提问下只保留一张计划卡：一轮里模型可能多次更新计划，
        // 而回合行可能因为 turnId 变化被拆开，所以按「最近一次提问之后」整段去找
        let blockFrom = 0;
        for (let i = this.items.length - 1; i >= 0; i -= 1) {
          if (this.items[i].kind !== 'turn') { blockFrom = i + 1; break; }
        }
        let plan = null;
        for (const row of this.items.slice(blockFrom)) {
          for (const n of row.nodes || []) if (n.nk === 'todo') plan = n;
        }
        if (plan) plan.todos = ev.todos || [];
        else turn.nodes.push({ key: nextKey(), nk: 'todo', todos: ev.todos || [] });
        this.stick();
        return;
      }
      if (ev.type === 'agent') {
        const turn = this.turnOf(ev);
        this.endThink(turn);
        this.closeSay(turn);
        // 一个子代理一张卡：按 agentId 定位，并行派出的多个探查各自独立展示
        const same = ev.agentId
          ? turn.nodes.filter((n) => n.nk === 'agent' && n.agentId === ev.agentId).pop()
          : turn.nodes.filter((n) => n.nk === 'agent' && n.state === 'running').pop();
        let node = same;
        if (!node) {
          node = {
            key: nextKey(), nk: 'agent', agentId: ev.agentId || '', task: ev.task || '',
            steps: 0, entries: [], state: 'running', summary: '', startedAt: Date.now(), ms: null,
          };
          turn.nodes.push(node);
          // 后面要往 entries 里打字，必须持有数组里的响应式代理
          node = turn.nodes[turn.nodes.length - 1];
        }
        if (ev.task) node.task = ev.task;
        if (Number.isFinite(ev.steps)) node.steps = ev.steps;
        // 思考段落收尾：折叠成一行，记下耗时——和外层思考块同一套表现
        const closeThinks = () => {
          for (const e of node.entries) {
            if (e.k === 'think' && e.running) {
              e.running = false;
              e.ms = e.startedAt ? Date.now() - e.startedAt : 0;
              e.open = false;
            }
          }
        };
        // 过程流与主对话同一套积木：思考、正文按增量拼段，命令行一条一条追加，输出跟在后面。
        // 增量统一过打字机，模型分片大小不一时不会一跳一跳。
        if (ev.state === 'think' || ev.state === 'say') {
          const last = node.entries[node.entries.length - 1];
          if (last && last.k === ev.state && !last.closed) {
            this.type(last, ev.text || '');
          } else {
            closeThinks();
            const entry = { k: ev.state, text: '', closed: false };
            if (ev.state === 'think') Object.assign(entry, { running: true, startedAt: Date.now(), ms: null, open: true });
            node.entries.push(entry);
            if (node.entries.length > 300) node.entries.shift();
            // 必须拿数组里那个响应式代理去喂打字机：直接改原始对象不会触发重渲染，文字就不会逐字出
            this.type(node.entries[node.entries.length - 1], ev.text || '');
          }
        } else if (ev.state === 'step') {
          closeThinks();
          const last = node.entries[node.entries.length - 1];
          if (last) last.closed = true;
          // 步骤一律默认收起：过程流里只有思考会自己展开，这样内容高度不会一步一抖
          node.entries.push({
            k: 'step', tool: ev.tool || '', label: ev.label || '', out: '', failed: false,
            elapsed: null, exitCode: null, state: 'running', open: false,
          });
          if (node.entries.length > 300) node.entries.shift();
        } else if (ev.state === 'stepOut') {
          const last = node.entries[node.entries.length - 1];
          if (last && last.k === 'step') {
            last.out = ev.out || '';
            last.failed = !!ev.failed;
            last.elapsed = Number.isFinite(ev.elapsed) ? ev.elapsed : null;
            last.exitCode = Number.isInteger(ev.exitCode) ? ev.exitCode : null;
            last.state = ev.done === 'failed' ? 'failed' : 'done';
            last.open = false;
          }
        } else if (ev.state === 'done') {
          closeThinks();
          // 末轮正文已经作为结论单独展示，过程流里把同一段去掉
          if (ev.dropTailSay) {
            const last = node.entries[node.entries.length - 1];
            if (last && last.k === 'say') {
              this._typeBufs.delete(last);
              node.entries.pop();
            }
          }
          node.state = ev.canceled ? 'canceled' : ev.failed ? 'failed' : 'done';
          node.summary = ev.summary || '';
          node.ms = Number.isFinite(ev.ms) ? ev.ms : (Date.now() - node.startedAt);
        }
        // 只有自己贴着底、且这一轮还在跑时才跟随；用户往上翻看历史时不再被拽回去
        if (this.agentOpen && this.agFollow && node.state === 'running') this.scrollAgentLog();
        this.busy(turn, ev.state === 'done' ? this.$t('ai.liveNext') : this.$t('ai.agentRunning'));
        this.stick();
        return;
      }
      if (ev.type === 'context') {
        this.ctx = { window: ev.window, used: ev.used, pct: ev.pct, parts: ev.parts || null, reserve: ev.reserve || 0 };
        return;
      }
      if (ev.type === 'compress') {
        const turn = (ev.manual && this.items.findLast((item) => item.kind === 'turn')) || this.turnOf(ev);
        if (ev.manual) turn.running = false;
        this.endThink(turn);
        this.closeSay(turn);
        turn.nodes.push({ key: nextKey(), nk: 'zip', moved: ev.moved, from: ev.from, to: ev.to });
        this.stick();
        return;
      }
      if (ev.type === 'delta') {
        const turn = this.turnOf(ev);
        this.endThink(turn);
        turn.live = '';
        // 同一段正文要一直并在一行里追加：中间插进来的思考不能把答复切成两行。
        // 命令/审批用 closeSay 收掉真正的段落边界，边界之后的正文另起一行留在时间线上。
        const say = turn.nodes.filter((n) => n.nk === 'say' && n.typing).pop();
        if (say) {
          say.lastAt = Date.now();
          this.type(say, ev.text || '');
        } else {
          // 新起一段正文时首片内容也要进去：以前建完空节点就把这一片丢了，切回会话后
          // 首段正文会少开头（非流式网关只有一片时整段答复都看不到）
          const node = { key: nextKey(), nk: 'say', text: '', typing: true, lastAt: Date.now() };
          turn.nodes.push(node);
          // 打字机必须拿数组里的响应式代理：直接改刚 push 的原始对象不会触发重渲染，首段正文就不会逐字出
          this.type(turn.nodes[turn.nodes.length - 1], ev.text || '');
        }
        this.stick();
        return;
      }
      if (ev.type === 'think') {
        const turn = this.turnOf(ev);
        turn.live = '';
        if (ev.state === 'end') {
          const node = turn.nodes.filter((n) => n.nk === 'think' && n.running).pop();
          if (node) {
            node.running = false;
            node.ms = ev.ms;
            node.open = false;
          }
          this.busy(turn, this.$t('ai.liveRequest'));
          return;
        }
        let node = turn.nodes[turn.nodes.length - 1];
        if (!node || node.nk !== 'think' || !node.running) {
          node = { key: nextKey(), nk: 'think', text: '', ms: null, running: true, startedAt: Date.now(), open: true, lastAt: Date.now() };
          turn.nodes.push(node);
          node = turn.nodes[turn.nodes.length - 1];
        }
        node.lastAt = Date.now();
        this.type(node, ev.text || '');
        this.stick();
        this.scrollThink();
        return;
      }
      if (ev.type === 'call') {
        const turn = this.turnOf(ev);
        this.endThink(turn);
        this.closeSay(turn);
        this.busy(turn, this.liveCallLabel(ev.name));
        this.stick();
        return;
      }
      if (ev.type === 'toolProgress') {
        // 只更新已经在跑的卡片：进度是纯展示，不该为它新建回合或改动正文
        const turn = (ev.turnId && this.items.find((i) => i.kind === 'turn' && i.turnId === ev.turnId))
          || this.items.filter((i) => i.kind === 'turn' && i.running).pop();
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
        return;
      }
      if (ev.type === 'tool') {
        const turn = this.turnOf(ev);
        this.endThink(turn);
        this.closeSay(turn);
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
          this.busy(turn, '');
        } else {
          node.channel = ev.channel || node.channel;
          node.command = ev.command || node.command;
          node.exitCode = ev.exitCode == null ? node.exitCode : ev.exitCode;
          node.ms = ev.ms;
          node.output = ev.output || node.output;
          if (Array.isArray(ev.rows)) node.rows = ev.rows;
          node.progress = undefined;
          this.busy(turn, turn.nodes.some((item) => item.nk === 'cmd' && ['queued', 'running'].includes(item.state)) ? '' : this.$t('ai.liveNext'));
        }
        this.stick();
        return;
      }
      if (ev.type === 'rewritten') {
        let target = ev.id ? this.items.find((row) => isUserRow(row) && row.id === ev.id) : null;
        if (!target && Number.isInteger(ev.ordinal)) target = this.items.filter((row) => row.kind === 'user')[ev.ordinal];
        // 只撤发起这条回退的那一行：本地已经撤过、或已被新气泡顶替时 id 对不上，再动就会误删新提问
        if (!target || (ev.id && target.id && target.id !== ev.id)) return;
        const at = this.items.indexOf(target);
        if (at >= 0) {
          this.items.splice(at + 1);
          this.items.splice(at, 1);
        }
        return;
      }
      if (ev.type === 'approval') {
        const turn = this.turnOf(ev);
        this.endThink(turn);
        this.closeSay(turn);
        turn.live = '';
        const node = {
          key: nextKey(), nk: 'ask', requestId: ev.requestId, name: ev.name, command: ev.command || '',
          reason: ev.reason || '', readOnly: !!ev.readOnly, decided: '', askedAt: Number(ev.askedAt) || Date.now(),
          hosts: ev.hosts || null, save: Array.isArray(ev.save) ? ev.save : null, open: false,
        };
        turn.nodes.push(node);
        this.needInput(this.pinTitle(node));
        this.stick();
        return;
      }
      if (ev.type === 'approval-resolved') {
        const node = this.findNode((n) => n.nk === 'ask' && n.requestId === ev.requestId);
        if (node) {
          node.settled = true;
          node.decided = ev.reason ? (ev.reason === 'canceled' ? 'canceled' : 'ended') : ev.decision;
          if (ev.command) node.command = ev.command;
          node.editing = false;
          node.editCommand = '';
        }
        return;
      }
      if (ev.type === 'ask') {
        const turn = this.turnOf(ev);
        this.endThink(turn);
        this.closeSay(turn);
        turn.live = '';
        turn.nodes.push({
          key: nextKey(), nk: 'choice', requestId: ev.requestId, question: ev.question || '',
          options: ev.options || [], picked: '', other: '', state: 'waiting', askedAt: Number(ev.askedAt) || Date.now(), open: false,
        });
        this.needInput(this.$t('ai.needChoice'));
        this.stick();
        return;
      }
      if (ev.type === 'ask-resolved') {
        const node = this.findNode((n) => n.nk === 'choice' && n.requestId === ev.requestId);
        if (node) {
          node.settled = true;
          node.picked = ev.choice || '';
          node.state = ev.choice ? 'picked' : 'skipped';
        }
        return;
      }
      if (ev.type === 'screen-request') {
        if (api.aiScreenReply) api.aiScreenReply({ sessionId: this.sessionId, requestId: ev.requestId, text: this.screenText() });
        return;
      }
      if (ev.type === 'record') {
        // 提问一发出主进程就先落了一次盘（updatedAt 即此刻），这里立刻认领记录身份：
        // 侧栏的时间与排序当场就跟上，也不会同时出现「未归档」快照行与记录行两条；
        // 不必等整轮答完才刷新。内嵌面板的「新会话」依赖 archiveSession 清空主进程槽位，
        // 提前认领会让它走成「已落盘直接开新的」分支，所以只在工作台生效。
        if (!ev.recordId || !this.workspace) return;
        this.recordId = ev.recordId;
        // 这一场已经发出首条消息、正式成为会话：清掉草稿槽，下次「+」才新建而非回到它
        if (this.draftSlotKey === this.convKey) this.draftSlotKey = '';
        this.markConvRunning();
        this.refreshHistory(true);
        return;
      }
      if (ev.type === 'title') {
        // 主进程用模型给会话自动起的标题：头部展示与历史列表同步换名；
        // 用户手动改过名的话主进程根本不会发这条事件，这里不必再做取舍。
        if (ev.title) this.sessionTitle = ev.title;
        if (ev.recordId) {
          const hit = this.historyRows.find((x) => x.id === ev.recordId);
          if (hit) hit.title = ev.title;
        }
        return;
      }
      if (ev.type === 'done') {
        this.running = false;
        this.stopping = false;
        // 主动停止要立刻到位；正常结束则让积压继续按拍排空，避免收尾瞬间整段贴出
        if (ev.error && ev.error.code === 'AI_CANCELED') this.flushTypewriter();
        else this.drainTypewriter();
        const turn = this.turnOf(ev);
        this.endThink(turn);
        this.closeSay(turn);
        turn.ms = ev.ms;
        turn.usage = ev.usage || null;
        turn.truncated = !!ev.truncated;
        turn.clipped = !!ev.clipped;
        turn.label = ev.error ? this.$t(this.turnLabelKey(ev.error.code)) : '';
        const hasPendingAnswer = turn.nodes.some((node) => node.nk === 'say' && this._typeBufs.get(node)?.trim());
        const dropped = closeTurn(turn) && !hasPendingAnswer;
        if (dropped) this.removeTurn(turn);
        // 主动停止时这一轮可能一个字都没产出，回合整条被收掉后对话里只剩自己的提问，
        // 看上去就像消息没发出去：单独补一行提示，明确告诉用户是「已被终止」而非无响应
        if (dropped && ev.error && ev.error.code === 'AI_CANCELED') {
          this.items.push({ key: nextKey(), kind: 'note', text: this.$t('err.AI_CANCELED') });
        }
        // 第一轮提问起记录就存在，主进程把 id 带回来，面板立刻知道自己是「哪一条历史」。
        // 工作台的目标范围同时从 live 本地键迁到记录键：会话隔离的键随记录落定，
        // 之后 scopeKey 直接读记录键，live 键删除
        if (ev.recordId) {
          if (this.workspace) delete this.liveRows[this.convKey];
          this.recordId = ev.recordId;
        }
        // 结束就收掉侧栏转圈，不等下一次列表刷新
        this.markConvIdle(ev.recordId);
        // 工作台侧栏常驻：一轮答完时间与排序都要跟上，静默刷一把即可，不亮 loading 免得每次都闪
        if (ev.recordId && this.workspace) this.refreshHistory(true);
        this.error = ev.error && ev.error.code !== 'AI_CANCELED' ? ev.error : null;
        const lastSent = this._lastSent[this.convKey];
        if (ev.error?.code === 'AI_VISION' && lastSent?.length) {
          this.attachments = [...lastSent, ...this.attachments].slice(0, 6);
        }
        delete this._lastSent[this.convKey];
        this.stick();
        return;
      }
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
    toggleBlk(turn, seg) {
      turn.blk[seg.k] = !this.blkOpen(turn, seg);
      if (turn.blk[seg.k]) this.stick();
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
    /** 收尾标注要跟着结束原因变：网关报错、鉴权失败说成「已停止」会把故障伪装成用户点了停止。 */
    turnLabelKey(code) {
      if (code === 'AI_MAX_TURNS') return 'ai.turnUnfinished';
      return code === 'AI_CANCELED' ? 'ai.turnStopped' : 'ai.turnError';
    },
    elapsed(from) {
      return from ? fmtS(this.tickNow - from) : '';
    },
    fmtTok(n) {
      return fmtK(n);
    },

    /** 换模型后窗口立刻变，即使还没提问：向主进程重取一次水位，它才知道新模型的预算。 */
    async refreshContext() {
      if (!this.available || !api.aiHistory) return;
      const ck = this.convKey;
      try {
        const r = unwrap(await api.aiHistory({ sessionId: this.sessionId, convId: ck, modelRef: this.modelRef }));
        if (!this._disposed && r && ck === this.convKey) this.ctx = r.context || { ...EMPTY_CTX };
      } catch (_) { /* 拿不到水位不影响提问 */ }
    },

    /** 工具名是模型侧的稳定标识，界面要显示本地化的说法。 */
    toolName(name) {
      const key = TOOL_LABELS[name];
      return key ? this.$t(key) : name;
    },

    /** 参数还在流式生成时说不出命令内容，占位只能报到工具这一级。 */
    liveCallLabel(name) {
      if (name === 'run_command') return this.$t('ai.liveCallCmd');
      if (TOOL_LABELS[name]) return this.$t('ai.liveCallTool', { tool: this.toolName(name) });
      return this.$t('ai.liveCallNext');
    },

    actClass(node) {
      if (node.nk === 'think') return node.running ? 'is-think is-live' : 'is-think';
      if (node.nk === 'cmd') {
        if (node.state === 'running' || node.state === 'queued') return 'is-live';
        if (node.state === 'background' || node.state === 'unknown') return 'is-ask';
        if (node.state === 'stopped') return 'is-ask';
        return node.state === 'denied' || node.state === 'failed' ? 'is-deny' : 'is-ok';
      }
      if (node.nk === 'ask') {
        if (!node.decided) return 'is-ask';
        if (node.decided === 'allow' || node.decided === 'always') return 'is-ok';
        return node.decided === 'deny' ? 'is-deny' : 'is-ask';
      }
      if (node.nk === 'choice') return node.state === 'waiting' ? 'is-ask' : node.picked ? 'is-ok' : 'is-deny';
      return '';
    },
    nodeIcon(node) {
      if (node.nk === 'think') return 'MagicStick';
      if (node.nk === 'cmd') {
        if (node.state === 'denied' || node.state === 'failed') return 'CircleClose';
        if (node.state === 'stopped') return 'WarningFilled';
        return TOOL_ICONS[node.name] || 'Document';
      }
      if (node.nk === 'ask') {
        if (!node.decided) return 'Warning';
        if (node.decided === 'allow' || node.decided === 'always') return 'CircleCheck';
        return node.decided === 'deny' ? 'CircleClose' : 'WarningFilled';
      }
      if (node.state === 'waiting') return 'QuestionFilled';
      return node.picked ? 'CircleCheck' : 'CircleClose';
    },
    /** 审批卡标题按工具分型：读取、写入、命令各说各的，不再共用一条「有命令待确认」 */
    pinTitle(node) {
      if (node.nk !== 'ask') return this.$t('ai.needChoice');
      if (node.name === 'read_file') return this.$t('ai.needRead');
      if (node.name === 'write_file') return this.$t('ai.needFile');
      if (node.name === 'edit_file') return this.$t('ai.needEdit');
      // 传输类审批必须点明动作：用户要清楚这是把文件搬去别处，而不是改一行内容
      if (node.name === 'upload_file') return this.$t('ai.needUpload');
      if (node.name === 'download_file') return this.$t('ai.needDownload');
      if (node.name === 'fetch_url') return this.$t('ai.needFetch');
      if (node.name === 'copy_between_hosts') return this.$t('ai.needCopy');
      return this.$t('ai.needApproval');
    },
    resultStateIcon(state) {
      return {
        passed: 'CircleCheck', failed: 'CircleClose', unknown: 'QuestionFilled',
        running: 'Timer', stopped: 'VideoPause', skipped: 'Minus',
      }[state] || 'InfoFilled';
    },
    resultLabel(label) {
      if (TOOL_LABELS[label]) return this.toolName(label);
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
    nodeStat(node) {
      if (node.nk === 'think') return node.running ? this.elapsed(node.startedAt) : (node.ms ? this.$t('ai.thinkMs', { ms: fmtS(node.ms) }) : '');
      if (node.nk === 'cmd') {
        // 传输类工具有进度就报百分比，空转的「执行中」看不出是在传还是卡死
        if (node.state === 'running') return node.progress ? this.xferPct(node) + '%' : this.$t('ai.stateRunning');
        if (node.state === 'queued') return this.$t('ai.stateQueued');
        if (node.state === 'denied') return this.$t('ai.stateDenied');
        if (node.state === 'stopped') return this.$t('ai.stateStopped');
        const secs = node.ms ? ' · ' + fmtS(node.ms) : '';
        if (node.rows?.length) {
          if (node.name === 'job_list' || node.name === 'job_status' || node.name === 'query_evidence') {
            return this.$t('ai.opsItems', { count: node.rows.length }) + secs;
          }
          return this.$t('ai.opsCount', { passed: node.rows.filter((row) => row.state === 'passed').length, total: node.rows.length }) + secs;
        }
        const exit = node.exitCode == null || node.exitCode === 0 ? '' : ' · ' + this.$t('ai.stateExit', { code: node.exitCode });
        if (node.state === 'failed') return this.$t('ai.stateFailed') + exit + secs;
        if (node.state === 'background') return this.$t('ai.stateBackground') + secs;
        if (node.state === 'unknown') return this.$t('ai.stateUnknown') + secs;
        return this.$t('ai.stateDone') + secs;
      }
      if (node.nk === 'ask') return node.decided ? this.$t('ai.decided.' + node.decided) : this.$t('ai.approveWait') + ' ' + this.elapsed(node.askedAt);
      if (node.state === 'waiting') return this.$t('ai.choiceWait') + ' ' + this.elapsed(node.askedAt);
      return node.picked ? clip(node.picked, 18) : '';
    },

    /** 传输进度百分比：总量按字节算最准，拿不到字节（如流式直传）时退回文件数 */
    xferPct(node) {
      const p = node.progress;
      if (!p) return 0;
      const pct = p.totalBytes > 0
        ? (p.bytes / p.totalBytes) * 100
        : (p.total > 0 ? (p.done / p.total) * 100 : 0);
      return Math.max(0, Math.min(100, Math.round(pct)));
    },
    xferNote(node) {
      const p = node.progress;
      if (!p) return '';
      const parts = [];
      if (p.total > 0) parts.push(this.$t('ai.xferFiles', { done: p.done, total: p.total }));
      if (p.bytes > 0) parts.push(fmtBytes(p.bytes) + (p.totalBytes > 0 ? ' / ' + fmtBytes(p.totalBytes) : ''));
      if (p.name) parts.push(p.name);
      return parts.join(' · ');
    },

    /** 送进模型的屏幕：只取最近若干行，且尊重设置里的「读取屏幕」开关。 */
    screenText() {
      if (this.ai.readScreen === false) return '';
      const raw = String(this.readScreen() || '');
      return raw.split(/\r?\n/).slice(-LINE_LIMIT).join('\n');
    },

    async pickFiles() {
      if (this.picking || !api.aiPickFiles) return;
      // 系统选择框可能开着很久：先记住发起时的会话，回来时附件归它
      const ck = this.convKey;
      const sessionId = this.sessionId;
      const revision = this._restoredConvs.get(ck);
      this.picking = true;
      try {
        this.applyAttachments(unwrap(await api.aiPickFiles()), ck, sessionId, revision);
      } catch (_) {
        this.$message.warning(t('ai.attReadFailed'));
      } finally {
        this.picking = false;
      }
    },

    /* ---- 多机目标范围 ---- */

    onPlusCommand(cmd) {
      if (cmd === 'attach') this.pickFiles();
      else if (cmd === 'sessions') this.openTargetDialog();
    },

    openTargetDialog() {
      if (!this.available || this.workspaceLoading) return;
      this._workspaceTouched = true;
      this._targetDialogConv = this.convKey;
      this.targetDlg.visible = true;
    },

    async onTargetsSaved({ ids }) {
      if (this._targetDialogConv !== this.convKey) return;
      const list = Array.isArray(ids) ? ids : [];
      const pending = this.resolveTargetAssets([...new Set(list)]);
      this.persistTargets();
      await pending;
    },

    connectWorkspaceTarget(assetId, automatic = false) {
      if (!automatic) this._workspaceReconnectAvailable.add(assetId);
      const existing = this._workspaceConnections.get(assetId);
      if (existing) return existing;
      retainWorkspaceTargetTransport(assetId);
      if (store.aiSessions[assetId]?.state === 'ready') return;
      setAiSession(assetId, '', 'connecting');
      const connection = api.aiTargetConnect(assetId, automatic).then((result) => {
        const { sessionId } = unwrap(result);
        if (this._disposed || aiTargetRefCount(assetId) === 0) {
          api.sshDisconnect(sessionId).catch(() => {});
          return;
        }
        setAiSession(assetId, sessionId, 'ready');
      }).catch(() => {
        if (!this._disposed && aiTargetRefCount(assetId) > 0) setAiSession(assetId, '', 'error');
      }).finally(() => this._workspaceConnections.delete(assetId));
      this._workspaceConnections.set(assetId, connection);
      return connection;
    },

    /** 本轮随提问下发的目标会话：限定子集直接用已选目标的通道；默认「全部资产」
     *  先确保全部 SSH 资产通道就绪再取（资产库里没有 SSH 资产时落回空=纯聊天）。 */
    async turnTargets() {
      if (!this.workspace) return this.targetsPayload;
      const selected = this.targetIds.slice();
      const assets = sshAssets().filter((asset) => !selected.length || selected.includes(asset.id)).slice(0, TARGET_CAP);
      await Promise.all(assets.map((asset) => this.connectWorkspaceTarget(asset.id)));
      return assets.map((asset) => store.aiSessions[asset.id])
        .filter((target) => target?.state === 'ready' && target.sessionId)
        .map((target) => target.sessionId);
    },

    /** 把资产 id 清单落成目标范围：为每个新资产静默建立后台 SSH 通道（不建页签、不抢焦点，
     *  与首页监控同一形态）。连不上只把该目标标成错误态（chip 上的红点），失败的目标保留在
     *  范围里，下次保存/加载时自动重试——不弹提示，通道是后台资源，失败不该打断对话。 */
    async resolveTargetAssets(assetIds) {
      const hostId = this.tabId || this.sessionId;
      const host = store.tabs.find((tb) => tb.id === hostId);
      const hostAssetId = host ? host.assetId : '';
      const want = [];
      for (const assetId of Array.isArray(assetIds) ? assetIds : []) {
        if (!assetId || assetId === hostAssetId) continue;
        if (!want.includes(assetId)) want.push(assetId);
      }
      // 先登记目标范围再建连：建连成功后的引用计数检查以 aiTargets 已含该资产为前提。
      // 换加载另一条会话时目标表会被替换：旧范围里这次不带上的目标，引用归零就断开其后台通道
      for (const assetId of store.aiTargets[this.scopeKey] || []) {
        if (!want.includes(assetId) && aiTargetRefCount(assetId) <= 1) dropAiSession(assetId);
      }
      setAiTargets(this.scopeKey, want.slice(0, TARGET_CAP));
      if (this.workspace) {
        await Promise.all(sshAssets().filter((asset) => this.targetIds.includes(asset.id))
          .map((asset) => this.connectWorkspaceTarget(asset.id)));
        return;
      }
      await Promise.all(want.slice(0, TARGET_CAP).map(async (assetId) => {
        const live = store.aiSessions[assetId];
        // 连接中/已就绪的复用；失败的红点在这次重试
        if (live && (live.state === 'connecting' || live.state === 'ready')) return;
        const hit = findAsset(assetId);
        const asset = hit && hit.asset;
        if (!asset || !(asset.methods && asset.methods.ssh)) return;
        setAiSession(assetId, '', 'connecting');
        try {
          const r = unwrap(await api.aiTargetConnect(assetId));
          // 等待期间目标可能已被移除（引用归零）：到手的会话立即收回，不留孤儿登记
          if (aiTargetRefCount(assetId) === 0) {
            dropAiSession(assetId);
            api.sshDisconnect(r.sessionId).catch(() => {});
            return;
          }
          setAiSession(assetId, r.sessionId, 'ready');
        } catch {
          if (aiTargetRefCount(assetId) === 0) {
            dropAiSession(assetId);
            return;
          }
          setAiSession(assetId, '', 'error');
        }
      }));
    },

    removeTarget(assetId) {
      // 「全部资产」是范围模式本身，不是可选目标：不允许移除
      if (!assetId || assetId === '__all__') return;
      releaseAiTarget(this.scopeKey, assetId);
      this.persistTargets();
    },

    /**
     * 目标范围变更立即落盘（会话记录 + 主进程槽位）：移除只留在内存的话，切走再切回
     * 会被记录里残留的旧清单还原回来——用户眼里就是「删掉的资产又回来了」。
     * 失败静默：下一轮提问还会带着当时的清单落盘兜底。
     */
    persistTargets() {
      this.persistTargetsConv(this.convKey, this.scopeKey);
    },

    persistTargetsConv(convId, scopeKey) {
      if (!api.aiSessionTargets) return;
      const list = (store.aiTargets[scopeKey] || []).map((assetId) => {
        const hit = findAsset(assetId);
        const asset = hit && hit.asset;
        return { assetId, assetName: (asset && (asset.name || asset.host)) || '' };
      });
      const wasNew = !this.recordId;
      api.aiSessionTargets({ sessionId: this.sessionId, convId, targetAssets: list }).then((result) => {
        unwrap(result);
        if (this.workspace && wasNew) this.acceptWorkspaceRecord(convId);
      }).catch((e) => this.reportSessionWriteError(convId, e));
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

    /** chips 最多几行：内嵌面板两行，工作台只留一行（超出收进 +N，不折行也不出滚动条）。 */
    async layoutChips() {
      const wrap = this.$refs.chipWrap;
      if (!wrap) return;
      const chips = [...wrap.querySelectorAll('.t-chip:not(.is-more)')];
      chips.forEach((c) => { c.style.display = ''; });
      if (!chips.length) {
        this.chipOverflow = 0;
        return;
      }
      const maxRows = this.workspace ? 1 : 2;
      const top0 = chips[0].offsetTop;
      const rowH = chips[0].offsetHeight + 6;
      const over = (el) => el.offsetTop - top0 >= rowH * maxRows;
      let hidden = 0;
      for (const c of chips) {
        if (over(c)) {
          c.style.display = 'none';
          hidden += 1;
        }
      }
      // +N 徽标本身挤不进前两行时，把最后一枚可见 chip 也折进去给它腾位
      if (hidden) {
        const more = wrap.querySelector('.t-chip.is-more');
        if (more && over(more)) {
          const last = [...chips].reverse().find((c) => c.style.display !== 'none');
          if (last) {
            last.style.display = 'none';
            hidden += 1;
          }
        }
      }
      this.chipOverflow = hidden;
    },

    setupChipObserver() {
      if (this._chipRO) this._chipRO.disconnect();
      const wrap = this.$refs.chipWrap;
      if (!wrap || typeof ResizeObserver !== 'function') return;
      this._chipRO = new ResizeObserver(() => this.layoutChips());
      this._chipRO.observe(wrap);
    },

    /** 拖拽/粘贴的 File：有本地路径直接落地，图片读成 data URL，其余按文本读取。 */
    async addFiles(files) {
      // 读文件与上传都要等：把归属会话先定下来，中途切走时附件要落回原会话的草稿
      const ck = this.convKey;
      const sessionId = this.sessionId;
      const revision = this._restoredConvs.get(ck);
      const paths = [];
      const pendingImages = [];
      const pendingTexts = [];
      let imageBlocked = false;
      for (const f of files || []) {
        const p = api.getPathForFile ? api.getPathForFile(f) : '';
        if (p) paths.push(p);
        else if (f && String(f.type || '').startsWith('image/')) {
          // 模型不支持图片时直接丢弃无路径的图片（截图/粘贴），别按文本读成乱码
          if (this.supportsImages) pendingImages.push(f);
          else imageBlocked = true;
        }
        else if (f) pendingTexts.push(f);
      }
      if (imageBlocked) this.$message.warning(t('ai.attImgDisabled'));
      const images = await Promise.all(pendingImages.map((f) => new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve({ name: f.name || t('ai.attPasted'), dataUrl: String(reader.result || '') });
        reader.onerror = () => resolve(null);
        reader.readAsDataURL(f);
      })));
      const texts = await Promise.all(pendingTexts.map((f) => new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve({ name: f.name || t('ai.attPasted'), text: String(reader.result || '') });
        reader.onerror = () => resolve(null);
        reader.readAsText(f);
      })));
      const imageList = images.filter(Boolean);
      const textList = texts.filter(Boolean);
      if (this._disposed || this._aiLibraryRevision !== store.aiLibraryRevision
        || this.sessionId !== sessionId || this._deletedConvs.has(ck) || this._restoredConvs.get(ck) !== revision) return;
      if (!paths.length && !imageList.length && !textList.length) return;
      try {
        this.applyAttachments(unwrap(await api.aiAddAttachments({ paths, images: imageList, texts: textList })), ck, sessionId, revision);
      } catch (_) {
        this.$message.warning(t('ai.attReadFailed'));
      }
    },

    applyAttachments(r, ck, sessionId, revision) {
      let files = (r && r.files) || [];
      // 上传期间切走了会话：附件存进发起时那场的草稿，不能贴到当前视图的编辑区
      if (this._disposed || this._aiLibraryRevision !== store.aiLibraryRevision
        || this.sessionId !== sessionId || this._deletedConvs.has(ck) || this._restoredConvs.get(ck) !== revision) {
        this.dropAttachmentIds(files.map((a) => a.id));
        return;
      }
      if (this.workspace && ck != null && ck !== this.convKey) {
        if (!files.length) return;
        const d = this.drafts[ck] || { input: '', attachments: [] };
        const previous = d.attachments || [];
        const room = Math.max(0, ATT_LIMIT - previous.length);
        d.attachments = previous.concat(files.slice(0, room));
        this.dropAttachmentIds(files.slice(room).map((a) => a.id));
        if (files.length > room) this.$message.warning(t('ai.attLimit'));
        this.drafts[ck] = d;
        this.persistDraft(d.input, ck);
        return;
      }
      const failed = (r && r.failed) || [];
      // 走文件路径进来的附件主进程才能判 kind：模型不支持图片时在这里统一拦下并回收临时文件
      if (!this.supportsImages) {
        const images = files.filter((a) => a.kind === 'image');
        if (images.length) {
          this.$message.warning(t('ai.attImgDisabled'));
          const ids = images.map((a) => a.id).filter(Boolean);
          files = files.filter((a) => a.kind !== 'image');
          if (ids.length) this.dropAttachmentIds(ids);
        }
      }
      const room = Math.max(0, ATT_LIMIT - this.attachments.length);
      if (files.length > room) this.$message.warning(t('ai.attLimit'));
      this.attachments = this.attachments.concat(files.slice(0, room));
      if (files.length && room) this.persistDraft(this.input);
      this.dropAttachmentIds(files.slice(room).map((a) => a.id));
      if (failed.length) this.$message.warning(t(ATT_ERROR_KEYS[failed[0].code] || 'ai.attReadFailed'));
    },

    removeAttachment(att) {
      const at = this.attachments.findIndex((a) => a.id === att.id);
      if (at < 0) return;
      this.attachments.splice(at, 1);
      this.persistDraft(this.input);
      this.dropAttachmentIds([att.id]);
    },

    clearAttachments() {
      const ids = this.attachments.map((a) => a.id);
      this.attachments = [];
      if (ids.length) this.dropAttachmentIds(ids);
    },

    dropAttachmentIds(ids) {
      if (!ids.length || !api.aiRemoveAttachments) return;
      // ids 常来自队列项/气泡上的响应式数组；桥接边界会去掉代理，这里直接传即可
      api.aiRemoveAttachments(ids).catch(() => {});
    },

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
      this.addFiles(files);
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
      if (files.length) this.addFiles(files);
    },

    fmtSize(n) {
      if (!n) return '';
      return n >= 1024 * 1024 ? (n / 1024 / 1024).toFixed(1) + 'M' : Math.ceil(n / 1024) + 'K';
    },

    async showImageViewer(att) {
      if (!api.aiGetAttachment || !att.id) return;
      try {
        const data = unwrap(await api.aiGetAttachment(att.id)).data;
        this.viewerList = [data];
        this.viewerOpen = true;
      } catch (e) {
        this.$message.warning(t(e.code === 'AI_ATTACH_GONE' ? 'err.AI_ATTACH_GONE' : 'ai.attReadFailed'));
      }
    },

    async openAttachment(att) {
      if (!api.aiOpenAttachment || !att.id) return;
      try {
        unwrap(await api.aiOpenAttachment(att.id));
      } catch (e) {
        const key = e.code === 'AI_ATTACH_GONE' ? 'err.AI_ATTACH_GONE' : 'err.AI_OPEN';
        this.$message.warning(t(key));
      }
    },

    send(mode) {
      if (this.workspaceLoading) return;
      const text = this.input.trim();
      const attachments = this.attachments.slice();
      if ((!text && !attachments.length) || !this.available) return;
      if (text.length > 8000) {
        this.$message.warning(t('ai.messageTooLong', { limit: 8000 }));
        return;
      }
      // 桥接缺失时先报错并保留输入，不能让用户的文字无声消失
      if (!api.aiSend) { this.error = { code: 'NO_BRIDGE', message: t('msg.needElectron') }; return; }
      // 用户主动发消息：解除上一轮「停止」对排队消息的冻结
      delete this._holdQueues[this.convKey];
      this.input = '';
      this.attachments = [];
      this.persistDraft('');
      const ids = attachments.map((a) => a.id);
      if (this.running || this.compacting) {
        if (mode === 'steer' && !this.compacting) this.sendSteer(text, ids, attachments);
        else this.queueText(text, ids, attachments);
        return;
      }
      this.sendText(text, ids, attachments);
    },

    queueText(text, attachmentIds, attachments) {
      this.queued.push({ id: 'q' + (this._queueSeq += 1), text, attachmentIds: attachmentIds || [], attachments: attachments || [] });
      this.follow = true;
      this.scrollToEnd();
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

    async sendSteer(text, attachmentIds, attachments) {
      if (this.compacting) {
        this.queueText(text, attachmentIds, attachments);
        return;
      }
      if (!api.aiSend) { this.error = { code: 'NO_BRIDGE', message: t('msg.needElectron') }; return; }
      this.error = null;
      this._lastSent[this.convKey] = attachments || [];
      // 与 sendText 同理：会话身份在 await 之前固化，插话不能发进切走后的那场会话
      const convId = this.convKey;
      const req = {
        sessionId: this.sessionId, convId, text, mode: 'steer', attachmentIds: attachmentIds || [],
        targetAssets: this.targetsAssetPayload,
        scopeAll: this.scopeAll,
      };
      try {
        // 排队插话在会话空闲时会被主进程转成普通回合，目标范围必须带上，否则会按单机跑
        unwrap(await api.aiSend({ ...req, targets: await this.turnTargets() }));
      } catch (e) {
        this.logFail('steer', e, { chars: text.length, attachments: (attachmentIds || []).length });
        const item = { id: 'q' + (this._queueSeq += 1), text, attachmentIds, attachments };
        const queue = convId === this.convKey ? this.queued : (this.queuedByConv[convId] ||= []);
        queue.unshift(item);
        if (convId === this.convKey) this.error = { code: e.code || 'AI_UI', message: e.message };
      }
    },

    flushQueue() {
      // 用户刚点过停止：排队消息先留着，等他手动再发时恢复自动续发
      if (this._holdQueues[this.convKey]) return;
      const load = this._historyLoad;
      if (load && load.seq === this._histSeq && load.sessionId === this.sessionId && load.convId === this.convKey) return;
      if (this.running || this.compacting || !this.queued.length || !this.available) return;
      const q = this.queued.shift();
      this.sendText(q.text, q.attachmentIds, q.attachments, q.msgId);
    },

    removeQueued(item) {
      const at = this.queued.findIndex((q) => q.id === item.id);
      if (at < 0) return;
      this.queued.splice(at, 1);
      if (item.attachmentIds && item.attachmentIds.length) this.dropAttachmentIds(item.attachmentIds);
    },

    editQueued(item) {
      const at = this.queued.findIndex((q) => q.id === item.id);
      if (at < 0) return;
      if (this.input || this.attachments.length) {
        this.$message.warning(t('ai.finishDraftBeforeEditingQueue'));
        return;
      }
      this.queued.splice(at, 1);
      this.input = item.text;
      this.attachments = (item.attachments || []).slice();
      this.persistDraft(this.input);
      this.$nextTick(() => {
        if (this.$refs.boxEl) this.$refs.boxEl.focus();
      });
    },

    showQueuedAttachments(item) {
      const first = (item.attachments || []).find((a) => a.kind === 'image' && a.preview);
      if (first) { this.showImageViewer(first); return; }
      const file = (item.attachments || [])[0];
      if (file) this.openAttachment(file);
    },

    steerQueued(item) {
      // 附件要跟着引导一起送，不能像 removeQueued 那样先删掉临时文件
      const at = this.queued.findIndex((q) => q.id === item.id);
      if (at < 0) return;
      this.queued.splice(at, 1);
      this.sendSteer(item.text, item.attachmentIds, item.attachments);
    },

    /** 插话气泡尾部的状态说明：排队等注入、被丢弃；已注入的气泡不加标注。 */
    steerNote(row) {
      if (row.kind !== 'steer') return '';
      if (row.state === 'queued') return this.$t('ai.steerWait');
      return row.state === 'dropped' ? this.$t('ai.steerDropped') : '';
    },

    /** 只有落进记录的那条消息才能回退：排队中/已被丢弃的插话在记录里没有对应行。 */
    canEdit(row) {
      return !this.running && (row.kind !== 'steer' || row.state === 'injected');
    },

    startEdit(item) {
      if (this.running) return;
      for (const row of this.items) row.editing = false;
      item.editText = item.text || '';
      item.editing = true;
      this.$nextTick(() => {
        const el = this.$refs.logEl && this.$refs.logEl.querySelector('.msg-edit textarea');
        if (!el) return;
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
        this.stick();
      });
    },

    cancelEdit(item) {
      item.editing = false;
    },

    async copyMessage(item) {
      if (!api.clipboardWriteText) return;
      try {
        const copied = unwrap(await api.clipboardWriteText(item.text || ''));
        if (copied) this.$message.success(t('ai.editCopied'));
        else this.$message.warning(t('ai.copyFailed'));
      } catch (_) {
        this.$message.warning(t('ai.copyFailed'));
      }
    },

    async submitEdit(item) {
      if (!item.editing) return;
      if (!api.aiRewrite) { this.$message.warning(t('msg.needElectron')); return; }
      if (this.running) { this.$message.warning(t('err.AI_BUSY')); return; }
      const text = String(item.editText || '').trim();
      if (!text) return;
      const attachments = item.attachments || [];
      const attachmentIds = attachments.map((a) => a.id).filter((id) => /^[a-f0-9]{32}$/.test(id));
      // 只数真正进了主进程记录的那几条：失败留下的气泡不能把「第几条提问」顶偏
      const at = this.items.indexOf(item);
      const convId = this.convKey;
      const ordinal = this.items.filter((row, i) => i < at && row.kind === 'user' && row.accepted !== false).length;
      try {
        unwrap(await api.aiRewrite({ sessionId: this.sessionId, convId, id: item.id, ordinal }));
      } catch (e) {
        this.logFail('rewrite', e, { ordinal });
        this.$message.warning(e.code === 'AI_BUSY' ? t('err.AI_BUSY') : (e.message || t('ai.editFailed')));
        return;
      }
      if (this._disposed || convId !== this.convKey) return;
      // 回退事件可能先于 invoke 的回包到达，这里只补还没撤掉的部分
      if (at >= 0) {
        this.items.splice(at + 1);
        this.items.splice(at, 1);
      }
      await this.sendText(text, attachmentIds, attachments);
    },

    async sendText(text, attachmentIds, attachments, msgId) {
      if (!api.aiSend) { this.error = { code: 'NO_BRIDGE', message: t('msg.needElectron') }; return; }
      const terminalRevision = this._terminalRevision;
      this._lastSent[this.convKey] = attachments || [];
      const id = msgId || nextUserId();
      // 会话身份与上下文必须在任何 await 之前固化：turnTargets 建连的空隙里用户切走会话时，
      // 请求仍要发回发起时的那场，否则问题整轮跑进切过去的会话（回复串台、原会话凭空消失）。
      const convId = this.convKey;
      const req = {
        sessionId: this.sessionId, convId, text, attachmentIds: attachmentIds || [], id,
        screen: this.screenText(), cwd: this.cwd, modelRef: this.modelRef, title: this.sessionTitle,
        targetAssets: this.targetsAssetPayload,
        scopeAll: this.scopeAll,
      };
      const restoreRevision = this._restoredConvs.get(convId);
      const currentHost = () => !this._disposed && this._aiLibraryRevision === store.aiLibraryRevision
        && this.sessionId === req.sessionId && this._terminalRevision === terminalRevision
        && this._restoredConvs.get(convId) === restoreRevision;
      // 新一轮提问开始了：上一轮若还在排空打字的余量立刻贴完，别让两轮文字抢同一台打字机
      this.flushTypewriter();
      const bubble = {
        key: nextKey(), kind: 'user', text, attachments: attachments || [],
        id, at: Date.now(), accepted: false,
      };
      this.items.push(bubble);
      const turn = this.startTurn('');
      this.error = null;
      this.running = true;
      // 侧栏图标要立刻转圈：列表数据要等 done 后刷新，不就地标记的话会晚一步才变
      this.markConvRunning();
      this.follow = true;
      // 主进程接手之前这条提问只存在于本地：记下来，切走再切回时按它把空白视图补回去
      this._pendingSends[convId || ''] = { convKey: convId, id, text, attachments: attachments || [], at: bubble.at };
      this.scrollToEnd();
      try {
        // 默认「全部资产」范围在这里就地建连（异步）：通道就绪后才把会话 id 清单递给主进程
        const targets = await this.turnTargets();
        if (!currentHost() || this._pendingSends[convId]?.id !== id) return;
        this._pendingSends[convId].dispatched = true;
        unwrap(await api.aiSend({ ...req, targets }));
        if (!currentHost()) return;
        bubble.accepted = true;
        // 成功回执不等于主进程已经开跑：兜底继续留着，等第一个事件到了再撤，
        // 否则正好在这段空隙切走的会话，切回来会既没消息也没转圈
      } catch (e) {
        if (!currentHost()) return;
        if (this._pendingSends[convId || ''] && this._pendingSends[convId || ''].id === id) delete this._pendingSends[convId || ''];
        const mine = convId === this.convKey;
        if (mine) {
          this.running = false;
          // 主进程在校验阶段就回绝了（未启用、上一条还没结束等），不该留下空回合
          this.removeTurn(turn);
          this.error = { code: e.code || 'AI_UI', message: e.message };
        }
        if (e.code !== 'AI_BUSY') {
          this.markConvIdle(convId.slice(3), convId);
          delete this._lastSent[convId];
          if (!mine && this.liveRows[convId]) this.liveRows[convId] = { ...this.liveRows[convId], running: false, failed: true };
        }
        this.logFail('send', e, { chars: text.length, attachments: (attachmentIds || []).length });
        // done 与下一轮 state 之间有个极短窗口 running 被置回 false，此时发的消息主进程仍在忙；
        // 退回队列，等当前轮结束的 state 事件统一 flush，不能就这么丢了。
        if (e.code === 'AI_BUSY') {
          const at = this.items.indexOf(bubble);
          if (at >= 0) this.items.splice(at, 1);
          const item = {
            id: 'q' + (this._queueSeq += 1), text, attachmentIds: attachmentIds || [], attachments: attachments || [], msgId: id,
          };
          // 排队消息归发起时的那场会话：切走后落进当前会话的队列就串了
          if (mine) this.queued.push(item);
          else (this.queuedByConv[convId] = this.queuedByConv[convId] || []).push(item);
        } else {
          // 其余失败把消息留在面板上并标记失败：用户发过的话不能因为一次失败就无声消失
          bubble.failed = true;
        }
        // 其余校验失败主进程不会发 state，队列要在这里接手，否则后续消息永远卡住
        if (e.code !== 'AI_BUSY' && mine) this.flushQueue();
      }
    },

    removeTurn(turn) {
      const at = this.items.indexOf(turn);
      if (at >= 0) this.items.splice(at, 1);
    },

    /** 引导采纳时收掉引导之前那个进行中的块：保留已有步骤，只摘掉进行中状态。 */
    closeRunningTurn() {
      const turn = this.items.filter((i) => i.kind === 'turn' && i.running).pop();
      if (!turn) return;
      this.endThink(turn);
      this.closeSay(turn);
      turn.live = '';
      turn.running = false;
    },

    async compactNow() {
      if (!this.available || this.running || this.compacting) return;
      const sessionId = this.sessionId;
      const convId = this.convKey;
      const active = () => !this._disposed && this.sessionId === sessionId && this.convKey === convId;
      this.compacting = true;
      try {
        const result = unwrap(await api.aiCompact({ sessionId, convId, modelRef: this.modelRef }));
        if (!active() || result.canceled) return;
        if (result.compacted) this.$message.success(this.$t('ai.compactDone'));
        else this.$message.info(this.$t('ai.compactUnchanged'));
      } catch (error) {
        this.logFail('compact', error);
        if (active()) {
          const key = 'err.' + (error.code || 'AI_REQUEST');
          const message = this.$t(key);
          this.$message.error(message === key ? this.$t('err.AI_REQUEST') : message);
        }
      } finally {
        if (active()) {
          this.compacting = false;
          this.flushQueue();
        }
      }
    },

    async cancel() {
      if (!this.sessionId || !api.aiCancel || this.stopping) return;
      // 主进程要等当前模型请求真正断开才回 done，中间可能静默几秒：先给出「正在停止」的反馈，
      // 否则按钮毫无变化，看起来就是点了没反应
      this.stopping = true;
      // 停止意味着「这一轮到此为止」：排队消息不再自动接着发，避免停完又自己开一轮
      const convId = this.convKey;
      const sessionId = this.sessionId;
      const revision = this._terminalRevision;
      const active = () => !this._disposed && this.sessionId === sessionId
        && this.convKey === convId && this._terminalRevision === revision;
      this._holdQueues[convId] = true;
      if (this._pendingSends[convId] && !this._pendingSends[convId].dispatched) {
        delete this._pendingSends[convId];
        delete this._lastSent[convId];
        if (this.recordId) this.markConvIdle(this.recordId, convId);
        this.settleStopped();
        return;
      }
      try {
        const r = unwrap(await api.aiCancel({ sessionId, convId }));
        // 主进程说这一轮已经不在跑（done 事件丢了或断连过）：就地收尾，别让按钮和计时一直挂着
        if (active() && r?.running === false) this.settleStopped();
      } catch (_) {
        if (active()) this.stopping = false;
      }
    },

    /** 等不到 done 时的兜底收尾：收掉进行中状态，并补一行终止提示。 */
    settleStopped() {
      this.running = false;
      this.stopping = false;
      this.flushTypewriter();
      const turn = this.items.filter((i) => i.kind === 'turn' && i.running).pop();
      if (turn) {
        this.endThink(turn);
        this.closeSay(turn);
        turn.live = '';
        turn.running = false;
        if (closeTurn(turn)) this.removeTurn(turn);
      }
      // 兜底路径没有 done 事件可依赖，终止提示只能在这里补一行
      this.items.push({ key: nextKey(), kind: 'note', text: this.$t('err.AI_CANCELED') });
      this.flushQueue();
    },

    /** 回合占用是"停下来再点一次"就能重来的动作冲突，用 toast 说一次，不钉在面板顶部。 */
    reportHistoryActionError(e) {
      if (e && e.code === 'AI_BUSY') {
        this.$message.warning(t('err.AI_BUSY'));
        return;
      }
      this.error = { code: e.code || 'AI_REQUEST', message: e.message };
    },

    /** 新建会话：把当前对话落成会话记录（工作台并行：跑着的直接切后台，不必等它结束） */
    async newSession() {
      if (this.archiveBusy) return;
      if (this.workspace) {
        // 有未发送的草稿时，「+」不新建空白，而是回到那份草稿——
        // 否则用户切走再点新建，刚填的内容就再也找不到了（草稿会话本身不在侧栏占位）。
        const slot = this.draftSlotKey;
        const d = slot && this.drafts[slot];
        if (slot && d && (String(d.input || '').trim() || (d.attachments || []).length)) {
          this.loadSession({ isLive: true, convKey: slot, title: '', running: false });
          return;
        }
        this.parkCurrent();
        this.clearLocal(true);
        this.draftSlotKey = '';
        await this.persistDraft('');
        return;
      }
      if (!this.items.length) { this.clearLocal(); return; }
      // 当前对话还在跑：不归档不阻塞，让它后台继续（done 会自动落盘），直接开新的
      if (this.running) {
        this.parkCurrent();
        this.clearLocal(true);
        this.refreshHistory();
        return;
      }
      // 已落盘的记录不再归档一次：write 会把 updatedAt 刷成 now，列表又会乱跳
      if (this.recordId) { this.parkCurrent(); this.clearLocal(true); this.refreshHistory(); return; }
      if (!api.aiArchiveSession) { this.error = { code: 'NO_BRIDGE', message: t('msg.needElectron') }; return; }
      this.archiveBusy = true;
      // 归档后会话改由记录键标识：先记下当前槽位，草稿要跟着搬到记录键上
      try {
        const r = unwrap(await api.aiArchiveSession({ sessionId: this.sessionId, convId: this.convKey, title: this.sessionTitle }));
        if (this._disposed) return;
        this.clearLocal();
        if (r && r.archived) {
          this.$message.success(t('ai.archived', { name: r.archived.title || t('ai.untitled') }));
          // 工作台侧栏常驻：归档出的新会话要立刻出现在列表里
          this.refreshHistory();
        }
      } catch (e) {
        this.reportHistoryActionError(e);
      } finally {
        this.archiveBusy = false;
      }
    },

    /** 换一个本地范围键种子：新建/清空会话时调用，让每条工作台会话的范围互不共享 */
    newLiveScope() {
      if (this.workspace) this.convKey = 'ws:ais-' + crypto.randomUUID();
    },

    /** keepLive=true 用于「正在跑的会话切到后台」：现场已由 parkCurrent 存进 liveRows，
     *  侧栏那条 live 行也要留着供切回；只有真正结束（归档成功/删除）才清掉它自己的那份。 */
    clearLocal(keepLive) {
      this._histSeq = (this._histSeq || 0) + 1;
      this.workspaceLoading = false;
      this.sessionLoading = false;
      this.targetDlg.visible = false;
      const departing = this.convKey;
      // 离开前的编辑区属于这场会话：先落草稿，再松开当前引用。
      // 工作台里附件是草稿的一部分，不能在这里删临时文件，否则切回来图就没了
      this.saveDraft(departing);
      this.items = [];
      // 旧会话的打字机积压还挂在 timer 上：不清掉会继续往已移除的节点里写字
      this.stopTypewriter();
      if (this.workspace) {
        this.input = '';
        this.attachments = [];
      } else {
        this.clearAttachments();
      }
      this.error = null;
      this.follow = true;
      this.railHover = -1;
      this.railActive = 0;
      this.sessionTitle = '';
      this.recordId = '';
      this.editingId = '';
      // 新建的会话按默认设置起步：会话级模型与审批覆盖不能沿用上一场
      this.sessionPermission = '';
      this.sessionModel = null;
      this.pickDefaultModel();
      // 清的是「离开的这场」会话自己的快照，别把别的并行会话一起抹掉
      if (!keepLive && departing && this.liveRows[departing]) delete this.liveRows[departing];
      // 新会话换新本地范围键：旧键的范围留给旧会话（切回时仍在），互不干扰
      this.newLiveScope();
      this.queued = [];
      this.ctx = { ...EMPTY_CTX };
      // 新会话自己没在跑：不清掉会把上一场会话的忙状态带过来，发送时被误排进队列
      this.running = false;
      this.stopping = false;
      this.agentOpen = false;
      this.agentView = null;
      this.refreshContext();
    },

    onSessionsRestored(records) {
      const applicable = (records || []).filter((record) => this.workspace
        ? record.assetId === 'a-workspace' && record.protocol === 'workspace'
        : record.protocol === 'ssh' && (!this.historyAsset?.assetId || this.historyAsset.assetId === record.assetId));
      if (!applicable.length) return;
      for (const record of this.workspace ? applicable : []) {
        const key = 'ws:' + record.id;
        this._restoredConvs.set(key, (this._restoredConvs.get(key) || 0) + 1);
        this._deletedConvs.delete(key);
        this._savedDraftKeys.delete(key);
        if (this.draftSlotKey === key) this.draftSlotKey = '';
        delete this.drafts[key];
        delete this._pendingSends[key];
        delete this._lastSent[key];
        delete this.liveRows[key];
        if (this.queuedByConv[key]?.length || (key === this.convKey && this.queued.length)) this._holdQueues[key] = true;
      }
      const active = applicable.find((record) => this.workspace ? 'ws:' + record.id === this.convKey : record.id === this.recordId);
      if (active) {
        this.running = false;
        this.stopping = false;
        if (this.workspace) {
          clearTimeout(this._draftTimer);
          this._draftTimer = null;
          this.loadHistory(true);
        } else {
          this._terminalRevision += 1;
          this._pendingSends = {};
          this.recordId = '';
          this.loadSession(active);
        }
      }
      this.refreshHistory(true);
    },

    async openHistory() {
      this.historyOpen = true;
      this.editingId = '';
      await this.refreshHistory();
    },

    /** silent=true 用于提问即刷新（时间/排序当场更新）：不亮侧栏 loading，避免每次提问都闪一下 */
    async refreshHistory(silent) {
      if (!this.available || !api.aiSessionList) return;
      // 同一场会话可能被多处同时刷新（done、审批事件、切会话）：只接受最后一次回包，
      // 否则先发后到的旧列表会把刚标记上的运行/未读状态又抹回去
      const seq = (this._listSeq = (this._listSeq || 0) + 1);
      if (!silent) this.historyLoading = true;
      try {
        const r = unwrap(await api.aiSessionList({ sessionId: this.sessionId }));
        if (this._disposed || seq !== this._listSeq) return;
        const nextSeen = { ...this.seenRecords };
        for (const s of (r.sessions || [])) {
          // 首次见到这条会话时按当前 updatedAt 记作已读：历史不该一进来就全是绿点；
          // 之后它在后台完成新一轮、updatedAt 变大且没被打开，才算未读。
          if (nextSeen[s.id] == null) nextSeen[s.id] = Number(s.updatedAt) || 0;
          // 正在看的这一条永远算已读：它的每一轮都在用户眼前写完，
          // 不跟着刷已读就会出现「刚看完回答，切走反而冒出未读点」。
          if (s.id && s.id === this.recordId) {
            nextSeen[s.id] = Math.max(Number(nextSeen[s.id]) || 0, Number(s.updatedAt) || 0);
          }
        }
        this.seenRecords = nextSeen;
        const incomingIds = Array.isArray(r.runningIds) ? r.runningIds : [];
        // 只有配置、没有内容的记录不占侧栏；草稿必须保留入口，重启后才能打开。
        const rawSessions = r.sessions || [];
        const runningSet = new Set(incomingIds);
        this.historyRows = this.workspace
          ? rawSessions.filter((s) => s.hasDraft || (s.messages || 0) > 0 || (s.steps || 0) > 0 || runningSet.has(s.id))
          : rawSessions;
        // 刚发出提问、主进程还没标 running 的那一小段，列表回包是空集：
        // 取并集，避免图标闪回空闲、切回时又找不到真实运行槽位
        const pendingConvs = Object.fromEntries(Object.entries(this.runningConvs)
          .filter(([key]) => this._pendingSends[key]));
        this.runningSessionIds = [...new Set([...incomingIds, ...Object.values(pendingConvs)])];
        this.waitingSessionIds = Array.isArray(r.waitingIds) ? r.waitingIds : [];
        const incomingConvs = r.runningConvs && typeof r.runningConvs === 'object' ? r.runningConvs : {};
        this.runningConvs = { ...pendingConvs, ...incomingConvs };
        this.historyAsset = r.asset || null;
        // 工作台并行会话没有「唯一当前记录」的概念，recordId 由 loadHistory/done/applySession 管理
        if (r.current && !this.workspace) this.recordId = r.current;
      } catch (e) {
        if (this._disposed || seq !== this._listSeq) return;
        this.error = { code: e.code || 'AI_REQUEST', message: e.message };
      } finally {
        if (seq === this._listSeq) this.historyLoading = false;
      }
    },

    /** 回合结束：把对应会话从「运行中」摘掉，侧栏图标即刻回到空闲态。 */
    markConvIdle(rid, ck) {
      if (!this.workspace || !rid) return;
      if (this.waitingSessionIds.includes(rid)) {
        this.waitingSessionIds = this.waitingSessionIds.filter((id) => id !== rid);
      }
      if (this.runningSessionIds.includes(rid)) {
        this.runningSessionIds = this.runningSessionIds.filter((id) => id !== rid);
      }
      const key = ck || this.convKey;
      if (this.runningConvs[key] === rid) {
        const next = { ...this.runningConvs };
        delete next[key];
        this.runningConvs = next;
      }
    },

    /** 提问即把本会话在侧栏标成运行中（未归档会话由 liveRow 的 running 覆盖，不在这里管）。 */
    markConvRunning(key = this.convKey, rid = this.recordId) {
      if (!this.workspace || !key || !rid) return;
      if (!this.runningSessionIds.includes(rid)) this.runningSessionIds = this.runningSessionIds.concat(rid);
      if (this.runningConvs[key] !== rid) this.runningConvs = { ...this.runningConvs, [key]: rid };
    },

    /** 未归档的当前对话也占一行，否则用户看不到「正在写的这条」在哪。
     *  工作台并行会话：切走后仍在后台跑的会话靠 liveRows 各占一行，点它切回。 */
    liveRow() {
      if (!this.workspace) {
        if (!this.items.length || this.recordId) return null;
        return this.buildLiveRow();
      }
      // 只负责「当前正在看的这一场」；切到后台的那些由 liveRows 在 historyRowsView 里补
      if (!this.historyRows.some((row) => 'ws:' + row.id === this.convKey) && this.items.length) return this.buildLiveRow();
      return null;
    },

    buildLiveRow() {
      const texts = [];
      // 列表摘要只关心看得见的内容：提问与正文算消息，命令、审批算步骤
      let nodes = 0;
      for (const i of this.items) {
        if (i.kind === 'user') { texts.push(i.text || (i.attachments || []).map((a) => a.name).join(' ')); continue; }
        if (i.kind !== 'turn') continue;
        for (const n of i.nodes) {
          if (n.nk === 'say' && String(n.text || '').trim()) texts.push(n.text);
          if (n.nk === 'cmd' || n.nk === 'ask' || n.nk === 'choice') nodes += 1;
        }
      }
      const at = Date.now();
      return {
        // 每场会话一个唯一的行 id：同时有多场后台会话时，统一用 'live' 会撞掉列表的 key
        id: this.workspace ? this.convKey.slice(3) : 'live', isLive: true,
        // 带上槽位身份：切走后点这条行要切回的正是这一场会话，不能用当前面板的 convKey 去猜
        convKey: this.convKey,
        // 未归档不等于还在跑：失败/停止后留在侧栏的那条快照不能再转圈
        running: !!this.running,
        // 等用户在面板里选/确认时给提醒图标；上一轮失败且没有在跑给异常图标
        waiting: !!this.awaitingInput,
        failed: !this.running && !!this.error && this.error.code !== 'AI_CANCELED',
        // 默认名 = 首条提问（与主进程归档的 autoTitle 同口径），AI 起名成功后再覆盖
        title: this.sessionTitle || clip(String(texts[0] || '').replace(/\s+/g, ' ').trim(), 40),
        updatedAt: at,
        messages: texts.length, steps: nodes,
        preview: clip(String(texts[texts.length - 1] || ''), 160),
      };
    },

    dayKey(ts) {
      const a = new Date(ts);
      const b = new Date();
      const da = new Date(a.getFullYear(), a.getMonth(), a.getDate()).getTime();
      const db = new Date(b.getFullYear(), b.getMonth(), b.getDate()).getTime();
      const diff = Math.round((db - da) / DAY_MS);
      return diff <= 0 ? 'Today' : diff === 1 ? 'Yesterday' : 'Earlier';
    },

    fmtTime(ts) {
      const d = new Date(ts);
      const hm = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
      return this.dayKey(ts) === 'Earlier'
        ? pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + hm
        : hm;
    },

    saveDraft(ck) {
      if (!this.workspace || !ck || (this.workspaceLoading && !this.drafts[ck])) return;
      this.drafts[ck] = { input: this.input, attachments: this.attachments.slice() };
      this.flushDraft();
    },

    scheduleDraft(event) {
      if (!this.workspace || event.target.composing || event.isComposing) return;
      this._workspaceTouched = true;
      clearTimeout(this._draftTimer);
      const value = event.target.value;
      this._draftTimer = setTimeout(() => this.flushDraft(), 350);
      this._pendingDraft = value;
    },

    flushDraft() {
      if (!this._draftTimer) return;
      this.persistDraft(this._pendingDraft);
    },

    async persistDraft(draft, convId = this.convKey) {
      if (!this.workspace || !api.aiWorkspaceDraft || this._aiLibraryRevision !== store.aiLibraryRevision) return;
      this._workspaceTouched = true;
      const active = convId === this.convKey;
      if (active) {
        clearTimeout(this._draftTimer);
        this._draftTimer = null;
      }
      const row = this.historyRows.find((item) => 'ws:' + item.id === convId);
      const hasRecord = !!row || (active && !!this.recordId);
      const hadDraft = this._savedDraftKeys.has(convId) || !!row?.hasDraft;
      const attachments = active ? this.attachments.slice() : this.drafts[convId]?.attachments || [];
      this.drafts[convId] = { input: draft, attachments };
      const hasContent = !!String(draft || '').trim() || attachments.length > 0;
      // 记录一份「尚未发送但有内容」的草稿槽，供点「+」时回到这里。
      // 是否算草稿只看有没有输入，不看 recordId——配置范围/模型会提前认领 recordId，
      // 但那不等于这条会话已经发送过消息。
      if (active) {
        if (hasContent) this.draftSlotKey = convId;
        else if (this.draftSlotKey === convId) this.draftSlotKey = '';
      } else if (hasContent && !this.draftSlotKey) {
        this.draftSlotKey = convId;
      }
      // 空草稿不落盘：没有内容就没有可恢复的东西，也不该在主进程留下空记录
      if (!hasContent && !hasRecord && !hadDraft) return;
      if (hasContent) this._savedDraftKeys.add(convId);
      try {
        unwrap(await api.aiWorkspaceDraft({
          sessionId: this.sessionId, convId, draft, draftAttachmentIds: attachments.map((file) => file.id),
        }));
        // 新空草稿不用落盘，但清空已保存的草稿必须更新原记录。
        if (!hasContent && !String(this.drafts[convId]?.input || '').trim()
          && !this.drafts[convId]?.attachments?.length) this._savedDraftKeys.delete(convId);
        if (!this._disposed && (hasContent ? !hasRecord && !hadDraft : hadDraft)) this.refreshHistory(true);
      } catch (e) {
        this.reportSessionWriteError(convId, e);
      }
    },

    /** 选范围/权限/模型等操作会让主进程建好空记录，这里认领它的 id。
     *  不再主动刷新历史列表：认领不等于发送，纯草稿会话不该因此出现在侧栏；
     *  真正发送后由 record 事件刷新，那时它才有消息可展示。 */
    acceptWorkspaceRecord(convId) {
      if (!this._disposed && this.convKey === convId && !this.recordId) this.recordId = convId.slice(3);
    },

    reportSessionWriteError(convId, e) {
      this.logFail('session save', e, { convId });
      if (!this._disposed && this.convKey === convId) this.reportHistoryActionError(e);
    },

    /** 切回会话时恢复草稿；没有草稿就是干净的编辑区。附件只换引用，不删临时文件。 */
    restoreDraft(ck, savedInput, savedAttachments) {
      if (!this.workspace) return;
      const d = ck && this.drafts[ck];
      this.input = d ? String(d.input || '') : (savedInput || '');
      this.attachments = (d?.attachments || savedAttachments || []).slice();
    },

    /** 切走当前会话前的现场保管：排队消息、进行中会话的侧栏快照都随会话身份存放。
     *  进行中的流式回答由主进程 liveNodes 负责，这里只维护「哪几场会话还在后台跑」。 */
    parkCurrent() {
      if (!this.workspace) return;
      const ck = this.convKey;
      if (!ck) return;
      this.saveDraft(ck);
      this.stopTypewriter();
      // 离开前把「这条会话已经看到最新」记下来：只在它没有在跑时才补记，
      // 后台还在跑的会话结束后仍应正常冒出未读点。
      if (this.recordId && !this.running) {
        this.seenRecords = {
          ...this.seenRecords,
          [this.recordId]: Math.max(Number(this.seenRecords[this.recordId]) || 0, Date.now()),
        };
      }
      this.queuedByConv[ck] = this.queued;
      this.queued = [];
      if (!this.items.length) return;
      if (this.historyRows.some((row) => 'ws:' + row.id === ck)) {
        // 离开的是一场已落盘会话：它自己有记录行，留着快照只会渲染出重复的一条
        if (this.liveRows[ck]) delete this.liveRows[ck];
        return;
      }
      this.liveRows[ck] = { ...this.buildLiveRow(), convKey: ck };
    },

    async loadSession(s) {
      this.historyOpen = false;
      if (this.workspace) {
        const key = s.isLive ? s.convKey : 'ws:' + s.id;
        if (!key || key === this.convKey) return;
        this._loadSeq = (this._loadSeq || 0) + 1;
        this.parkCurrent();
        this.convKey = key;
        this.recordId = s.isLive ? '' : s.id;
        this.items = [];
        this.queued = this.queuedByConv[key] || [];
        this.running = !!s.running;
        this.stopping = false;
        this.error = null;
        this.follow = true;
        this.railHover = -1;
        this.railActive = 0;
        this.sessionTitle = s.title || '';
        this.sessionPermission = '';
        this.sessionModel = null;
        this.modelKey = '';
        this.ctx = { ...EMPTY_CTX };
        this.agentOpen = false;
        this.agentView = null;
        this.targetDlg.visible = false;
        this.restoreDraft(key);
        const selection = this._loadSeq;
        this.workspaceLoading = true;
        this.sessionLoading = true;
        try {
          await this.loadHistory(!s.isLive);
        } finally {
          if (selection === this._loadSeq) {
            this.workspaceLoading = false;
            this.sessionLoading = false;
          }
        }
        this.refreshHistory(true);
        return;
      }
      if (s.isLive || s.id === this.recordId || !api.aiSessionOpen) return;
      const seq = this._loadSeq = (this._loadSeq || 0) + 1;
      this.historyLoading = true;
      try {
        const r = unwrap(await api.aiSessionOpen({ sessionId: this.sessionId, convId: 'ws:' + s.id, id: s.id }));
        if (this._disposed || seq !== this._loadSeq) return;
        this.applySession(r.session, r);
        this.refreshHistory();
      } catch (e) {
        if (!this._disposed && seq === this._loadSeq) this.reportHistoryActionError(e);
      } finally {
        if (seq === this._loadSeq) this.historyLoading = false;
      }
    },

    applySession(rec, extra) {
      this.stopTypewriter();
      this.railHover = -1;
      this.railActive = 0;
      // 打开即视为已读：清掉这条会话的未读绿点（用新对象触发响应式）
      if (rec && rec.id) this.seenRecords = { ...this.seenRecords, [rec.id]: Number(rec.updatedAt) || 0 };
      // 会话级覆盖按这条会话自己恢复：清了再取默认会让权限条与下拉停在上一条会话的值上
      this.sessionPermission = (extra && extra.permissionOverride) || '';
      if (this.workspace) this.restoreDraft(this.convKey, rec.draft);
      this.sessionModel = (extra && extra.modelOverride) || null;
      this.pickDefaultModel();
      this.items = rowsFromRecord(rec.messages);
      this.error = null;
      this.follow = true;
      this.sessionTitle = rec.title || '';
      this.recordId = rec.id;
      // 会话里引用的目标资产跟着恢复：已有的后台通道复用，没连的静默建连，chips 状态点呈现进度
      const extras = Array.isArray(rec.targetAssets)
        ? rec.targetAssets.map((t) => t && t.assetId).filter(Boolean)
        : [];
      if (extras.length) this.resolveTargetAssets(extras);
      this.refreshContext();
      this.scrollToEnd();
    },

    startRename(s) {
      this.editingId = s.id;
      this.editingTitle = s.title || '';
      // 重命名框在共用子组件里，聚焦由它的 editingId watch 处理
    },

    /** 会话右键菜单：定位于光标（贴边收拢），挂全局关闭监听；live 行没有落盘记录，不弹菜单 */
    openSessMenu(row, ev) {
      if (!row || row.isLive) return;
      // 菜单已开着时再右键另一行：先摘干净旧监听，避免重复注册
      this.closeSessMenu();
      const MENU_W = 190;
      const MENU_H = 190;
      this.sessMenu = {
        visible: true,
        row,
        x: Math.max(4, Math.min(ev.clientX, window.innerWidth - MENU_W - 8)),
        y: Math.max(4, Math.min(ev.clientY, window.innerHeight - MENU_H - 8)),
      };
      document.addEventListener('mousedown', this._sessMenuClose, true);
      document.addEventListener('keydown', this._sessMenuEsc, true);
      window.addEventListener('blur', this._sessMenuBlur, true);
    },

    closeSessMenu() {
      if (!this.sessMenu.visible) return;
      this.sessMenu = { ...this.sessMenu, visible: false, row: null };
      document.removeEventListener('mousedown', this._sessMenuClose, true);
      document.removeEventListener('keydown', this._sessMenuEsc, true);
      window.removeEventListener('blur', this._sessMenuBlur, true);
    },

    /** 菜单动作全部回抛既有方法：重命名走行内编辑框，删除走 deleteSession（含清空联动） */
    async onSessMenu(cmd) {
      const row = this.sessMenu.row;
      this.closeSessMenu();
      if (!row || row.isLive) return;
      if (cmd === 'rename') { this.startRename(row); return; }
      if (cmd === 'delete') {
        // 原行内按钮自带 popconfirm，菜单化后确认不能丢
        ElMessageBox.confirm(
          t('ai.histDeleteWarn', { name: row.title || t('ai.untitled') }),
          t('ai.histDelete'),
          { confirmButtonText: t('ai.histDelete'), cancelButtonText: t('msg.cancel'), type: 'warning' },
        ).then(() => this.deleteSession(row)).catch(() => {});
        return;
      }
      if (cmd === 'pin') {
        try {
          const r = unwrap(await api.aiSessionPin({ sessionId: this.sessionId, assetId: row.assetId, protocol: row.protocol, id: row.id, pinned: !row.pinned }));
          const hit = this.historyRows.find((x) => x.id === row.id);
          if (hit && r && r.session) hit.pinned = !!r.session.pinned;
        } catch (e) {
          this.reportHistoryActionError(e);
        }
        return;
      }
      if (cmd === 'export') {
        try {
          const r = unwrap(await api.aiSessionExport({ sessionId: this.sessionId, assetId: row.assetId, protocol: row.protocol, id: row.id }));
          if (r && r.ok) this.$message.success(t('ai.exported', { name: row.title || t('ai.untitled') }));
        } catch (e) {
          this.reportHistoryActionError(e);
        }
      }
    },

    async saveRename(s) {
      const title = this.editingTitle.trim();
      this.editingId = '';
      if (!title) return;
      if (s.isLive) {
        this.sessionTitle = title;
        this.$message.success(t('ai.renamed', { name: title }));
        return;
      }
      if (!api.aiSessionRename) return;
      try {
        const r = unwrap(await api.aiSessionRename({ sessionId: this.sessionId, assetId: s.assetId, protocol: s.protocol, id: s.id, title }));
        const hit = this.historyRows.find((x) => x.id === s.id);
        if (hit) hit.title = r.session.title;
        if (s.id === this.recordId) this.sessionTitle = r.session.title;
        this.$message.success(t('ai.renamed', { name: r.session.title }));
      } catch (e) {
        this.error = { code: e.code || 'AI_REQUEST', message: e.message };
      }
    },

    async deleteSession(s) {
      if (!api.aiSessionDelete) return;
      try {
        const draftKey = 'ws:' + s.id;
        if (this.workspace && this._pendingSends[draftKey]) throw { code: 'AI_BUSY' };
        const r = unwrap(await api.aiSessionDelete({ sessionId: this.sessionId, assetId: s.assetId, protocol: s.protocol, id: s.id }));
        this.historyRows = this.historyRows.filter((x) => x.id !== s.id);
        if (this.workspace && draftKey === this.convKey) {
          this.clearLocal();
        } else if (r?.cleared) this.clearLocal();
        const draft = this.drafts[draftKey];
        if (this.workspace) {
          this._deletedConvs.add(draftKey);
          this._savedDraftKeys.delete(draftKey);
          if (this.draftSlotKey === draftKey) this.draftSlotKey = '';
          const ids = (draft?.attachments || []).map((a) => a.id).concat(
            (this.queuedByConv[draftKey] || []).flatMap((item) => item.attachmentIds || []),
          );
          if (ids.length) this.dropAttachmentIds([...new Set(ids)]);
          delete this.drafts[draftKey];
          delete this.queuedByConv[draftKey];
          delete this.liveRows[draftKey];
          delete this._holdQueues[draftKey];
          releaseAiTargets(draftKey);
          this.refreshHistory(true);
        }
        this.$message.success(t('ai.deleted', { name: s.title || t('ai.untitled') }));
      } catch (e) {
        this.reportHistoryActionError(e);
      }
    },

    async decide(node, decision) {
      // 编辑态下点「执行修改后的命令」：把改后的命令一起发回主进程，实际执行以它为准
      const edited = decision === 'allow' && node.editing && typeof node.editCommand === 'string'
        ? node.editCommand.trim()
        : '';
      node.decided = decision;
      if (!api.aiApprove) return;
      const sessionId = this.sessionId;
      const convId = this.convKey;
      const selection = this._loadSeq;
      try {
        const payload = { sessionId, convId, requestId: node.requestId, decision };
        if (edited && edited !== node.command) payload.command = edited;
        const r = unwrap(await api.aiApprove(payload));
        if (node.settled) return;
        // stale 说明主进程早已把这条审批结掉（整轮被停止或会话结束）。把卡片恢复成可点只会永远点不动，
        // 所以按「未执行」收场，命令本身确定没有跑过。
        if (r && r.ok === false) node.decided = 'canceled';
        // 主进程以改后的命令为准：卡片跟着显示真正执行的那一条
        else if (payload.command) node.command = payload.command;
        // 允许、拒绝、过期都一样：编辑态收掉，卡片回到结论态
        node.editing = false;
        node.editCommand = '';
      } catch (e) {
        if (node.settled) return;
        node.decided = '';
        if (!this._disposed && this.sessionId === sessionId && this.convKey === convId && this._loadSeq === selection) {
          this.error = { code: e.code || 'AI_REQUEST', message: e.message };
        }
      }
    },

    /** 审批卡进入编辑态：把命令原文带出来，改完点「执行修改后的命令」才发回主进程。 */
    editApproval(node) {
      node.editCommand = node.command || '';
      node.editing = true;
    },

    cancelApprovalEdit(node) {
      node.editing = false;
      node.editCommand = '';
    },

    /** 计划卡的完成计数：已完成 / 总数。 */
    todoDone(node) {
      return (node.todos || []).filter((t) => t.status === 'completed').length;
    },

    /** 计划完成度：进度条按百分比走，全空时是 0。 */
    todoPct(node) {
      const total = (node.todos || []).length;
      return total ? Math.round((this.todoDone(node) / total) * 100) : 0;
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

    toggleAgentEntry(entry) {
      entry.open = !entry.open;
      if (entry.open) this.scrollAgentLog();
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

    /** 打开子代理详情：直接引用节点，弹窗里能实时看到它继续跑步骤 */
    openAgent(node) {
      this.agentView = node;
      this.agentOpen = true;
      // 跑着的从底部开始跟；已经结束的从头看，别一打开就被拽到最后
      this.agFollow = node.state === 'running';
      if (this.agFollow) {
        this.scrollAgentLog();
        this.scrollAgentThink();
      }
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
      return TOOL_ICONS[step && step.tool] || 'Search';
    },

    /** 反问的答复同样走 ai:approve，只是 decision 换成选中的那一项文本；不选就什么都不发。 */
    async pick(node, option, freeform) {
      node.picked = option;
      node.state = 'picked';
      if (!api.aiApprove) return;
      const sessionId = this.sessionId;
      const convId = this.convKey;
      const selection = this._loadSeq;
      try {
        const r = unwrap(await api.aiApprove({ sessionId, convId, requestId: node.requestId, choice: option, freeform: !!freeform }));
        if (node.settled) return;
        if (r && r.ok === false) { node.picked = ''; node.state = 'skipped'; }
      } catch (e) {
        if (node.settled) return;
        node.picked = '';
        node.state = 'waiting';
        if (!this._disposed && this.sessionId === sessionId && this.convKey === convId && this._loadSeq === selection) {
          this.error = { code: e.code || 'AI_REQUEST', message: e.message };
        }
      }
    },

    /** 「其他」的自由文本：提问期间输入框是锁的，只能在卡片里回答。 */
    submitOther(node) {
      const text = String(node.other || '').trim().slice(0, 200);
      if (!text || node.state !== 'waiting') return;
      node.other = '';
      this.pick(node, text, true);
    },

    async setPermission(id) {
      if (this.savingPermission || this.workspaceLoading || id === this.permission) return;
      this._workspaceTouched = true;
      const convId = this.convKey;
      if (id === 'full') {
        try {
          await this.$confirm(t('ai.fullWarn'), t('ai.fullTitle'), {
            confirmButtonText: t('ai.fullOk'),
            cancelButtonText: t('msg.cancel'),
            type: 'warning',
          });
        } catch (_) { return; }
      }
      if (this._disposed || convId !== this.convKey) return;
      if (!api.aiSetPermission) { this.error = { code: 'NO_BRIDGE', message: t('msg.needElectron') }; return; }
      this.savingPermission = true;
      try {
        unwrap(await api.aiSetPermission({ sessionId: this.sessionId, convId, permission: id }));
        if (this.workspace) this.acceptWorkspaceRecord(convId);
        if (this.convKey === convId) this.sessionPermission = id;
      } catch (e) {
        this.reportSessionWriteError(convId, e);
      } finally {
        this.savingPermission = false;
      }
    },

    /** 选模型只改本会话：随每次请求把 modelRef 递给主进程，不写设置的默认模型。 */
    async setModel(key) {
      if (this.workspaceLoading || !api.aiSetModel) return;
      this._workspaceTouched = true;
      const [serviceId, modelId] = String(key).split('::');
      if (!serviceId || !modelId) return;
      const convId = this.convKey;
      try {
        unwrap(await api.aiSetModel({ sessionId: this.sessionId, convId, modelRef: { serviceId, modelId } }));
        if (this.workspace) this.acceptWorkspaceRecord(convId);
        if (this._disposed || this.convKey !== convId) return;
        this.modelKey = key;
        this.sessionModel = { serviceId, modelId };
        this.refreshContext();
      } catch (e) {
        this.reportSessionWriteError(convId, e);
      }
    },

    openSettings() {
      store.settingsDialog = true;
    },

    onKeydown(e) {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        this.send(e.ctrlKey || e.metaKey ? 'steer' : 'queue');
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

    /**
     * 行级 v-memo 依赖：会话长起来后流式每拍只重绘正在输出的那一行，历史行依赖不变直接复用 vnode。
     * 运行中的行塞一个永不相等的新对象，保证每拍都跟；非运行行把模板读到的可变字段全列进依赖。
     */
    rowMemo(row) {
      if (row.running) return [{}];
      let memo = this._rowDeps.get(row);
      if (!memo) {
        memo = computed(() => this.rowDependencies(row));
        this._rowDeps.set(row, memo);
      }
      return memo.value;
    },
    rowDependencies(row) {
      const deps = [row, this.actCap, this.$t('ai.turnDone')];
      if (row.kind === 'user' || row.kind === 'steer') {
        deps.push(row.text, row.editing, row.editText, row.failed, row.at, row.state, row.attachments);
        return deps;
      }
      if (row.kind === 'note') {
        deps.push(row.text);
        return deps;
      }
      deps.push(row.ms, row.usage, row.label, row.truncated, row.clipped, row.live, row.liveStart);
      const blk = row.blk || {};
      for (const k of Object.keys(blk)) deps.push(k, blk[k]);
      for (const n of row.nodes || []) {
        if (n.nk === 'todo') deps.push(this.running);
        deps.push(
          n, n.open, n.nk, n.running, n.typing, n.text, n.state, n.ms, n.exitCode, n.progress,
          n.decided, n.picked, n.question, n.options, n.command, n.name, n.auto, n.reason,
          n.readOnly, n.hosts, n.todos, n.entries && n.entries.length, n.steps, n.task,
          n.summary, n.agentId, n.startedAt, n.editing, n.editCommand, n.output,
        );
      }
      return deps;
    },

    /** 距底部还有余量就算「不在末尾」，留 24px 容忍滚动回整与亚像素。 */
    atBottom() {
      const el = this.$refs.logEl;
      if (!el) return true;
      return el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    },
    onLogScroll() {
      // 收起时容器 display:none，布局塌缩引发的滚动不算用户上翻，否则收起前的位置就丢了
      if (!this.open || !this.$refs.logEl?.clientHeight) return;
      this.follow = this.atBottom();
      if (this.workspace) this.queueRailActive();
    },
    goBottom() {
      this.follow = true;
      this.scrollToEnd();
    },
    /** 悬停刻度：定位预览卡片，靠近上下边缘时收拢在对话区内。 */
    onRailEnter(i, ev) {
      this.railHover = i;
      const main = this.$refs.mainEl;
      const tick = ev && ev.currentTarget;
      if (!main || !tick) return;
      const mr = main.getBoundingClientRect();
      const tr = tick.getBoundingClientRect();
      const half = 86;
      const y = tr.top + tr.height / 2 - mr.top;
      this.railTipTop = Math.max(half, Math.min(Math.max(half, mr.height - half), y));
    },
    /** 点击刻度时先停止贴底，避免流式输出将视图拉回末尾。 */
    jumpAnchor(a, i) {
      const log = this.$refs.logEl;
      if (!log || !a) return;
      const el = [...log.querySelectorAll('[data-row-key]')].find((x) => x.getAttribute('data-row-key') === a.key);
      if (!el) return;
      this.follow = false;
      this.railActive = i;
      const offset = el.getBoundingClientRect().top - log.getBoundingClientRect().top;
      if (this.workspace && Math.abs(offset) > log.clientHeight) {
        // 跳过多屏时，中间离屏行的占位高度会在平滑滚动过程中变化，直接定位到目标行。
        el.scrollIntoView({ block: 'start', behavior: 'instant', container: 'nearest' });
        return;
      }
      const top = log.scrollTop + offset - 8;
      log.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
    },
    queueRailActive() {
      if (this._railRaf) return;
      const run = () => {
        this._railRaf = 0;
        this.updateRailActive();
      };
      this._railRaf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(run) : setTimeout(run, 16);
    },
    /** 滚动态标出当前阅读到的提问：贴在末尾时直接认最后一问，不用逐行量高度。 */
    updateRailActive() {
      const anchors = this.railAnchors;
      const log = this.$refs.logEl;
      if (!log || anchors.length < 2) { this.railActive = 0; return; }
      if (this.atBottom()) { this.railActive = anchors.length - 1; return; }
      const els = new Map();
      for (const el of log.querySelectorAll('[data-row-key]')) els.set(el.getAttribute('data-row-key'), el);
      const edge = log.getBoundingClientRect().top + log.clientHeight * 0.32;
      let active = 0;
      for (let i = 0; i < anchors.length; i += 1) {
        const el = els.get(anchors[i].key);
        if (!el) continue;
        if (el.getBoundingClientRect().top <= edge) active = i;
        else break;
      }
      this.railActive = active;
    },
    /** 流式增量只在用户没有往上翻时才把会话区拽到底部。 */
    stick() {
      this.scrollBodies();
      if (this.follow) this.scrollToEnd();
    },
    /** 过程段有最大高度，新步骤到达后把展开中的段滚到最末尾，否则最新一条会顶出可视区；命令输出块同理。 */
    scrollBodies() {
      if (this._bodyPending) return;
      this._bodyPending = true;
      this.$nextTick(() => {
        this._bodyPending = false;
        // 组件是 Vue3 多根组件（根级还有 el-image-viewer），$el 是占位锚点不是元素，
        // 必须从 logEl 起查，否则这里会静默失效
        const root = this.$refs.logEl;
        if (!root || !root.querySelectorAll) return;
        root.querySelectorAll('.turn-body[data-live="1"]').forEach((el) => {
          el.scrollTop = el.scrollHeight;
          // 命令输出在完成时一次性灌入且同样有上限：不贴底就只能看到开头，而结果和错误都在结尾
          el.querySelectorAll('.cmd-out').forEach((o) => { o.scrollTop = o.scrollHeight; });
        });
      });
    },

    scrollToEnd() {
      this.$nextTick(() => {
        const el = this.$refs.logEl;
        if (el) el.scrollTop = el.scrollHeight;
      });
    },
    /** 思考块有最大高度，流式输出超出后自动滚到最末尾看到最新内容；最大高度不变。 */
    scrollThink() {
      if (this._thinkPending) return;
      this._thinkPending = true;
      this.$nextTick(() => {
        this._thinkPending = false;
        // 多根组件下 $el 是占位锚点，从 logEl 起查
        const root = this.$refs.logEl;
        if (!root || !root.querySelector) return;
        const el = root.querySelector('.think-text.typing');
        if (el) el.scrollTop = el.scrollHeight;
      });
    },

    /** 会话区高度随侧栏拖动/拆分窗口变化，细节上限只能实测，不能按视口估。 */
    observeLog() {
      if (typeof ResizeObserver !== 'function') return;
      if (this._ro) this._ro.disconnect();
      this._ro = new ResizeObserver(() => this.syncCap());
      if (this.$refs.logEl) this._ro.observe(this.$refs.logEl);
      this.syncCap();
    },
    syncCap() {
      const el = this.$refs.logEl;
      if (!el || !el.clientHeight) return;
      this.actCap = Math.max(CAP_MIN, Math.round(el.clientHeight * CAP_RATIO));
      // 全屏切换、拖分隔条、缩放窗口都会让会话区重排、离底一截；仍停在底部时重新贴回去
      this.stick();
    },

    /** 心跳只在有东西在跳动时开启：进行中的回合、等审批/等选择的秒数。 */
    setTicker(on) {
      if (this._tick) {
        clearInterval(this._tick);
        this._tick = null;
      }
      if (!on) return;
      this._tick = setInterval(() => { this.tickNow = Date.now(); }, TICK_MS);
    },
  },
};
</script>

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
.ws-side {
  flex: none;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 8px 8px;
  background: color-mix(in srgb, var(--bg-panel) 80%, var(--bg-elevated));
  border-right: 1px solid var(--border);
}
/* 会话右键菜单：与行内卡片同语言的小浮层，主题变量全套跟随 */
.sess-menu {
  position: fixed;
  z-index: 3000;
  min-width: 150px;
  padding: 5px;
  background: var(--bg-elevated-solid, var(--bg-elevated));
  border: 1px solid var(--border-strong);
  border-radius: var(--r-panel);
  box-shadow: var(--shadow-3);
  display: flex;
  flex-direction: column;
}
.sess-menu-item {
  display: flex;
  align-items: center;
  gap: 9px;
  height: 32px;
  padding: 0 11px;
  border: none;
  border-radius: var(--r-ctl);
  background: none;
  color: var(--text);
  font-size: calc(13px * var(--fs-scale));
  cursor: pointer;
  text-align: left;
}
.sess-menu-item .el-icon { font-size: calc(13px * var(--fs-scale)); color: var(--text-2); }
.sess-menu-item:hover { background: var(--bg-hover); }
.sess-menu-item.is-danger { color: var(--danger); }
.sess-menu-item.is-danger .el-icon { color: var(--danger); }
.sess-menu-item.is-danger:hover { background: color-mix(in srgb, var(--danger) 12%, transparent); }
.sess-menu-sep { height: 1px; margin: 4px 6px; background: color-mix(in srgb, var(--border) 85%, transparent); }

.ws-tools {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
}
.ws-search { flex: 1; min-width: 0; --el-input-height: 28px; }
.ws-search :deep(.el-input__wrapper) {
  background: var(--bg-sunken);
  box-shadow: inset 0 0 0 1px var(--border);
}
.ws-search :deep(.el-input__wrapper.is-focus) { box-shadow: inset 0 0 0 1px var(--accent); }
.ws-add {
  flex: none;
  width: 28px;
  height: 28px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--border);
  border-radius: var(--r-ctl);
  background: var(--bg-sunken);
  color: var(--accent);
  cursor: pointer;
  font-size: calc(14px * var(--fs-scale));
  transition: color var(--dur-1) var(--ease), border-color var(--dur-1) var(--ease),
    background var(--dur-1) var(--ease);
}
.ws-add:hover {
  background: var(--accent-soft);
  border-color: color-mix(in srgb, var(--accent) 45%, var(--border));
}
.ws-add:disabled { opacity: 0.6; cursor: default; }
.ws-list { flex: 1; min-height: 0; overflow-y: auto; padding: 2px 2px 6px; }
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
.ai-main {
  flex: 1;
  min-height: 0;
  position: relative;
  display: flex;
}
.ai-log {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 12px 24px 16px 10px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
/* 工作台对话区留白放松一档：气泡与命令块之间靠空白分段，不靠线。
   内容收进 812px 居中列——宽屏下正文不铺满整行，读起来才不费劲 */
.is-workspace .ai-log { padding: 24px 28px 10px; gap: 16px; }
.is-workspace .ai-log > * { max-width: 812px; width: 100%; margin-left: auto; margin-right: auto; }
/* 底部渐隐：上翻离开底部时，最后几行朝输入区淡出，提示下面还有内容。
   贴底时不做——刚出的答复被淡掉会被误读成还没写完。用遮罩而不是 backdrop-filter：
   13px 正文经不起真模糊，糊一层反而更难读。 */
.ai-log.is-faded {
  -webkit-mask-image: linear-gradient(to bottom, #000 calc(100% - 56px), transparent 100%);
  mask-image: linear-gradient(to bottom, #000 calc(100% - 56px), transparent 100%);
}
.ai-empty { color: var(--text-3); font-size: calc(12.5px * var(--fs-scale)); line-height: 1.8; padding: 6px 4px; }
.ai-empty-title {
  font-size: calc(14.5px * var(--fs-scale));
  font-weight: 600;
  line-height: 1.5;
  color: var(--text);
  margin-bottom: 10px;
  letter-spacing: -0.01em;
}
/* 能力清单：项目符号用 CSS 画的圆点，不拿字符充当图标 */
.ai-empty-caps { display: flex; flex-direction: column; gap: 5px; margin: 0; padding: 0; list-style: none; }
.ai-empty-caps li {
  position: relative;
  padding-left: 13px;
  font-size: calc(12.5px * var(--fs-scale));
  line-height: 1.7;
  color: var(--text-2);
}
.ai-empty-caps li::before {
  content: '';
  position: absolute;
  left: 3px;
  top: calc(0.85em - 2px);
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: var(--text-3);
}
/* 空会话当欢迎页：标题 + 能力清单 + 范围提示，不画插画也不放卡片 */
.is-workspace .ai-empty { padding: 44px 0 0; }
.is-workspace .ai-empty-title { font-size: calc(19px * var(--fs-scale)); margin-bottom: 14px; }
.is-workspace .ai-empty-caps { gap: 7px; }
.is-workspace .ai-empty-caps li { font-size: calc(13px * var(--fs-scale)); }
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
.ai-empty-warn {
  margin-top: 12px;
  color: var(--warning);
  font-size: calc(12px * var(--fs-scale));
  line-height: 1.7;
}
.ai-item { font-size: calc(13px * var(--fs-scale)); flex: none; }
/* 切回工作台时只排版视口附近的消息，离屏行保留上次测得的高度。 */
.is-workspace .ai-item {
  content-visibility: auto;
  contain-intrinsic-block-size: auto 96px;
  scroll-margin-top: 8px;
}
/* 用户消息：右对齐的浅底块，无描边无头像，宽度收到 76%，和正文列拉开主次 */
.msg-user {
  margin-left: auto;
  width: fit-content;
  max-width: 76%;
  background: var(--bg-elevated);
  border: none;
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
  border: 1px solid color-mix(in srgb, var(--danger) 50%, transparent);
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
.att-chip {
  display: inline-flex; align-items: center; gap: 5px; min-width: 0; max-width: 190px;
  padding: 3px 6px; border: 1px solid color-mix(in srgb, var(--border) 85%, transparent); border-radius: var(--r-ctl); background: var(--bg-elevated);
}
.att-thumb { width: 20px; height: 20px; border-radius: var(--r-ctl); object-fit: cover; flex: none; }
.att-chip.is-image {
  position: relative; width: 40px; height: 40px; max-width: none; padding: 0;
  overflow: visible; cursor: zoom-in;
}
.att-chip.is-image .att-thumb { width: 100%; height: 100%; border-radius: var(--r-ctl); }
.att-x.is-corner {
  position: absolute; top: -6px; right: -6px; width: 16px; height: 16px; z-index: 1;
  background: var(--bg-elevated); border: 1px solid color-mix(in srgb, var(--border) 85%, transparent); border-radius: 50%;
  opacity: 0;
}
.att-chip.is-image:hover .att-x.is-corner { opacity: 1; }
.att-file { font-size: calc(13px * var(--fs-scale)); color: var(--text-3); flex: none; }
.att-name { font-size: calc(11px * var(--fs-scale)); color: var(--text-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.att-size { font-size: calc(11px * var(--fs-scale)); color: var(--text-3); flex: none; }
.att-x {
  flex: none; width: 16px; height: 16px; display: inline-flex; align-items: center; justify-content: center;
  border: none; border-radius: var(--r-ctl); background: none; color: var(--text-3); font-size: calc(11px * var(--fs-scale)); cursor: pointer;
}
.att-x:hover { background: var(--bg-hover); color: var(--text); }
.steer-wait { display: inline-block; margin-left: 6px; font-size: calc(11px * var(--fs-scale)); color: var(--text-3); }
.msg-atts.is-steer { display: flex; margin-top: 4px; }
.steer-att { display: inline-flex; align-items: center; gap: 3px; max-width: 180px; font-size: calc(11px * var(--fs-scale)); color: var(--text-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.steer-att .el-icon { flex: none; }
@keyframes ai-blink { 50% { opacity: 0; } }
/* 一次提问 = 一个逻辑回合，但视觉上不是一座卡片：正文平铺在时间线上，过程按段折叠并缩进在左侧细线里 */
.turn {
  display: flex; flex-direction: column; gap: 5px;
}
.blk { display: flex; flex-direction: column; }
/* 折叠体：grid-template-rows 0fr→1fr 走高度过渡，内容高度未知也能平滑收放。
   收起动画结束后才 visibility:hidden，动画期间仍可见，收起后内部按钮不进 Tab 键顺序。 */
.fold {
  display: grid;
  grid-template-rows: 0fr;
  opacity: 0;
  visibility: hidden;
  transition: grid-template-rows 0.22s cubic-bezier(0.4, 0, 0.2, 1), opacity 0.18s ease,
    visibility 0s linear 0.22s;
}
.fold.is-open {
  grid-template-rows: 1fr;
  opacity: 1;
  visibility: visible;
  transition: grid-template-rows 0.22s cubic-bezier(0.4, 0, 0.2, 1), opacity 0.22s ease,
    visibility 0s linear 0s;
}
.fold-inner { min-height: 0; overflow: hidden; }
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
.act { animation: ai-act-in 0.2s ease-out both; }
@keyframes ai-act-in {
  from { opacity: 0; transform: translateY(-2px); }
  to { opacity: 1; transform: none; }
}
.act-head {
  display: flex; align-items: center; gap: 7px; width: 100%; height: 26px; padding: 0 4px; border-radius: var(--r-ctl);
  border: none; background: none; color: var(--text-2); font-size: calc(12px * var(--fs-scale)); cursor: pointer; text-align: left;
}
.act-head:hover { color: var(--text); }
.a-ico { font-size: calc(12px * var(--fs-scale)); color: var(--text-3); flex: none; }
.act.is-live .a-ico { color: var(--accent); }
.act.is-ok .a-ico { color: var(--success); }
.act.is-think .a-ico { color: var(--think); }
.act.is-ask .a-ico { color: var(--warning); }
.act.is-deny .a-ico { color: var(--danger); }
.a-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.a-title.mono { font-size: calc(11px * var(--fs-scale)); }
.a-title .a-obj { font-size: calc(11px * var(--fs-scale)); margin-left: 8px; }
.a-stat { margin-left: auto; font-size: calc(11px * var(--fs-scale)); color: var(--text-3); white-space: nowrap; flex: none; }
.a-caret { font-size: calc(11px * var(--fs-scale)); color: var(--text-3); flex: none; }
.act-detail { margin: 2px 0 4px 18px; font-size: calc(12px * var(--fs-scale)); line-height: 1.7; color: var(--text-2); }
.think-text {
  white-space: pre-wrap; word-break: break-word;
  border-left: 2px solid var(--think); background: var(--think-soft);
  border-radius: 0 var(--r-ctl) var(--r-ctl) 0; padding: 6px 9px; overflow-y: auto;
}
.cmd-line {
  padding: 5px 9px; margin-bottom: 5px; background: var(--bg-elevated);
  border: none; border-radius: 5px;
  font-family: var(--font-mono);
  font-size: calc(12px * var(--fs-scale)); color: var(--text); white-space: pre-wrap; word-break: break-all;
}
/* 正在执行的那条命令：高光扫过它的标题，扫读时先被眼睛抓住。
   标题用 background-clip:text 上色，渐变两端与基色同色且必须平铺——一旦背景滚出盒子，
   就没有像素可裁，color:transparent 会让那段标题直接消失（no-repeat + 位移过大时会踩到）。
   色标只用主题变量：Electron 的 Chromium 108 不支持 color-mix()，整条 background-image
   会判为无效，标题随之在执行期间整段消失。 */
.act.is-live .a-title.mono,
.act.is-live .a-obj {
  background-image: linear-gradient(100deg,
    var(--text) 40%,
    var(--accent) 50%,
    var(--text) 60%);
  background-repeat: repeat;
  background-size: 240% 100%;
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
  animation: ai-title-sheen 2s linear infinite;
}
@keyframes ai-title-sheen {
  from { background-position: 100% 0; }
  to { background-position: 0% 0; }
}
@media (prefers-reduced-motion: reduce) {
  .fold,
  .fold.is-open { transition: none; }
  .act { animation: none; }
  /* 动画一停 background-position 会钉在某一处，标题就一段蓝一段白，这里退回纯色 */
  .act.is-live .a-title.mono,
  .act.is-live .a-obj { background: none; color: var(--text); animation: none; }
}
.cmd-out {
  padding: 6px 9px; background: var(--bg-panel);
  border: none; border-radius: 5px;
  font-family: var(--font-mono);
  font-size: calc(11px * var(--fs-scale)); color: var(--text-2); white-space: pre-wrap; overflow-y: auto;
}
.typing::after {
  content: ''; display: inline-block; width: 5px; height: 11px; margin-left: 2px;
  background: var(--think); vertical-align: -1px; animation: ai-blink 1s steps(1) infinite;
}
.zip-line {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 3px 0;
  font-size: calc(11px * var(--fs-scale));
  color: var(--text-3);
}
.zip-line .el-icon { font-size: calc(12px * var(--fs-scale)); color: var(--accent); }
/* 计划卡：标题 + 进度条 + 状态行；进行中的一步带流光，让「它正在做」看得见 */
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
@keyframes todo-shine {
  0% { background-position: 120% 0; }
  100% { background-position: -60% 0; }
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
.step-note.is-center { text-align: center; }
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
.turn-truncated {
  display: flex; align-items: flex-start; gap: 5px; padding: 2px 4px;
  font-size: calc(11px * var(--fs-scale)); line-height: 1.6; color: var(--warning);
}
.turn-truncated .el-icon { font-size: calc(12px * var(--fs-scale)); margin-top: 2.5px; }
/* 右侧会话进度条：一条提问一个刻度，常显细短线；悬停/激活时拉长变深，点击平滑跳到那一轮 */
.ai-rail {
  position: absolute;
  right: 9px;
  top: 50%;
  transform: translateY(-50%);
  max-height: calc(100% - 48px);
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  z-index: 3;
}
.rail-dot {
  flex: 1 1 0;
  min-height: 2px;
  width: 32px;
  padding: 0 4px 0 0;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  border: none;
  background: none;
  cursor: pointer;
}
.rail-dot:focus { outline: none; }
.rail-bar {
  display: block;
  width: 8px;
  height: 2px;
  border-radius: 2px;
  background: var(--border-strong);
  transition: width 0.18s cubic-bezier(0.22, 0.61, 0.36, 1), height 0.18s ease, background-color 0.18s ease;
}
.rail-dot:hover .rail-bar,
.rail-dot.is-hot .rail-bar { width: 24px; height: 3px; background: var(--text-2); }
.rail-dot.is-active .rail-bar { width: 15px; background: var(--text-2); }
.rail-dot.is-active:hover .rail-bar,
.rail-dot.is-active.is-hot .rail-bar { width: 26px; background: var(--text); }
.rail-dot:focus-visible .rail-bar { width: 24px; background: var(--accent); }
.rail-tip {
  position: absolute;
  right: 46px;
  z-index: 4;
  width: min(300px, 46%);
  max-width: 320px;
  transform: translateY(-50%);
  padding: 12px 14px;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  border-radius: var(--r-panel);
  box-shadow: var(--shadow-2);
  pointer-events: none;
  animation: rail-tip-in 0.16s ease both;
}
.rail-tip-q {
  font-size: calc(13px * var(--fs-scale));
  font-weight: 600;
  color: var(--text);
  line-height: 1.5;
  margin-bottom: 6px;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}
.rail-tip-a {
  font-size: calc(12px * var(--fs-scale));
  color: var(--text-2);
  line-height: 1.65;
  display: -webkit-box;
  -webkit-line-clamp: 6;
  -webkit-box-orient: vertical;
  overflow: hidden;
  white-space: pre-wrap;
  word-break: break-word;
}
@keyframes rail-tip-in {
  from { opacity: 0; margin-right: -4px; }
  to { opacity: 1; margin-right: 0; }
}
/* 回到最新：一颗中性的小胶囊，只在离底较远时出现，不用主色喊人 */
.back-tail {
  position: absolute; left: 50%; bottom: 10px; transform: translateX(-50%); z-index: 2;
  height: 26px; padding: 0 11px; display: flex; align-items: center; border-radius: var(--r-pill);
  cursor: pointer; font-size: calc(11.5px * var(--fs-scale));
  background: var(--bg-panel); border: 1px solid var(--border-strong); color: var(--text-2);
  box-shadow: var(--shadow-1);
}
.back-tail:hover { color: var(--text); }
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

/* 资产范围条：chips 最多两行，超出折叠成 +N */
.ai-targets { flex: 0 0 auto; padding: 7px 9px 8px; background: var(--bg-panel); border-top: 1px solid var(--border); }
.tg-row { display: flex; align-items: center; gap: 8px; min-width: 0; }
.tg-chips { flex: 1; min-width: 0; display: flex; flex-wrap: wrap; gap: 6px; overflow: hidden; }
/* 工作台：范围条属于输入区，去掉底框、与输入卡同宽；chips 只占一行，不出现滚动条。
   上下各留 12px：上方那 12px 是刻意的缓冲——对话滚到一半时内容会被日志区裁掉，
   直接贴着 chips 会显得被切断 */
.is-workspace .ai-targets { padding: 12px 28px 6px; background: transparent; border-top: none; }
.is-workspace .ai-targets > .tg-row { max-width: 812px; margin: 0 auto; }
.t-chip {
  display: inline-flex; align-items: center; gap: 6px; height: 24px; padding: 0 9px;
  border-radius: var(--r-pill); background: var(--bg-panel); border: 1px solid var(--border);
  font-size: calc(11.5px * var(--fs-scale)); white-space: nowrap;
}
.t-chip.is-cur { border-color: color-mix(in srgb, var(--accent) 55%, var(--border)); }
.t-chip.is-more { border-style: dashed; color: var(--accent); cursor: default; }
.tg-dot { width: 5px; height: 5px; border-radius: 50%; flex: none; }
.tg-dot.ready { background: var(--success); }
.tg-dot.connecting { background: var(--warning); }
.tg-dot.error { background: var(--danger); }
.tg-name { color: var(--text); overflow: hidden; text-overflow: ellipsis; max-width: 140px; }
.tg-cur { font-size: calc(11px * var(--fs-scale)); color: var(--accent); }
.tg-x { display: inline-flex; align-items: center; color: var(--text-3); cursor: pointer; }
.tg-x:hover { color: var(--danger); }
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
.ai-input { flex: 0 0 auto; border-top: 1px solid var(--border); background: var(--bg-panel); padding: 7px 9px 9px; }
/* 工作台：输入区不再是一整条带底色的底栏，而是内容面上一张浮起的卡；
   上方只留 6px，和范围条的 6px 底部内边距合成 12px，不再拉开一大截空白 */
.is-workspace .ai-input { padding: 6px 28px 16px; border-top: none; background: transparent; }
/* 排队最多占输入区上方一小截，多条时内部滚动，不能把日志区挤没 */
.ai-queue { display: flex; flex-direction: column; gap: 3px; margin-bottom: 5px; max-height: 116px; overflow-y: auto; }
.is-workspace .ai-queue { max-width: 812px; margin: 0 auto 8px; width: 100%; }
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
.ai-bar { display: flex; align-items: center; gap: 2px; padding: 6px 8px 8px; }
.ai-bar-space { flex: 1; min-width: 0; }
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
  flex: 0 0 auto;
  max-width: min(260px, 55%);
  margin-right: 0;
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

<style>
/* 下拉菜单挂在 body 上，scoped 样式够不到，单独收在面板命名空间里 */
.ai-drop .drop-item { display: flex; align-items: center; gap: 7px; font-size: calc(13px * var(--fs-scale)); color: var(--text); }
.ai-drop .drop-item.on { color: var(--accent); }
.ai-drop .drop-info { font-size: calc(12px * var(--fs-scale)); color: var(--text-3); cursor: help; }
.ai-drop .drop-info:hover { color: var(--accent); }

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
