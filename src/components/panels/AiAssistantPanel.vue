<template>
  <div class="ai-panel">
    <div class="panel-head">
      <svg-icon name="ai" :size="14" class="head-logo" />
      <span class="panel-title">{{ $t('ai.title') }}</span>
      <span class="panel-host mono" :title="hostText">{{ hostText }}</span>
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

    <div v-if="available" class="ai-main">
      <div ref="logEl" class="ai-log" @scroll.passive="onLogScroll">
        <div v-if="!items.length" class="ai-empty">
          <p>{{ $t('ai.empty') }}</p>
          <p v-if="!hasService" class="ai-empty-warn">
            {{ $t('ai.noService') }}
            <a class="ai-error-link" @click="openSettings">{{ $t('ai.openSettings') }}</a>
          </p>
        </div>
        <div v-for="row in items" :key="row.key" class="ai-item">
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
              <div v-if="seg.t === 'say'" class="answer">
                <ai-markdown :text="seg.node.text" /><span v-if="seg.node.typing" class="msg-ai-cursor"></span>
              </div>
              <div v-else-if="seg.t === 'zip'" class="zip-line mono">
                <el-icon><Scissor /></el-icon>{{ $t('ai.zipLine', { moved: seg.node.moved, from: fmtTok(seg.node.from), to: fmtTok(seg.node.to) }) }}
              </div>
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
                        <button type="button" class="act-head" @click="toggleNode(n)">
                          <svg-icon v-if="!isElementIcon(nodeIcon(n))" class="a-ico" :name="nodeIcon(n)" :size="12" />
                          <el-icon v-else class="a-ico"><component :is="nodeIcon(n)" /></el-icon>
                          <span class="a-title" :class="{ mono: n.nk === 'ask' }">{{ nodeTitle(n) }}<span v-if="n.nk === 'cmd' && n.command" class="a-obj mono">{{ n.command }}</span></span>
                          <span class="a-stat mono">{{ nodeStat(n) }}</span>
                          <el-icon class="a-caret"><ArrowDown v-if="n.open" /><ArrowRight v-else /></el-icon>
                        </button>
                        <div class="fold" :class="{ 'is-open': n.open }">
                          <div class="fold-inner">
                            <div class="act-detail">
                              <div v-if="n.nk === 'think'" class="think-text mono" :class="{ typing: n.running }" :data-think-key="n.key" :style="capStyle">{{ n.text }}</div>
                              <template v-else>
                                <div v-if="n.nk !== 'choice'" class="cmd-line mono">{{ n.nk === 'ask' ? n.command : n.command || toolName(n.name) }}</div>
                                <div v-if="n.nk === 'cmd' && n.auto" class="step-note">{{ $t('ai.autoRanNote') }}</div>
                                <div v-if="n.reason" class="step-note">{{ n.reason }}</div>
                                <div v-if="n.nk === 'cmd' && n.output" class="cmd-out mono" :data-out-key="n.key" :style="capStyle">{{ n.output }}</div>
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
            <div v-if="row.live" class="turn-live">
              <span class="dots"><b></b><b></b><b></b></span>
              <span class="txt">{{ row.live }}</span>
              <span class="lbl mono">{{ elapsed(row.liveStart) }}</span>
            </div>
            <div v-if="row.truncated" class="turn-truncated">
              <el-icon><WarningFilled /></el-icon>{{ $t(row.clipped ? 'ai.clippedTip' : 'ai.truncatedTip') }}
            </div>
            <div v-if="turnFoot(row)" class="turn-usage mono">{{ turnFoot(row) }}</div>
          </div>
        </div>
      </div>
      <button v-show="!follow" type="button" class="back-tail" @click="goBottom">{{ $t('ai.backBottom') }}</button>
    </div>

    <el-dialog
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
        <div v-if="!historyGroups.length && !historyLoading" class="hist-empty">
          {{ $t(historyRows.length ? 'ai.histNoMatch' : 'ai.histEmpty') }}
        </div>
        <template v-for="group in historyGroups" :key="group.key">
          <div class="hist-group">{{ group.label }}</div>
          <div
            v-for="s in group.items"
            :key="s.id"
            class="hist-row"
            :class="{ 'is-cur': s.id === recordId || s.isLive, 'is-edit': s.id === editingId }"
          >
            <el-icon class="hist-ico"><Edit v-if="s.isLive" /><ChatLineRound v-else /></el-icon>
            <div class="hist-main">
              <div class="hist-line">
                <span v-if="s.id !== editingId" class="hist-name">{{ s.title || $t('ai.untitled') }}</span>
                <template v-if="s.id === recordId">
                  <span class="hist-chip is-cur">{{ $t('ai.histCurrent') }}</span>
                </template>
                <template v-if="s.isLive">
                  <span class="hist-chip is-open">{{ $t('ai.histUnarchived') }}</span>
                </template>
                <span v-if="s.id === editingId" class="hist-edit">
                  <el-input
                    ref="renameEl"
                    v-model="editingTitle"
                    @keyup.enter="saveRename(s)"
                    @keyup.esc="editingId = ''"
                  />
                  <button type="button" class="hist-yes" :title="$t('ai.histRename')" @click="saveRename(s)">
                    <el-icon><Check /></el-icon>
                  </button>
                  <button type="button" class="hist-no" :title="$t('msg.cancel')" @click="editingId = ''">
                    <el-icon><Close /></el-icon>
                  </button>
                </span>
              </div>
              <div class="hist-meta mono">
                <span>{{ fmtTime(s.updatedAt) }}</span>
                <span>{{ $t('ai.histMsgs', { n: s.messages }) }}</span>
                <span v-if="s.steps">{{ $t('ai.histSteps', { n: s.steps }) }}</span>
                <span class="hist-preview">{{ s.preview }}</span>
              </div>
            </div>
            <div class="hist-acts">
              <el-button type="primary" plain @click="loadSession(s)">
                {{ s.isLive || s.id === recordId ? $t('ai.histBack') : $t('ai.histLoad') }}
              </el-button>
              <el-button icon="EditPen" :title="$t('ai.histRename')" @click="startRename(s)" />
              <el-popconfirm
                v-if="!s.isLive"
                placement="top-end"
                :title="$t('ai.histDeleteWarn', { name: s.title || $t('ai.untitled') })"
                :confirm-button-text="$t('ai.histDelete')"
                :cancel-button-text="$t('msg.cancel')"
                @confirm="deleteSession(s)"
              >
                <template #reference>
                  <el-button icon="Delete" class="hist-del" :title="$t('ai.histDelete')" />
                </template>
              </el-popconfirm>
            </div>
          </div>
        </template>
      </div>
      <template #footer>
        <div class="hist-foot">
          <el-button @click="historyOpen = false">{{ $t('ai.histClose') }}</el-button>
        </div>
      </template>
    </el-dialog>

    <!-- 等审批/等选择是「必须看见」的：置顶在输入框上方，不埋在折叠的过程段里 -->
    <div v-if="pending" class="ai-pin">
      <div class="pin-head">
        <el-icon><Warning v-if="pending.nk === 'ask'" /><QuestionFilled v-else /></el-icon>
        <span class="pin-title">{{ pinTitle(pending) }}</span>
        <span class="pin-wait mono">{{ elapsed(pending.askedAt) }}</span>
      </div>
      <div v-if="pending.nk === 'ask' && pending.command" class="cmd-line mono">{{ pending.command }}</div>
      <div v-if="pending.reason" class="step-note">{{ pending.reason }}</div>
      <div v-if="pending.nk === 'ask'" class="ask-btns">
        <el-button type="primary" @click="decide(pending, 'allow')">
          {{ $t('ai.approveAllow') }}
        </el-button>
        <el-button @click="decide(pending, 'deny')">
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
          class="ai-box-input"
          rows="4"
          :style="boxInputStyle"
          :placeholder="$t(running ? 'ai.placeholderBusy' : 'ai.placeholder')"
          @focus="boxFocused = true"
          @blur="boxFocused = false"
          @keydown="onKeydown"
          @paste="onPaste"
        ></textarea>
        <div class="ai-bar">
          <el-tooltip :content="supportsImages ? $t('ai.attPickTip') : $t('ai.attDisabledTip')" placement="top">
            <button
              type="button"
              class="bar-btn bar-icon"
              :disabled="picking || attachments.length >= 6"
              @click="pickFiles"
            >
              <el-icon :class="{ 'is-loading': picking }"><Loading v-if="picking" /><Paperclip v-else /></el-icon>
            </button>
          </el-tooltip>
          <el-dropdown trigger="click" placement="top-start" @command="setPermission">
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
            class="model-select"
            :placeholder="$t('ai.model')"
            placement="top"
            @change="setModel"
          >
            <el-option-group v-for="g in modelGroups" :key="g.label" :label="g.label">
              <el-option v-for="m in g.options" :key="m.key" :label="m.label" :value="m.key" />
            </el-option-group>
          </el-select>
          <el-tooltip v-if="ctx.window" placement="top">
            <template #content>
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
            </div>
            </template>
            <el-progress
              class="ctx-ring"
              type="circle"
              :width="24"
              :stroke-width="4"
              :percentage="ctx.pct"
              :color="ctxColor"
              :show-text="false"
            />
          </el-tooltip>
          <button
            v-if="running"
            type="button"
            class="stop-btn"
            :title="$t('ai.stopTip')"
            @click="cancel()"
          >
            <el-icon><VideoPause /></el-icon>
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
  </div>
  <el-image-viewer v-if="viewerOpen" :url-list="viewerList" @close="viewerOpen = false" />
</template>

<script>
import { reactive } from 'vue';
import { ElImageViewer } from 'element-plus';
import { api, unwrap, store } from '../../store';
import { t } from '../../i18n';
import { AI_PERMISSIONS } from '../../constants';
import AiMarkdown from '../common/AiMarkdown.vue';
import { isElementIcon } from '../../lib/icons';

let seq = 0;
const nextKey = () => 'i' + (seq += 1);
const nextUserId = () => 'u' + Date.now().toString(36) + '-' + (seq += 1);
const LINE_LIMIT = 120;
const BOX_MIN_H = 88;
const DAY_MS = 86400000;
const CAP_RATIO = 0.42;
const CAP_MIN = 140;
const TICK_MS = 200;
/** 打字机节拍：流式分片整块追加会一顿一顿，这里把积压按拍匀速放出。 */
const TYPE_TICK_MS = 22;
const ATT_LIMIT = 6;
const ATT_ERROR_KEYS = {
  AI_ATTACH_TOO_LARGE: 'ai.attTooLarge',
  AI_ATTACH_BINARY: 'ai.attBinary',
  AI_ATTACH_LIMIT: 'ai.attLimit',
};
/** 没有命令行可显示的工具，过程行头部用本地化工具名。 */
const TOOL_LABELS = {
  run_command: 'ai.toolRunCmd',
  read_terminal_screen: 'ai.toolReadScreen',
  read_file: 'ai.toolReadFile',
  write_file: 'ai.toolWriteFile',
  edit_file: 'ai.toolEditFile',
  web_search: 'ai.toolWebSearch',
};
/** 过程行每个工具的图标：Element Plus 组件名（main.js 已全量注册）或 public/icons 里的自有 SVG 名；
 * 新工具与 TOOL_LABELS 各加一条。选型注意：Cpu/Monitor 这类底部带引脚/底座的字形视觉重心偏上，与文字对不齐。 */
const TOOL_ICONS = {
  run_command: 'terminal',
  read_terminal_screen: 'View',
  read_file: 'Document',
  write_file: 'DocumentAdd',
  edit_file: 'EditPen',
  web_search: 'Search',
};

const pad2 = (n) => (n < 10 ? '0' + n : String(n));
const clip = (text, n) => (text.length > n ? text.slice(0, n) + '…' : text);
const fmtS = (ms) => (Math.max(0, ms) / 1000).toFixed(1) + 's';
const fmtK = (n) => (n >= 1000 ? Math.round(n / 100) / 10 + 'k' : String(n || 0));
/** 回退事件按 id 找目标行：插话也是用户消息，和普通提问一起参与匹配。 */
const isUserRow = (row) => row.kind === 'user' || row.kind === 'steer';
/** 圆环水位的空值：形状与主进程 context 事件一致，五处清零共用一份，避免漏掉某个字段。 */
const EMPTY_CTX = Object.freeze({ window: 0, used: 0, pct: 0, parts: null, reserve: 0 });

/** startTurn 会把回合返回给调用方继续写字段，必须是响应式代理，否则异步写入不触发重渲染。 */
function newTurn(turnId) {
  return reactive({
    key: nextKey(), kind: 'turn', turnId, nodes: [], blk: {},
    running: true, ms: null, usage: null, label: '', live: '', liveStart: 0, truncated: false, clipped: false,
  });
}

/**
 * 按时间顺序把节点切成过程段：连续的思考/命令/审批聚成一段可折叠块，正文与压缩提示把它打断。
 * 分段只是视图派生，节点始终留在 turn.nodes 里按原序排列，落盘格式不受影响。
 */
function splitSegments(turn) {
  const segs = [];
  for (const n of turn.nodes) {
    // 压缩提示与正文一样是「用户要直接看到」的信息，不收进折叠块
    if (n.nk === 'zip') { segs.push({ k: n.key, t: 'zip', node: n }); continue; }
    if (n.nk === 'say') {
      if (!n.typing && !String(n.text || '').trim()) continue;
      segs.push({ k: n.key, t: 'say', node: n });
      continue;
    }
    const last = segs[segs.length - 1];
    if (last && last.t === 'steps') last.nodes.push(n);
    else segs.push({ k: n.key, t: 'steps', nodes: [n] });
  }
  for (const s of segs) s.tail = false;
  if (segs.length) segs[segs.length - 1].tail = true;
  return segs;
}

/** 命令失败/非零退出/被拒、用户点了拒绝，才算这一段的失败；整轮被停止不算失败。 */
const isBadStep = (n) => (n.nk === 'cmd' && (n.state === 'denied' || n.state === 'failed'
  || (n.exitCode != null && n.exitCode !== 0)))
  || (n.nk === 'ask' && n.decided === 'deny');

/** 回合收尾：正文已经留在时间线上，只需收掉进行中的状态；整轮没有任何可见内容就删掉这一行。 */
function closeTurn(turn) {
  turn.running = false;
  turn.live = '';
  // 判空看分段而不是节点数：取消得早会留下只有空白的 say，那种回合照样不该留在面板上
  return !splitSegments(turn).length;
}

/** 落盘记录 → 面板行：与实时事件走同一套节点序列，回放出的分段和实时排版一致。 */
function rowsFromRecord(record) {
  const rows = [];
  let turn = null;
  const useTurn = () => {
    if (!turn) {
      turn = { ...newTurn(''), running: false };
      rows.push(turn);
    }
    return turn;
  };
  for (const e of record || []) {
    if (e.role === 'user') {
      turn = null;
      rows.push(e.steer
        ? { key: nextKey(), kind: 'steer', id: e.id || '', text: e.text, state: 'injected', attachments: e.attachments || [] }
        : {
          key: nextKey(), kind: 'user', text: e.text, attachments: e.attachments || [],
          id: e.id || '', at: Number(e.at) || 0,
        });
    } else if (e.role === 'turn') {
      if (turn) {
        turn.ms = e.ms;
        turn.truncated = !!e.truncated;
        turn.clipped = !!e.clipped;
        turn.usage = e.promptTokens || e.completionTokens
          ? { promptTokens: e.promptTokens || 0, completionTokens: e.completionTokens || 0 }
          : null;
      }
    } else if (e.role === 'think') {
      useTurn().nodes.push({ key: nextKey(), nk: 'think', text: e.text, ms: e.ms, running: false, startedAt: 0, open: false });
    } else if (e.role === 'ai') {
      useTurn().nodes.push({ key: nextKey(), nk: 'say', text: e.text, typing: false });
    } else if (e.role === 'step') {
      useTurn().nodes.push({
        key: nextKey(), nk: 'cmd', callId: '', name: e.name, command: e.command || '', channel: e.channel || 'exec',
        state: e.state || 'done', auto: !!e.auto, output: e.output || '',
        exitCode: e.exitCode == null ? null : e.exitCode, ms: e.ms, open: false,
      });
    } else if (e.role === 'approval') {
      useTurn().nodes.push({
        key: nextKey(), nk: 'ask', requestId: '', name: e.name, command: e.command || '', reason: e.reason || '',
        readOnly: !!e.readOnly, decided: e.decision || 'deny', askedAt: 0, open: false,
      });
    } else if (e.role === 'choice') {
      useTurn().nodes.push({
        key: nextKey(), nk: 'choice', requestId: '', question: e.question, options: e.options || [],
        picked: e.choice || '', state: e.state === 'skipped' ? 'skipped' : 'picked', askedAt: 0, open: false,
      });
    } else if (e.role === 'compress') {
      useTurn().nodes.push({ key: nextKey(), nk: 'zip', moved: e.moved, from: e.from, to: e.to });
    }
  }
  return rows;
}

export default {
  name: 'AiAssistantPanel',
  emits: ['close', 'running-change', 'need-input'],
  components: { AiMarkdown, ElImageViewer },
  props: {
    /** 当前存活的 SSH 会话 ID；重连后会变，届时重新拉历史。 */
    sessionId: { type: String, default: '' },
    /** 只有握手完成（status==='ready'）才允许提问，connecting 时 exec 通道还不存在。 */
    connected: { type: Boolean, default: false },
    hostText: { type: String, default: '' },
    cwd: { type: String, default: '' },
    /** 终端屏幕文本由宿主组件提供——xterm 实例的所有权在 TerminalView。 */
    readScreen: { type: Function, required: true },
    /** 面板此刻是否可见：审批/反问到达时据此决定要不要留一行「面板已自动展开」。 */
    open: { type: Boolean, default: true },
  },
  data() {
    return {
      /** 渲染行：提问气泡、逻辑回合、答复气泡、提示行。 */
      items: [],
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
      error: null,
      /** 自动跟随底部；用户往上翻阅时暂停，出现「回到底部」胶囊。 */
      follow: true,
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
      /** 圆环水位：窗口跟着本会话当前模型，用量是主进程真正要发给模型的那份估算。 */
      ctx: { ...EMPTY_CTX },
      permissions: AI_PERMISSIONS,
      /** 历史会话弹框：列表来自磁盘上的会话记录，当前会话未归档时以「live」虚拟行插在最前。 */
      historyOpen: false,
      historyLoading: false,
      historyRows: [],
      historyAsset: null,
      historyKeyword: '',
      historySort: 'time',
      editingId: '',
      editingTitle: '',
      archiveBusy: false,
      /** 这条对话对应的记录文件；空表示还没归档过。 */
      recordId: '',
      sessionTitle: '',
    };
  },
  computed: {
    available() {
      return !!(this.connected && this.sessionId);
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
      if (!this.items.length) return t('ai.sessionNew');
      if (this.sessionTitle) return this.sessionTitle;
      const first = this.items.find((i) => i.kind === 'user');
      const text = first ? (first.text || (first.attachments || []).map((a) => a.name).join(' ')) : '';
      return text ? clip(String(text).replace(/\s+/g, ' ').trim(), 40) : t('ai.untitled');
    },
    historyAssetText() {
      const a = this.historyAsset;
      if (!a) return this.hostText;
      return [a.assetName || a.host, a.host + ':' + a.port, String(a.protocol).toUpperCase()].filter(Boolean).join(' · ');
    },
    /** 归档过的记录加上未归档的当前对话，过滤与排序都在这里收敛，模板只管分组渲染。 */
    historyRowsView() {
      const live = this.liveRow();
      const rows = (live ? [live] : []).concat(this.historyRows);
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
      const order = ['Today', 'Yesterday', 'Earlier'];
      const buckets = new Map();
      for (const s of this.historyRowsView) {
        const key = this.dayKey(s.updatedAt);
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
      return ['AI_NO_SERVICE', 'AI_NO_MODEL', 'AI_NO_KEY', 'AI_AUTH', 'AI_URL', 'AI_VISION'].includes(this.error && this.error.code);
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
  },
  created() {
    this._offEvent = null;
    this._lastSent = null;
    this._queueSeq = 0;
    this._disposed = false;
    this._boxMove = null;
    this._boxUp = null;
    this._tick = null;
    this._ro = null;
    this._thinkPending = false;
    this._bodyPending = false;
    this._typeBufs = new Map();
    this._typeTimer = null;
    this.subscribe();
    this.clearConversation();
  },
  mounted() {
    this.scrollToEnd();
    this.observeLog();
  },
  beforeUnmount() {
    this._disposed = true;
    this.clearAttachments();
    this.setTicker(false);
    this.stopTypewriter();
    if (this._ro) {
      this._ro.disconnect();
      this._ro = null;
    }
    if (this._boxUp) this._boxUp();
    if (this._offEvent) {
      this._offEvent();
      this._offEvent = null;
    }
  },
  methods: {
    /** 模板里要判别图标走 el-icon 还是 svg-icon，模块导入不会暴露给模板，必须挂到 methods */
    isElementIcon,
    subscribe() {
      if (this._offEvent || !api.onAiEvent) return;
      this._offEvent = api.onAiEvent((ev) => {
        if (this._disposed || !ev || ev.sessionId !== this.sessionId) return;
        this.onEvent(ev);
      });
    },

    pickDefaultModel() {
      const groups = this.modelGroups;
      if (!groups.length) { this.modelKey = ''; return; }
      const key = (ref) => (ref && ref.serviceId ? ref.serviceId + '::' + ref.modelId : '');
      const flat = groups.reduce((all, g) => all.concat(g.options), []);
      const wanted = key(this.sessionModel) || key(this.ai.defaultRef);
      // 会话选过的模型可能已在设置里被删掉，这时回落到默认模型而不是清单第一项
      const hit = flat.find((o) => o.key === wanted) || flat.find((o) => o.key === key(this.ai.defaultRef)) || flat[0];
      this.modelKey = hit.key;
    },

    /** 会话断开或换成另一条会话：旧对话不属于当前主机，直接清空，连上后再拉历史。 */
    clearConversation() {
      this.items = [];
      this.queued = [];
      this.clearAttachments();
      this.stopTypewriter();
      this.error = null;
      this.follow = true;
      this.ctx = { ...EMPTY_CTX };
      this.sessionPermission = '';
      this.sessionModel = null;
      this.sessionTitle = '';
      this.recordId = '';
      this.editingId = '';
      this.pickDefaultModel();
      if (!this.available) {
        this.running = false;
        return;
      }
      this.loadHistory();
    },

    async loadHistory() {
      if (!this.available || !api.aiHistory) return;
      try {
        // 这里不传 modelRef：下拉此时还停在设置默认模型上，主进程按会话覆盖值回退才是这条会话真正的窗口
        const r = unwrap(await api.aiHistory({ sessionId: this.sessionId }));
        if (this._disposed || !r) return;
        this.sessionPermission = r.permissionOverride || '';
        if (r.modelOverride) {
          this.sessionModel = r.modelOverride;
          this.pickDefaultModel();
        }
        this.sessionTitle = r.title || '';
        this.recordId = r.recordId || '';
        this.items = rowsFromRecord(r.record);
        for (const s of r.steering || []) this.putSteerBubble(s, 'queued');
        this.ctx = r.context || { ...EMPTY_CTX };
        // 上一轮还在跑（例如会话换了宿主）：记录里那条是已归档的片段，新事件另起一个进行中的回合
        this.running = !!r.running;
        if (this.running) this.hydratePending(this.startTurn(''), r.pending);
        this.follow = true;
        this.scrollToEnd();
      } catch (_) { /* 面板早于会话创建时拿不到历史，属正常 */ }
    },

    /**
     * 待审批/待选择随历史一起交回：结论要到用户点完才落进 record，
     * 所以面板重建（拆窗、重连、重开面板）后必须按主进程还在等的登记把卡片补回来，
     * 否则输入框被 running 锁死，用户只能点停止。
     */
    hydratePending(turn, list) {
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
            reason: p.reason || '', readOnly: !!p.readOnly, decided: '', askedAt, open: false,
          });
        }
        turn.live = '';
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

    /** 打字机平滑层：流式分片先进积压，按拍匀速放出——积压越多吐得越快，尾段保持逐字节奏。 */
    type(node, text) {
      if (!text) return;
      this._typeBufs.set(node, (this._typeBufs.get(node) || '') + text);
      if (!this._typeTimer) this._typeTimer = setInterval(() => this.typeTick(), TYPE_TICK_MS);
    },
    typeTick() {
      for (const [node, pending] of this._typeBufs) {
        if (!pending) { this._typeBufs.delete(node); continue; }
        // 积压越大步长越大（约 0.6s 追平当前积压），低于 15 字时退回逐字
        const step = pending.length > 15 ? Math.max(2, Math.ceil(pending.length / 28)) : 1;
        node.text += pending.slice(0, step);
        this._typeBufs.set(node, pending.slice(step));
        if (node.nk === 'think' && node.running) this.scrollThink();
      }
      this.stick();
      if (![...this._typeBufs.values()].some(Boolean)) this.stopTypewriter();
    },
    stopTypewriter() {
      if (this._typeTimer) {
        clearInterval(this._typeTimer);
        this._typeTimer = null;
      }
      this._typeBufs.clear();
    },

    endThink(turn) {
      for (const n of turn.nodes) {
        if (n.nk === 'think' && n.running) {
          n.running = false;
          n.ms = Date.now() - n.startedAt;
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
        // done 事件会先把 running 置 false，这里不能比对新旧值；插话接续新一轮时 state 保持 true，不会误发
        if (!this.running) this.flushQueue();
        return;
      }
      if (ev.type === 'steer') {
        this.putSteerBubble(ev, ev.state);
        // 引导被采纳后主进程会换 turnId：先收掉旧的处理块，后续事件自会新建一块，
        // 这样引导气泡位于两块之间，而不是孤零零浮在整段对话最底下。
        if (ev.state === 'injected') this.closeRunningTurn();
        this.stick();
        return;
      }
      if (ev.type === 'context') {
        this.ctx = { window: ev.window, used: ev.used, pct: ev.pct, parts: ev.parts || null, reserve: ev.reserve || 0 };
        return;
      }
      if (ev.type === 'compress') {
        const turn = this.turnOf(ev);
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
        if (say) this.type(say, ev.text || '');
        else turn.nodes.push({ key: nextKey(), nk: 'say', text: '', typing: true });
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
          node = { key: nextKey(), nk: 'think', text: '', ms: null, running: true, startedAt: Date.now(), open: true };
          turn.nodes.push(node);
        }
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
      if (ev.type === 'tool') {
        const turn = this.turnOf(ev);
        this.endThink(turn);
        this.closeSay(turn);
        let node = turn.nodes.find((n) => n.nk === 'cmd' && n.callId === ev.callId);
        if (!node) {
          node = {
            key: nextKey(), nk: 'cmd', callId: ev.callId, name: ev.name, command: ev.command || '',
            channel: ev.channel || 'exec', state: 'running', auto: !!ev.auto, output: '',
            exitCode: null, ms: null, open: false,
          };
          turn.nodes.push(node);
        }
        node.state = ev.state;
        node.auto = !!ev.auto || node.auto;
        if (ev.state === 'running') {
          this.busy(turn, '');
        } else {
          node.channel = ev.channel || node.channel;
          node.exitCode = ev.exitCode == null ? node.exitCode : ev.exitCode;
          node.ms = ev.ms;
          node.output = ev.output || node.output;
          this.busy(turn, this.$t('ai.liveNext'));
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
          reason: ev.reason || '', readOnly: !!ev.readOnly, decided: '', askedAt: Number(ev.askedAt) || Date.now(), open: false,
        };
        turn.nodes.push(node);
        this.needInput(this.pinTitle(node));
        this.stick();
        return;
      }
      if (ev.type === 'approval-resolved') {
        const node = this.findNode((n) => n.nk === 'ask' && n.requestId === ev.requestId);
        // 能走到这里只有「整轮被停止」或「会话结束」：审批不再有超时，没人点就一直挂着。
        // 用户点过允许/拒绝就不会收到这条广播，所以已定结论不能被覆盖成「未执行」。
        if (node && !node.decided) node.decided = ev.reason === 'canceled' ? 'canceled' : 'ended';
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
        // 用户已经答过就不会有这条广播；晚到的广播不能把「你的选择」擦成「未做选择」
        if (node && node.state === 'waiting') node.state = 'skipped';
        return;
      }
      if (ev.type === 'screen-request') {
        if (api.aiScreenReply) api.aiScreenReply({ sessionId: this.sessionId, requestId: ev.requestId, text: this.screenText() });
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
        const turn = this.turnOf(ev);
        this.endThink(turn);
        this.closeSay(turn);
        turn.ms = ev.ms;
        turn.usage = ev.usage || null;
        turn.truncated = !!ev.truncated;
        turn.clipped = !!ev.clipped;
        turn.label = ev.error ? this.$t(this.turnLabelKey(ev.error.code)) : '';
        if (closeTurn(turn)) this.removeTurn(turn);
        // 第一轮提问起记录就存在，主进程把 id 带回来，面板立刻知道自己是「哪一条历史」
        if (ev.recordId) this.recordId = ev.recordId;
        this.error = ev.error && ev.error.code !== 'AI_CANCELED' ? ev.error : null;
        if (ev.error && ev.error.code === 'AI_VISION' && this._lastSent && this._lastSent.attachments.length) {
          this.attachments = this._lastSent.attachments.slice();
          this._lastSent = null;
        }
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
      return st == null ? this.blkLive(turn, seg) : !!st;
    },
    toggleBlk(turn, seg) {
      turn.blk[seg.k] = !this.blkOpen(turn, seg);
      if (turn.blk[seg.k]) this.stick();
    },
    blkStat(seg) {
      // 段内耗时只累计思考与命令本身，网络等待不计；没有可计的时间就不显示
      let ms = 0;
      for (const n of seg.nodes) {
        if (n.nk === 'think') ms += n.running ? this.tickNow - n.startedAt : n.ms || 0;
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
      try {
        const r = unwrap(await api.aiHistory({ sessionId: this.sessionId, modelRef: this.modelRef }));
        if (!this._disposed && r) this.ctx = r.context || { ...EMPTY_CTX };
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
        if (node.state === 'running') return 'is-live';
        if (node.state === 'stopped') return 'is-ask';
        return node.state === 'denied' || node.state === 'failed' ? 'is-deny' : 'is-ok';
      }
      if (node.nk === 'ask') {
        if (!node.decided) return 'is-ask';
        if (node.decided === 'allow') return 'is-ok';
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
        if (node.decided === 'allow') return 'CircleCheck';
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
      return this.$t('ai.needApproval');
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
        if (node.decided === 'allow' || node.decided === 'deny') return this.$t(node.decided === 'allow' ? 'ai.askAllowed' : 'ai.askDenied', { cmd });
        return this.$t('ai.askTimeout', { cmd });
      }
      // 等待时问题在卡片正文里，标题只标状态，否则长问题会被头部裁成半句话
      if (node.state === 'waiting') return this.$t('ai.choiceAsk');
      return node.picked ? this.$t('ai.choicePicked') : this.$t('ai.choiceSkipped');
    },
    nodeStat(node) {
      if (node.nk === 'think') return node.running ? this.elapsed(node.startedAt) : (node.ms ? this.$t('ai.thinkMs', { ms: fmtS(node.ms) }) : '');
      if (node.nk === 'cmd') {
        if (node.state === 'running') return this.$t('ai.stateRunning');
        if (node.state === 'denied') return this.$t('ai.stateDenied');
        if (node.state === 'stopped') return this.$t('ai.stateStopped');
        const secs = node.ms ? ' · ' + fmtS(node.ms) : '';
        const exit = node.exitCode == null || node.exitCode === 0 ? '' : ' · ' + this.$t('ai.stateExit', { code: node.exitCode });
        if (node.state === 'failed') return this.$t('ai.stateFailed') + exit + secs;
        return this.$t('ai.stateDone') + secs;
      }
      if (node.nk === 'ask') return node.decided ? this.$t('ai.decided.' + node.decided) : this.$t('ai.approveWait') + ' ' + this.elapsed(node.askedAt);
      if (node.state === 'waiting') return this.$t('ai.choiceWait') + ' ' + this.elapsed(node.askedAt);
      return node.picked ? clip(node.picked, 18) : '';
    },

    /** 送进模型的屏幕：只取最近若干行，且尊重设置里的「读取屏幕」开关。 */
    screenText() {
      if (this.ai.readScreen === false) return '';
      const raw = String(this.readScreen() || '');
      return raw.split(/\r?\n/).slice(-LINE_LIMIT).join('\n');
    },

    async pickFiles() {
      if (this.picking || !api.aiPickFiles) return;
      this.picking = true;
      try {
        this.applyAttachments(unwrap(await api.aiPickFiles()));
      } catch (_) {
        this.$message.warning(t('ai.attReadFailed'));
      } finally {
        this.picking = false;
      }
    },

    /** 拖拽/粘贴的 File：有本地路径直接落地，图片读成 data URL，其余按文本读取。 */
    async addFiles(files) {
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
      if (!paths.length && !imageList.length && !textList.length) return;
      try {
        this.applyAttachments(unwrap(await api.aiAddAttachments({ paths, images: imageList, texts: textList })));
      } catch (_) {
        this.$message.warning(t('ai.attReadFailed'));
      }
    },

    applyAttachments(r) {
      let files = (r && r.files) || [];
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
      const room = ATT_LIMIT - this.attachments.length;
      if (files.length > room) this.$message.warning(t('ai.attLimit'));
      this.attachments = this.attachments.concat(files.slice(0, Math.max(0, room)));
      if (failed.length) this.$message.warning(t(ATT_ERROR_KEYS[failed[0].code] || 'ai.attReadFailed'));
    },

    removeAttachment(att) {
      const at = this.attachments.findIndex((a) => a.id === att.id);
      if (at < 0) return;
      this.attachments.splice(at, 1);
      this.dropAttachmentIds([att.id]);
    },

    clearAttachments() {
      const ids = this.attachments.map((a) => a.id);
      this.attachments = [];
      if (ids.length) this.dropAttachmentIds(ids);
    },

    dropAttachmentIds(ids) {
      if (!api.aiRemoveAttachments) return;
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
        this.$message.warning(t(e.code === 'AI_ATTACH_GONE' ? 'err.AI_ATTACH_GONE' : 'ai.attReadFailed'));
      }
    },

    send(mode) {
      const text = this.input.trim();
      const attachments = this.attachments.slice();
      if ((!text && !attachments.length) || !this.available) return;
      // 桥接缺失时先报错并保留输入，不能让用户的文字无声消失
      if (!api.aiSend) { this.error = { code: 'NO_BRIDGE', message: t('msg.needElectron') }; return; }
      this.input = '';
      this.attachments = [];
      const ids = attachments.map((a) => a.id);
      if (this.running) {
        if (mode === 'steer') this.sendSteer(text, ids, attachments);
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
      if (!api.aiSend) { this.error = { code: 'NO_BRIDGE', message: t('msg.needElectron') }; return; }
      this.error = null;
      this._lastSent = { attachments: attachments || [] };
      try {
        unwrap(await api.aiSend({
          sessionId: this.sessionId, text, mode: 'steer', attachmentIds: attachmentIds || [],
        }));
      } catch (e) {
        this.logFail('steer', e, { chars: text.length, attachments: (attachmentIds || []).length });
        this.error = { code: e.code || 'AI_UI', message: e.message };
      }
    },

    flushQueue() {
      if (this.running || !this.queued.length || !this.available) return;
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
      this.queued.splice(at, 1);
      this.input = item.text;
      if (item.attachments && item.attachments.length) this.attachments = item.attachments.slice();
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
        await api.clipboardWriteText(item.text || '');
        this.$message.success(t('ai.editCopied'));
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
      const ordinal = this.items.filter((row, i) => i < at && row.kind === 'user' && row.accepted !== false).length;
      try {
        unwrap(await api.aiRewrite({ sessionId: this.sessionId, id: item.id, ordinal }));
      } catch (e) {
        this.logFail('rewrite', e, { ordinal });
        this.$message.warning(e.code === 'AI_BUSY' ? t('err.AI_BUSY') : (e.message || t('ai.editFailed')));
        return;
      }
      // 回退事件可能先于 invoke 的回包到达，这里只补还没撤掉的部分
      if (at >= 0) {
        this.items.splice(at + 1);
        this.items.splice(at, 1);
      }
      await this.sendText(text, attachmentIds, attachments);
    },

    async sendText(text, attachmentIds, attachments, msgId) {
      if (!api.aiSend) { this.error = { code: 'NO_BRIDGE', message: t('msg.needElectron') }; return; }
      this._lastSent = { attachments: attachments || [] };
      const id = msgId || nextUserId();
      // accepted 标记这条是否真进了主进程记录：失败的消息留在面板上，但不能再参与「第几条提问」计数
      const bubble = {
        key: nextKey(), kind: 'user', text, attachments: attachments || [],
        id, at: Date.now(), accepted: false,
      };
      this.items.push(bubble);
      const turn = this.startTurn('');
      this.error = null;
      this.running = true;
      this.follow = true;
      this.scrollToEnd();
      try {
        unwrap(await api.aiSend({
          sessionId: this.sessionId, text, attachmentIds: attachmentIds || [], id,
          screen: this.screenText(), cwd: this.cwd, modelRef: this.modelRef, title: this.sessionTitle,
        }));
        bubble.accepted = true;
      } catch (e) {
        this.running = false;
        // 主进程在校验阶段就回绝了（未启用、上一条还没结束等），不该留下空回合
        this.removeTurn(turn);
        this.logFail('send', e, { chars: text.length, attachments: (attachmentIds || []).length });
        this.error = { code: e.code || 'AI_UI', message: e.message };
        // done 与下一轮 state 之间有个极短窗口 running 被置回 false，此时发的消息主进程仍在忙；
        // 退回队列，等当前轮结束的 state 事件统一 flush，不能就这么丢了。
        if (e.code === 'AI_BUSY') {
          const at = this.items.indexOf(bubble);
          if (at >= 0) this.items.splice(at, 1);
          this.queued.push({
            id: 'q' + (this._queueSeq += 1), text, attachmentIds: attachmentIds || [], attachments: attachments || [], msgId: id,
          });
        } else {
          // 其余失败把消息留在面板上并标记失败：用户发过的话不能因为一次失败就无声消失
          bubble.failed = true;
        }
        // 其余校验失败主进程不会发 state，队列要在这里接手，否则后续消息永远卡住
        if (e.code !== 'AI_BUSY') this.flushQueue();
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

    async cancel() {
      if (!this.sessionId || !api.aiCancel) return;
      try { await api.aiCancel({ sessionId: this.sessionId }); } catch (_) { /* 主进程会自己收尾 */ }
    },

    /** 回合占用是"停下来再点一次"就能重来的动作冲突，用 toast 说一次，不钉在面板顶部。 */
    reportHistoryActionError(e) {
      if (e && e.code === 'AI_BUSY') {
        this.$message.warning(t('err.AI_BUSY'));
        return;
      }
      this.error = { code: e.code || 'AI_REQUEST', message: e.message };
    },

    /** 新建会话：先让主进程把当前对话写成一条会话记录，再清空面板重新攒。 */
    async newSession() {
      if (this.running || this.archiveBusy) return;
      if (!this.items.length) { this.clearLocal(); return; }
      if (!api.aiArchiveSession) { this.error = { code: 'NO_BRIDGE', message: t('msg.needElectron') }; return; }
      this.archiveBusy = true;
      try {
        const r = unwrap(await api.aiArchiveSession({ sessionId: this.sessionId, title: this.sessionTitle }));
        if (this._disposed) return;
        this.clearLocal();
        if (r && r.archived) this.$message.success(t('ai.archived', { name: r.archived.title || t('ai.untitled') }));
      } catch (e) {
        this.reportHistoryActionError(e);
      } finally {
        this.archiveBusy = false;
      }
    },

    clearLocal() {
      this.items = [];
      this.clearAttachments();
      this.error = null;
      this.follow = true;
      this.sessionTitle = '';
      this.recordId = '';
      this.editingId = '';
      this.ctx = { ...EMPTY_CTX };
      this.refreshContext();
    },

    async openHistory() {
      this.historyOpen = true;
      this.editingId = '';
      await this.refreshHistory();
    },

    async refreshHistory() {
      if (!this.available || !api.aiSessionList) return;
      this.historyLoading = true;
      try {
        const r = unwrap(await api.aiSessionList({ sessionId: this.sessionId }));
        if (this._disposed) return;
        this.historyRows = r.sessions || [];
        this.historyAsset = r.asset || null;
        if (r.current) this.recordId = r.current;
      } catch (e) {
        this.error = { code: e.code || 'AI_REQUEST', message: e.message };
      } finally {
        this.historyLoading = false;
      }
    },

    /** 未归档的当前对话也占一行，否则用户看不到「正在写的这条」在哪。 */
    liveRow() {
      if (!this.items.length || this.recordId) return null;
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
        id: 'live', isLive: true, title: this.sessionTitle, updatedAt: at,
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

    async loadSession(s) {
      if (s.isLive || s.id === this.recordId) { this.historyOpen = false; return; }
      // 当前对话还没落成文件，加载会覆盖面板：先归档，用户不同意就不动
      if (this.items.length && !this.recordId) {
        try {
          await this.$confirm(t('ai.loadConfirm', { name: this.sessionTitleText }), t('ai.loadConfirmTitle'), {
            confirmButtonText: t('ai.loadConfirmOk'),
            cancelButtonText: t('msg.cancel'),
            type: 'warning',
          });
        } catch (_) { return; }
      }
      if (!api.aiSessionOpen) { this.error = { code: 'NO_BRIDGE', message: t('msg.needElectron') }; return; }
      this.historyLoading = true;
      try {
        const r = unwrap(await api.aiSessionOpen({ sessionId: this.sessionId, id: s.id }));
        if (this._disposed) return;
        this.applySession(r.session);
        this.historyOpen = false;
        this.$message.success(t('ai.loaded', { name: r.session.title || t('ai.untitled') }));
      } catch (e) {
        this.reportHistoryActionError(e);
      } finally {
        this.historyLoading = false;
      }
    },

    applySession(rec) {
      this.items = rowsFromRecord(rec.messages);
      this.error = null;
      this.follow = true;
      this.sessionTitle = rec.title || '';
      this.recordId = rec.id;
      this.refreshContext();
      this.scrollToEnd();
    },

    startRename(s) {
      this.editingId = s.id;
      this.editingTitle = s.title || '';
      this.$nextTick(() => {
        const refs = this.$refs.renameEl;
        const el = Array.isArray(refs) ? refs[0] : refs;
        if (el) el.focus();
      });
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
        const r = unwrap(await api.aiSessionRename({ sessionId: this.sessionId, id: s.id, title }));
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
        const r = unwrap(await api.aiSessionDelete({ sessionId: this.sessionId, id: s.id }));
        this.historyRows = this.historyRows.filter((x) => x.id !== s.id);
        if (r && r.cleared) this.clearLocal();
        this.$message.success(t('ai.deleted', { name: s.title || t('ai.untitled') }));
      } catch (e) {
        this.reportHistoryActionError(e);
      }
    },

    async decide(node, decision) {
      node.decided = decision;
      if (!api.aiApprove) return;
      try {
        const r = unwrap(await api.aiApprove({ sessionId: this.sessionId, requestId: node.requestId, decision }));
        // stale 说明主进程早已把这条审批结掉（整轮被停止或会话结束）。把卡片恢复成可点只会永远点不动，
        // 所以按「未执行」收场，命令本身确定没有跑过。
        if (r && r.ok === false) node.decided = 'canceled';
      } catch (e) {
        node.decided = '';
        this.error = { code: e.code || 'AI_REQUEST', message: e.message };
      }
    },

    /** 反问的答复同样走 ai:approve，只是 decision 换成选中的那一项文本；不选就什么都不发。 */
    async pick(node, option, freeform) {
      node.picked = option;
      node.state = 'picked';
      if (!api.aiApprove) return;
      try {
        const r = unwrap(await api.aiApprove({ sessionId: this.sessionId, requestId: node.requestId, choice: option, freeform: !!freeform }));
        if (r && r.ok === false) { node.picked = ''; node.state = 'skipped'; }
      } catch (e) {
        node.picked = '';
        node.state = 'waiting';
        this.error = { code: e.code || 'AI_REQUEST', message: e.message };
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
      if (this.savingPermission || id === this.permission) return;
      if (id === 'full') {
        try {
          await this.$confirm(t('ai.fullWarn'), t('ai.fullTitle'), {
            confirmButtonText: t('ai.fullOk'),
            cancelButtonText: t('msg.cancel'),
            type: 'warning',
          });
        } catch (_) { return; }
      }
      if (!api.aiSetPermission) { this.error = { code: 'NO_BRIDGE', message: t('msg.needElectron') }; return; }
      this.savingPermission = true;
      try {
        unwrap(await api.aiSetPermission({ sessionId: this.sessionId, permission: id }));
        this.sessionPermission = id;
      } catch (e) {
        this.error = { code: e.code || 'AI_REQUEST', message: e.message };
      } finally {
        this.savingPermission = false;
      }
    },

    /** 选模型只改本会话：随每次请求把 modelRef 递给主进程，不写设置的默认模型。 */
    setModel(key) {
      const [serviceId, modelId] = String(key).split('::');
      if (!serviceId || !modelId) return;
      this.modelKey = key;
      this.sessionModel = { serviceId, modelId };
      this.refreshContext();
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

    /** 距底部还有余量就算「不在末尾」，留 24px 容忍滚动回整与亚像素。 */
    atBottom() {
      const el = this.$refs.logEl;
      if (!el) return true;
      return el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    },
    onLogScroll() {
      // 收起时容器 display:none，布局塌缩引发的滚动不算用户上翻，否则收起前的位置就丢了
      if (!this.open) return;
      this.follow = this.atBottom();
    },
    goBottom() {
      this.follow = true;
      this.scrollToEnd();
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
.mono { font-family: Consolas, "Courier New", monospace; }
.ai-panel {
  flex: 1;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg-app);
}
.panel-head {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 10px 9px 12px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-panel);
}
.head-logo { color: var(--accent); font-size: calc(14px * var(--fs-scale)); }
.panel-title { font-size: calc(12.5px * var(--fs-scale)); font-weight: 700; letter-spacing: 0.4px; color: var(--accent); }
.panel-host { flex: 1; min-width: 0; font-size: calc(11px * var(--fs-scale)); color: var(--text-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: right; }
.panel-ghost,
.panel-close {
  border: none;
  background: none;
  color: var(--text-3);
  cursor: pointer;
  width: 22px;
  height: 22px;
  border-radius: 4px;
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
  font-size: calc(11.5px * var(--fs-scale));
  color: var(--danger);
  background: rgba(245, 108, 108, 0.1);
  border-bottom: 1px solid var(--border);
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
  padding: 12px 10px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.ai-empty { color: var(--text-3); font-size: calc(12px * var(--fs-scale)); line-height: 1.7; padding: 6px 4px; }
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
  font-size: calc(12.5px * var(--fs-scale));
  line-height: 1.7;
  text-align: center;
}
.ai-offline .el-icon { font-size: calc(22px * var(--fs-scale)); }
.ai-empty-warn { margin-top: 8px; color: var(--warning); }
.ai-item { font-size: calc(12.5px * var(--fs-scale)); flex: none; }
.msg-user {
  margin-left: auto;
  width: fit-content;
  max-width: 92%;
  background: var(--accent-soft);
  border: 1px solid rgba(64, 158, 255, 0.28);
  color: var(--text);
  border-radius: 9px 9px 2px 9px;
  padding: 7px 10px;
  white-space: pre-wrap;
  word-break: break-word;
}
/* 发送失败的消息留在原位，用描边标出来：文字不能因为一次失败就消失 */
.msg-user.is-failed {
  background: rgba(245, 108, 108, 0.1);
  border-color: rgba(245, 108, 108, 0.5);
}
.msg-tools {
  display: flex; align-items: center; gap: 2px; width: fit-content;
  margin: 3px 2px 0 auto; opacity: 0; transition: opacity 0.12s ease;
}
.ai-item:hover .msg-tools { opacity: 1; }
.msg-time { font-size: calc(10.5px * var(--fs-scale)); color: var(--text-3); margin-right: 3px; }
.msg-tool {
  display: inline-flex; align-items: center; justify-content: center;
  width: 22px; height: 20px; padding: 0; border: none; border-radius: 4px;
  background: none; color: var(--text-3); font-size: calc(12px * var(--fs-scale)); cursor: pointer;
}
.msg-tool:hover:not(:disabled) { background: var(--bg-hover); color: var(--text); }
.msg-tool:disabled { opacity: 0.4; cursor: not-allowed; }
.msg-edit { width: fit-content; max-width: 92%; min-width: 260px; margin-left: auto; }
.msg-edit-input { width: 100%; }
.msg-edit-input :deep(.el-textarea__inner) {
  background: var(--bg-elevated); border: 1px solid var(--border); border-radius: 8px;
  color: var(--text); font-family: inherit; font-size: calc(12.5px * var(--fs-scale)); line-height: 1.7;
  padding: 7px 10px; box-shadow: none; resize: none;
}
.msg-edit-input :deep(.el-textarea__inner:focus) { border-color: var(--accent); }
.msg-edit-foot { display: flex; align-items: center; gap: 8px; margin-top: 6px; }
.msg-edit-note { flex: 1; min-width: 0; font-size: calc(10.5px * var(--fs-scale)); color: var(--text-3); line-height: 1.5; }
.msg-edit-foot .el-button + .el-button { margin-left: 0; }
.msg-atts {
  display: flex; gap: 5px; flex-wrap: wrap; justify-content: flex-end;
  margin-left: auto; width: fit-content; max-width: 92%; margin-top: 6px;
}
.msg-atts .att-chip.is-image { cursor: zoom-in; }
.att-chip {
  display: inline-flex; align-items: center; gap: 5px; min-width: 0; max-width: 190px;
  padding: 3px 6px; border: 1px solid var(--border); border-radius: 6px; background: var(--bg-elevated);
}
.att-thumb { width: 20px; height: 20px; border-radius: 4px; object-fit: cover; flex: none; }
.att-chip.is-image {
  position: relative; width: 40px; height: 40px; max-width: none; padding: 0;
  overflow: visible; cursor: zoom-in;
}
.att-chip.is-image .att-thumb { width: 100%; height: 100%; border-radius: 5px; }
.att-x.is-corner {
  position: absolute; top: -6px; right: -6px; width: 16px; height: 16px; z-index: 1;
  background: var(--bg-elevated); border: 1px solid var(--border); border-radius: 50%;
  opacity: 0;
}
.att-chip.is-image:hover .att-x.is-corner { opacity: 1; }
.att-file { font-size: calc(13px * var(--fs-scale)); color: var(--text-3); flex: none; }
.att-name { font-size: calc(11px * var(--fs-scale)); color: var(--text-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.att-size { font-size: calc(10px * var(--fs-scale)); color: var(--text-3); flex: none; }
.att-x {
  flex: none; width: 16px; height: 16px; display: inline-flex; align-items: center; justify-content: center;
  border: none; border-radius: 3px; background: none; color: var(--text-3); font-size: calc(10px * var(--fs-scale)); cursor: pointer;
}
.att-x:hover { background: var(--bg-hover); color: var(--text); }
.steer-wait { display: inline-block; margin-left: 6px; font-size: calc(10px * var(--fs-scale)); color: var(--text-3); }
.msg-atts.is-steer { display: flex; margin-top: 4px; }
.steer-att { display: inline-flex; align-items: center; gap: 3px; max-width: 180px; font-size: calc(10.5px * var(--fs-scale)); color: var(--text-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.steer-att .el-icon { flex: none; }
.msg-ai-cursor {
  display: inline-block;
  width: 6px;
  height: 12px;
  background: var(--accent);
  vertical-align: -1px;
  animation: ai-blink 1s steps(1) infinite;
}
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
.turn-head {
  display: flex; align-items: center; gap: 6px; width: 100%; padding: 2px 0;
  border: none; background: none; color: var(--text-3); cursor: pointer; font-size: calc(11.5px * var(--fs-scale)); text-align: left;
}
.turn-head:hover { color: var(--text-2); }
.turn-head .h-ico { font-size: calc(12px * var(--fs-scale)); color: var(--text-3); flex: none; }
.blk.is-live .h-ico { color: var(--accent); }
.blk.is-done .h-ico { color: var(--success); }
.h-title { font-weight: 600; color: var(--text-2); white-space: nowrap; }
.blk.is-done .h-title { color: var(--text-3); font-weight: 500; }
.h-stat { color: var(--text-3); white-space: nowrap; }
.h-count { margin-left: auto; color: var(--text-3); font-size: calc(10.5px * var(--fs-scale)); white-space: nowrap; }
.h-caret { font-size: calc(11px * var(--fs-scale)); color: var(--text-3); flex: none; }
.turn-body {
  margin: 4px 0 0 6px; padding-left: 10px; border-left: 1px solid var(--border);
  display: flex; flex-direction: column; gap: 3px; overflow-y: auto;
}
.turn-body > * { flex: none; }
.act { animation: ai-act-in 0.2s ease-out both; }
@keyframes ai-act-in {
  from { opacity: 0; transform: translateY(-2px); }
  to { opacity: 1; transform: none; }
}
.act-head {
  display: flex; align-items: center; gap: 6px; width: 100%; padding: 3px 4px; border-radius: 5px;
  border: none; background: none; color: var(--text-2); font-size: calc(11.5px * var(--fs-scale)); cursor: pointer; text-align: left;
}
.act-head:hover { background: var(--bg-hover); color: var(--text); }
.a-ico { font-size: calc(12px * var(--fs-scale)); color: var(--text-3); flex: none; }
.act.is-live .a-ico { color: var(--accent); }
.act.is-ok .a-ico { color: var(--success); }
.act.is-think .a-ico { color: var(--think); }
.act.is-ask .a-ico { color: var(--warning); }
.act.is-deny .a-ico { color: var(--danger); }
.a-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.a-title.mono { font-size: calc(11px * var(--fs-scale)); }
.a-title .a-obj { font-size: calc(11px * var(--fs-scale)); margin-left: 8px; }
.a-stat { margin-left: auto; font-size: calc(10.5px * var(--fs-scale)); color: var(--text-3); white-space: nowrap; flex: none; }
.a-caret { font-size: calc(10px * var(--fs-scale)); color: var(--text-3); flex: none; }
.act-detail { margin: 2px 0 4px 18px; font-size: calc(11.5px * var(--fs-scale)); line-height: 1.7; color: var(--text-2); }
.think-text {
  white-space: pre-wrap; word-break: break-word;
  border-left: 2px solid var(--think); background: var(--think-soft);
  border-radius: 0 6px 6px 0; padding: 6px 9px; overflow-y: auto;
}
.cmd-line {
  padding: 5px 8px; margin-bottom: 5px; background: var(--bg-elevated);
  border: 1px solid var(--border); border-radius: 5px;
  font-size: calc(11.5px * var(--fs-scale)); color: var(--text); white-space: pre-wrap; word-break: break-all;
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
  padding: 6px 8px; background: var(--bg-elevated);
  border: 1px solid var(--border); border-radius: 5px;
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
.step-note { font-size: calc(10.5px * var(--fs-scale)); color: var(--text-3); line-height: 1.6; }
.step-note.is-center { text-align: center; }
.turn-live {
  display: flex; align-items: center; gap: 8px; padding: 3px 4px;
  font-size: calc(11.5px * var(--fs-scale)); color: var(--text-2);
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
.turn-usage { font-size: calc(10.5px * var(--fs-scale)); color: var(--text-3); text-align: right; padding-top: 2px; }
.answer { color: var(--text); }
.ask-btns { margin-top: 7px; display: flex; gap: 7px; }
.choice-list { display: flex; flex-direction: column; gap: 6px; margin-top: 6px; }
.choice {
  text-align: left; padding: 6px 9px; border-radius: 6px; cursor: pointer; font-size: calc(11.5px * var(--fs-scale));
  border: 1px solid var(--border); background: var(--bg-elevated); color: var(--text);
}
.choice:hover:not(.is-static) { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); }
.choice .k { color: var(--text-3); margin-right: 7px; font-family: Consolas, "Courier New", monospace; }
.choice.is-picked { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); cursor: default; }
.choice.is-dim { opacity: 0.45; cursor: default; }
.choice.is-static { cursor: default; }
.choice-q { font-size: calc(11.5px * var(--fs-scale)); color: var(--text-2); line-height: 1.6; }
.choice-other { display: flex; align-items: center; gap: 6px; }
.choice-other .el-input { flex: 1; min-width: 0; }
.choice-custom { font-size: calc(11px * var(--fs-scale)); color: var(--text-2); line-height: 1.6; word-break: break-all; }
.turn-truncated {
  display: flex; align-items: flex-start; gap: 5px; padding: 2px 4px;
  font-size: calc(10.5px * var(--fs-scale)); line-height: 1.6; color: var(--warning);
}
.turn-truncated .el-icon { font-size: calc(12px * var(--fs-scale)); margin-top: 2.5px; }
.back-tail {
  position: absolute; left: 50%; bottom: 10px; transform: translateX(-50%); z-index: 2;
  padding: 3px 11px; border-radius: 999px; cursor: pointer; font-size: calc(10.5px * var(--fs-scale));
  background: var(--bg-elevated); border: 1px solid var(--accent); color: var(--accent);
}
.back-tail:hover { background: var(--accent-soft); }
.ai-pin {
  flex: 0 1 auto;
  max-height: 45%;
  overflow-y: auto;
  padding: 8px 9px 9px;
  background: var(--bg-panel);
  border-top: 1px solid var(--accent);
}
.pin-head { display: flex; align-items: center; gap: 6px; font-size: calc(11.5px * var(--fs-scale)); color: var(--text); }
.pin-head .el-icon { font-size: calc(13px * var(--fs-scale)); color: var(--warning); }
.pin-title { flex: 1; min-width: 0; font-weight: 600; }
.pin-wait { font-size: calc(10.5px * var(--fs-scale)); color: var(--text-3); white-space: nowrap; }
.ai-input { flex: 0 0 auto; border-top: 1px solid var(--border); background: var(--bg-panel); padding: 7px 9px 9px; }
/* 排队最多占输入区上方一小截，多条时内部滚动，不能把日志区挤没 */
.ai-queue { display: flex; flex-direction: column; gap: 3px; margin-bottom: 5px; max-height: 116px; overflow-y: auto; }
.ai-queue-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 25px;
  padding: 3px 5px 3px 8px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-elevated);
}
.q-no { flex: none; font-size: calc(10px * var(--fs-scale)); color: var(--text-3); }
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
  border-radius: 4px;
  background: none;
  color: var(--text-3);
  font-size: calc(11px * var(--fs-scale));
  cursor: pointer;
}
.q-btn:hover { background: var(--bg-hover); color: var(--text); }
.q-att { flex: none; font-size: calc(11px * var(--fs-scale)); color: var(--text-3); }
.q-att-btn { display: inline-flex; align-items: center; gap: 2px; width: auto; padding: 0 4px; }
.q-att-n { font-size: calc(10px * var(--fs-scale)); }
.ai-box {
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--bg-app);
  overflow: hidden;
  transition: border-color 0.15s ease;
}
.ai-box.is-focus { border-color: var(--accent); }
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
  border-radius: 2px;
  background: var(--border);
  transition: background 0.15s ease;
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
  padding: 10px 11px;
  font-size: calc(12.5px * var(--fs-scale));
  line-height: 1.55;
  font-family: inherit;
  background: none;
  color: var(--text);
  border: none;
  border-bottom: 1px solid var(--border);
  outline: none;
}
.ai-box-input::placeholder { color: var(--text-3); }
.ai-box-input::-webkit-scrollbar { width: 6px; }
.ai-box-input::-webkit-scrollbar-track { background: transparent; }
.ai-box-input::-webkit-scrollbar-thumb { background: var(--border); border-radius: 3px; }
.ai-box-input::-webkit-scrollbar-thumb:hover { background: var(--text-3); }
.ai-bar { display: flex; align-items: center; gap: 6px; padding: 5px 7px; }
.ai-bar-space { flex: 1; min-width: 0; }
.bar-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 9px;
  font-size: calc(13px * var(--fs-scale));
  border: 1px solid transparent;
  border-radius: 6px;
  background: none;
  color: var(--text-2);
  cursor: pointer;
  white-space: nowrap;
}
.bar-btn:hover { background: var(--bg-hover); color: var(--text); }
.bar-icon { padding: 0 8px; }
.bar-icon :deep(.el-icon) { font-size: calc(15px * var(--fs-scale)); }
.bar-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.bar-caret { font-size: calc(10px * var(--fs-scale)); opacity: 0.7; }
.bar-btn.perm-auto { color: var(--warning); }
.bar-btn.perm-full { color: var(--danger); }
.model-select { width: 196px; flex: 0 1 auto; min-width: 110px; }
/* Element Plus 2.14 的 el-select 用 __wrapper 的 box-shadow 画框，内部不再有 el-input__inner */
.model-select :deep(.el-select__wrapper) {
  min-height: 28px;
  padding: 2px 9px;
  gap: 4px;
  font-size: calc(13px * var(--fs-scale));
  line-height: 21px;
  background: none;
  box-shadow: none;
  color: var(--text-2);
}
.model-select :deep(.el-select__wrapper.is-hovering:not(.is-focused)) { box-shadow: none; }
.model-select :deep(.el-select__caret) { font-size: calc(12px * var(--fs-scale)); }
.ctx-ring { flex: none; }
.ctx-pop { min-width: 176px; }
.ctx-line { display: flex; align-items: baseline; justify-content: space-between; gap: 16px; font-size: calc(11.5px * var(--fs-scale)); line-height: 1.9; }
.ctx-line.is-head { font-weight: 600; margin-bottom: 2px; }
.ctx-line.is-sub { padding-left: 10px; font-size: calc(11px * var(--fs-scale)); opacity: 0.72; }
.send-btn {
  width: 28px;
  height: 28px;
  flex: none;
  border-radius: 50%;
  border: 1px solid var(--accent);
  background: var(--accent);
  color: #fff;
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
.stop-btn:hover { background: rgba(245, 108, 108, 0.12); }
</style>

<style>
/* 下拉菜单挂在 body 上，scoped 样式够不到，单独收在面板命名空间里 */
.ai-drop .drop-item { display: flex; align-items: center; gap: 7px; font-size: calc(12.5px * var(--fs-scale)); color: var(--text); }
.ai-drop .drop-item.on { color: var(--accent); }
.ai-drop .drop-info { font-size: calc(12px * var(--fs-scale)); color: var(--text-3); cursor: help; }
.ai-drop .drop-info:hover { color: var(--accent); }

/* 历史会话弹框：append-to-body 后节点不在本组件作用域内，样式统一收在 ai-hist 命名空间 */
.ai-hist { display: flex; flex-direction: column; max-height: 84vh; }
.ai-hist .el-dialog__header { padding: 14px 18px 10px; border-bottom: 1px solid var(--border); }
.ai-hist .el-dialog__body { flex: 1; min-height: 0; display: flex; flex-direction: column; padding: 0 18px; }
.ai-hist .el-dialog__footer { padding: 10px 18px; border-top: 1px solid var(--border); }
.ai-hist .hist-head { display: flex; align-items: baseline; gap: 10px; padding-right: 24px; }
.ai-hist .hist-title { font-size: calc(15px * var(--fs-scale)); font-weight: 600; color: var(--text); }
.ai-hist .hist-sub { font-size: calc(11px * var(--fs-scale)); color: var(--text-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ai-hist .hist-tools { flex: none; display: flex; align-items: center; gap: 8px; padding: 12px 0 10px; border-bottom: 1px solid var(--border); }
.ai-hist .hist-search { width: 220px; }
.ai-hist .hist-sort { width: 96px; }
.ai-hist .hist-count { margin-left: auto; font-size: calc(11px * var(--fs-scale)); color: var(--text-3); white-space: nowrap; }
.ai-hist .hist-list { flex: none; height: 430px; overflow-y: auto; padding: 4px 0 10px; }
.ai-hist .hist-empty { padding: 44px 0; text-align: center; font-size: calc(12px * var(--fs-scale)); color: var(--text-3); }
.ai-hist .hist-group { padding: 12px 2px 6px; font-size: calc(10.5px * var(--fs-scale)); letter-spacing: 0.8px; color: var(--text-3); }
.ai-hist .hist-row {
  display: flex; align-items: center; gap: 10px; padding: 9px 10px; border-radius: 7px;
  border: 1px solid transparent; cursor: pointer;
}
.ai-hist .hist-row:hover { background: var(--bg-elevated); border-color: var(--border); }
.ai-hist .hist-row.is-cur { background: var(--accent-soft); border-color: var(--accent); }
.ai-hist .hist-ico { width: 24px; height: 24px; flex: none; border-radius: 6px; background: var(--bg-hover); color: var(--text-3); display: flex; align-items: center; justify-content: center; font-size: calc(12px * var(--fs-scale)); }
.ai-hist .hist-row.is-cur .hist-ico { background: var(--accent); color: #fff; }
.ai-hist .hist-main { flex: 1; min-width: 0; }
.ai-hist .hist-line { display: flex; align-items: center; gap: 7px; }
.ai-hist .hist-name { font-size: calc(12.5px * var(--fs-scale)); color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ai-hist .hist-chip { font-size: calc(10px * var(--fs-scale)); padding: 1px 6px; border-radius: 999px; background: var(--bg-hover); color: var(--text-2); flex: none; }
.ai-hist .hist-chip.is-cur { background: var(--accent); color: #fff; }
.ai-hist .hist-chip.is-open { background: rgba(230, 162, 60, 0.16); color: var(--warning); }
.ai-hist .hist-edit { flex: 1; min-width: 0; display: flex; align-items: center; gap: 6px; }
.ai-hist .hist-yes,
.ai-hist .hist-no {
  flex: none; width: 24px; height: 24px; border-radius: 50%; cursor: pointer;
  display: flex; align-items: center; justify-content: center; font-size: calc(12px * var(--fs-scale));
  border: 1px solid var(--border); background: var(--bg-panel); color: var(--text-2);
  transition: background 0.12s ease, color 0.12s ease, border-color 0.12s ease;
}
.ai-hist .hist-yes:hover { background: var(--accent); border-color: var(--accent); color: #fff; }
.ai-hist .hist-no:hover { background: var(--bg-hover); border-color: var(--text-3); color: var(--danger); }
.ai-hist .hist-meta { display: flex; align-items: center; gap: 8px; margin-top: 3px; font-size: calc(11px * var(--fs-scale)); color: var(--text-3); }
.ai-hist .hist-preview { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ai-hist .hist-acts { flex: none; display: flex; align-items: center; gap: 6px; opacity: 0; transition: opacity 0.12s ease; }
.ai-hist .hist-row:hover .hist-acts,
.ai-hist .hist-row.is-edit .hist-acts { opacity: 1; }
.ai-hist .hist-acts .el-button + .el-button { margin-left: 0; }
.ai-hist .hist-acts .el-button.is-circle,
.ai-hist .hist-acts .el-button .el-icon + span { margin-left: 0; }
.ai-hist .hist-del:hover { color: var(--danger); border-color: var(--danger); }
.ai-hist .hist-foot { display: flex; align-items: center; justify-content: flex-end; }
</style>
