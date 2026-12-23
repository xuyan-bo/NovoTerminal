<template>
  <el-form-item>
    <template #label>
      {{ $t('settings.ai.permission') }}
      <el-tooltip :content="$t('settings.ai.permissionTip')" placement="top"><el-icon><InfoFilled /></el-icon></el-tooltip>
    </template>
    <el-radio-group :model-value="ai.permission" class="radio-row" @change="setAiPermission">
      <el-radio v-for="p in permissions" :key="p.id" :value="p.id">
        {{ $t('ai.perm.' + p.id) }}
      </el-radio>
    </el-radio-group>
  </el-form-item>
  <el-form-item>
    <template #label>
      {{ $t('settings.ai.readScreen') }}
      <el-tooltip :content="$t('settings.ai.readScreenTip')" placement="top"><el-icon><InfoFilled /></el-icon></el-tooltip>
    </template>
    <el-switch v-model="ai.readScreen" />
  </el-form-item>
  <el-form-item :label="$t('settings.ai.temperature')">
    <el-input-number v-model="ai.temperature" :min="AI_LIMITS.temperature[0]" :max="AI_LIMITS.temperature[1]" :step="0.1" :precision="1" controls-position="right" />
  </el-form-item>
  <el-form-item :label="$t('settings.ai.timeout')">
    <el-input-number v-model="ai.commandTimeoutSec" :min="AI_LIMITS.commandTimeoutSec[0]" :max="AI_LIMITS.commandTimeoutSec[1]" :step="10" controls-position="right" />
  </el-form-item>
  <el-form-item :label="$t('settings.ai.turns')">
    <el-input-number v-model="ai.maxTurns" :min="AI_LIMITS.maxTurns[0]" :max="AI_LIMITS.maxTurns[1]" controls-position="right" />
  </el-form-item>

  <el-form-item :label="$t('settings.ai.compaction')">
    <el-switch v-model="ai.compaction.enabled" />
  </el-form-item>
  <el-form-item v-if="ai.compaction.enabled">
    <template #label>
      {{ $t('settings.ai.compactReserve') }}
      <el-tooltip :content="$t('settings.ai.compactReserveTip')" placement="top">
        <el-icon tabindex="0"><InfoFilled /></el-icon>
      </el-tooltip>
    </template>
    <el-input-number v-model="ai.compaction.reservePercent" :min="5" :max="50" :precision="0" controls-position="right" />
  </el-form-item>
  <el-form-item>
    <template #label>
      {{ $t('settings.ai.compactRecent') }}
      <el-tooltip :content="$t('settings.ai.compactRecentTip')" placement="top">
        <el-icon tabindex="0"><InfoFilled /></el-icon>
      </el-tooltip>
    </template>
    <el-input-number v-model="ai.compaction.recentPercent" :min="5" :max="70" :precision="0" controls-position="right" />
  </el-form-item>

  <el-form-item>
    <template #label>
      {{ $t('settings.ai.services') }}
      <el-tooltip :content="$t('settings.ai.servicesTip')" placement="top"><el-icon><InfoFilled /></el-icon></el-tooltip>
    </template>
    <div class="svc-list">
      <div v-for="(svc, i) in ai.services" :key="svc.id" class="svc-card" :class="{ 'is-bad': svc._bad }">
        <div class="svc-top">
          <el-input v-model="svc.name" class="svc-name" maxlength="60" :placeholder="$t('settings.ai.serviceName')" />
          <span class="svc-ops">
            <el-tooltip :content="$t('settings.ai.test')" placement="top">
              <el-button link class="svc-op" :disabled="!!svc.testing" @click="testService(svc)">
                <el-icon :class="{ 'is-loading': svc.testing }"><Loading v-if="svc.testing" /><Link v-else /></el-icon>
              </el-button>
            </el-tooltip>
            <el-popconfirm
              placement="top-end"
              :hide-after="0"
              :title="$t('settings.ai.deleteServiceConfirm', { name: svc.name || svc.baseUrl || '—' })"
              :confirm-button-text="$t('settings.ai.confirm')"
              :cancel-button-text="$t('settings.cancel')"
              @confirm="removeService(i)"
            >
              <template #reference>
                <el-button link class="svc-op svc-del" :ref="(el) => setSvcDelTipRef(svc, el)">
                  <el-icon><Delete /></el-icon>
                </el-button>
              </template>
            </el-popconfirm>
            <!-- popconfirm 的 reference 里包 tooltip 会互相抢触发，改用虚拟触发把提示绑到按钮 DOM 上 -->
            <el-tooltip
              :content="$t('settings.ai.deleteService')"
              placement="top"
              virtual-triggering
              :virtual-ref="svcDelTipRefs[svc.id]"
            />
          </span>
        </div>
        <div class="svc-grid svc-grid-provider">
          <label class="svc-field">
            <span>{{ $t('settings.ai.apiType') }}</span>
            <el-select v-model="svc.apiType" @change="svc._bad = false">
              <el-option label="OpenAI Chat Completions" value="openai-completions" />
              <el-option label="Anthropic Messages" value="anthropic-messages" />
            </el-select>
          </label>
          <label class="svc-field">
            <span>{{ $t('settings.ai.baseUrl') }}</span>
            <el-input v-model="svc.baseUrl" class="mono" maxlength="300" :placeholder="svc.apiType === 'anthropic-messages' ? 'https://api.anthropic.com' : 'https://api.example.com/v1'" @input="svc._bad = false" />
          </label>
          <label class="svc-field">
            <span>{{ $t('settings.ai.apiKey') }}</span>
            <el-input v-model="svc.apiKey" class="mono" maxlength="400" autocomplete="off"
                      :type="svc._keyVisible ? 'text' : 'password'" clearable>
              <template #append>
                <button
                  type="button"
                  class="svc-key-reveal"
                  :disabled="svc._keyChecking"
                  :title="svc._keyChecking ? $t('auth.verifying') : (svc._keyVisible ? $t('auth.hidePass') : $t('auth.revealPass'))"
                  @click="onToggleKeyVisible(svc)"
                >
                  <svg-icon v-if="svc._keyChecking" class="spin-icon" name="spinner" :size="14" />
                  <svg-icon v-else-if="!svc._keyVisible" name="eye-open" :size="18" />
                  <svg-icon v-else name="eye-closed" :size="18" />
                </button>
              </template>
            </el-input>
          </label>
        </div>
        <div class="svc-models">
          <div class="svc-models-head">
            {{ $t('settings.ai.models') }}
            <el-tooltip :content="$t('settings.ai.modelsTip')" placement="top"><el-icon><InfoFilled /></el-icon></el-tooltip>
            <el-button
              class="head-plus"
              link type="primary"
              icon="Plus"
              :loading="!!svc.picking"
              :title="$t('settings.ai.pickModels')"
              @click="openModelPicker(svc)"
            />
          </div>
          <div class="model-cols">
            <span></span>
            <span>{{ $t('settings.ai.colId') }}</span>
            <span>{{ $t('settings.ai.colAlias') }}</span>
            <span>{{ $t('settings.ai.colOps') }}</span>
          </div>
          <div
            v-for="(m, j) in svc.models"
            :key="svc.id + '-' + m.id"
            class="model-row"
            :class="{
              'is-dragging': modelDrag.svcId === svc.id && modelDrag.from === j,
              'drop-before': modelDropEdge(svc, j) === 'before',
              'drop-after': modelDropEdge(svc, j) === 'after'
            }"
            @dragover="onModelDragOver($event, svc, j)"
            @drop="onModelDrop($event, svc)"
          >
            <el-icon class="model-handle"
              draggable="true"
              @dragstart="onModelDragStart($event, svc, j)"
              @dragend="endModelDrag"><Rank /></el-icon>
            <span class="model-id mono" :title="m.id">{{ m.id }}</span>
            <span class="model-alias" :title="m.alias || m.id">{{ m.alias || m.id }}</span>
            <span class="model-ops">
              <el-tooltip
                :content="$t(isDefaultModel(svc, m) ? 'settings.ai.unsetDefaultModel' : 'settings.ai.setDefaultModel')"
                placement="top"
              >
                <el-button link class="model-op model-star" :class="{ on: isDefaultModel(svc, m) }" @click="toggleDefaultModel(svc, m)">
                  <el-icon><StarFilled v-if="isDefaultModel(svc, m)" /><Star v-else /></el-icon>
                </el-button>
              </el-tooltip>
              <el-tooltip :content="$t('settings.ai.editModel')" placement="top">
                <el-button link class="model-op" @click="startModelEdit(svc, m)">
                  <el-icon><EditPen /></el-icon>
                </el-button>
              </el-tooltip>
              <el-tooltip :content="$t('settings.ai.test')" placement="top">
                <el-button link class="model-op" :disabled="m.testing" @click="testModel(svc, m)">
                  <el-icon :class="{ 'is-loading': m.testing }"><Loading v-if="m.testing" /><Link v-else /></el-icon>
                </el-button>
              </el-tooltip>
              <el-popconfirm
                placement="top-end"
                :hide-after="0"
                :title="$t('settings.ai.deleteModelConfirm', { id: m.id })"
                :confirm-button-text="$t('settings.ai.confirm')"
                :cancel-button-text="$t('settings.cancel')"
                @confirm="removeModel(svc, j)"
              >
                <template #reference>
                  <el-button link class="model-op model-del" :ref="(el) => setDelTipRef(svc, m, el)">
                    <el-icon><Delete /></el-icon>
                  </el-button>
                </template>
              </el-popconfirm>
              <!-- popconfirm 的 reference 里包 tooltip 会互相抢触发，改用虚拟触发把提示绑到按钮 DOM 上 -->
              <el-tooltip
                :content="$t('settings.ai.deleteModel')"
                placement="top"
                virtual-triggering
                :virtual-ref="delTipRefs[svc.id + '|' + m.id]"
              />
            </span>
          </div>
          <div v-if="!svc.models.length" class="model-empty">{{ $t('settings.ai.modelsEmpty') }}</div>
          <div v-if="manual[svc.id]" class="model-row model-add">
            <span></span>
            <div class="model-add-box">
              <el-input v-model="draft[svc.id].id" class="mono" maxlength="120" :placeholder="$t('settings.ai.modelId')" @keyup.enter="addModel(svc)" />
              <button type="button" class="model-round is-ok" :title="$t('settings.ai.addModel')" @click="addModel(svc)">
                <el-icon><Check /></el-icon>
              </button>
              <button type="button" class="model-round is-no" :title="$t('settings.cancel')" @click="closeManual(svc)">
                <el-icon><Close /></el-icon>
              </button>
            </div>
          </div>
          <el-button v-else link type="primary" icon="Plus" @click="openManual(svc)">
            {{ $t('settings.ai.manualAdd') }}
          </el-button>
        </div>
      </div>
      <el-button icon="Plus" @click="addService">{{ $t('settings.ai.addService') }}</el-button>
    </div>
  </el-form-item>

  <el-form-item :label="$t('settings.ai.search')">
    <el-switch v-model="ai.search.enabled" />
  </el-form-item>
  <el-form-item v-if="ai.search.enabled">
    <template #label>
      {{ $t('settings.ai.searchProvider') }}
    </template>
    <div class="svc-list">
      <div class="svc-card">
        <div class="svc-top">
          <el-select v-model="ai.search.provider" style="width: 150px" @change="onSearchProviderChange">
            <el-option v-for="p in AI_SEARCH_PROVIDERS" :key="p.id" :value="p.id" :label="p.label" />
          </el-select>
          <span class="svc-ops">
            <el-tooltip :content="$t('settings.ai.test')" placement="top">
              <el-button link class="svc-op" :disabled="searchTesting" @click="testSearch">
                <el-icon :class="{ 'is-loading': searchTesting }"><Loading v-if="searchTesting" /><Link v-else /></el-icon>
              </el-button>
            </el-tooltip>
          </span>
        </div>
        <div class="svc-grid">
          <label class="svc-field">
            <span>
              {{ $t('settings.ai.searchBaseUrl') }}
              <el-tooltip :content="$t('settings.ai.searchBaseUrlTip')" placement="top"><el-icon><InfoFilled /></el-icon></el-tooltip>
            </span>
            <el-input v-model="ai.search.baseUrl" class="mono" maxlength="300" :placeholder="searchBaseUrlPlaceholder" />
          </label>
          <label class="svc-field">
            <span>{{ $t('settings.ai.searchApiKey') }}</span>
            <el-input v-model="ai.search.apiKey" class="mono" maxlength="400" autocomplete="off"
                      :type="searchKey.visible ? 'text' : 'password'" clearable>
              <template #append>
                <button
                  type="button"
                  class="svc-key-reveal"
                  :disabled="searchKey.checking"
                  :title="searchKey.checking ? $t('auth.verifying') : (searchKey.visible ? $t('auth.hidePass') : $t('auth.revealPass'))"
                  @click="onToggleSearchKeyVisible"
                >
                  <svg-icon v-if="searchKey.checking" class="spin-icon" name="spinner" :size="14" />
                  <svg-icon v-else-if="!searchKey.visible" name="eye-open" :size="18" />
                  <svg-icon v-else name="eye-closed" :size="18" />
                </button>
              </template>
            </el-input>
          </label>
        </div>
        <label class="svc-field svc-count">
          <span>{{ $t('settings.ai.searchMaxResults') }}</span>
          <el-input-number v-model="ai.search.maxResults" :min="AI_SEARCH_LIMITS.maxResults[0]" :max="AI_SEARCH_LIMITS.maxResults[1]" controls-position="right" />
        </label>
        <label class="svc-field svc-count">
          <span>{{ $t('settings.ai.searchFreshness') }}</span>
          <el-select v-model="ai.search.freshness" style="width: 150px">
            <el-option v-for="f in AI_SEARCH_FRESHNESS" :key="f.id" :value="f.id" :label="$t('settings.ai.searchFresh' + f.id[0].toUpperCase() + f.id.slice(1))" />
          </el-select>
        </label>
      </div>
    </div>
  </el-form-item>

  <el-form-item>
    <template #label>
      {{ $t('settings.ai.rules') }}
      <el-tooltip :content="$t('settings.ai.rulesTip')" placement="top"><el-icon><InfoFilled /></el-icon></el-tooltip>
    </template>
    <div class="rules-entry">
      <div class="rules-entry-top">
        <span class="rules-entry-title">{{ rulesSummary.title }}</span>
        <span v-if="rulesSummary.counts" class="rules-entry-stats">
          <span class="is-allow">{{ $t('settings.ai.ruleEffect.allow') }} {{ rulesSummary.counts.allow }}</span>
          · {{ $t('settings.ai.ruleEffect.ask') }} {{ rulesSummary.counts.ask }} ·
          <span class="is-deny">{{ $t('settings.ai.ruleEffect.deny') }} {{ rulesSummary.counts.deny }}</span>
        </span>
        <span v-if="rulesDirty" class="rules-dirty">{{ $t('settings.ai.rulesUnsaved') }}</span>
        <el-button link class="rules-manage" :title="$t('settings.ai.rulesManage')" @click="rulesOpen = true">
          <el-icon><EditPen /></el-icon>
        </el-button>
      </div>
    </div>
  </el-form-item>

  <ai-rules-dialog v-model="rulesOpen" :rules="ai.permissionRules" @apply="onRulesApply" />

  <el-dialog
    :title="$t('settings.ai.pickModels')"
    v-model="picker.visible"
    width="620px"
    append-to-body
    :close-on-click-modal="false"
  >
    <div class="pick-head">
      <el-input
        v-model="picker.filter"
        :placeholder="$t('settings.ai.pickFilter')"
        clearable
      />
    </div>
    <div class="pick-stage">
      <div v-if="picker.loading" class="pick-state is-loading-state"><el-icon class="is-loading"><Loading /></el-icon> {{ $t('settings.ai.pickLoading') }}</div>
      <div v-else-if="picker.error" class="pick-state bad">{{ picker.error }}</div>
      <template v-else>
        <div class="pick-list">
          <div class="pick-row is-head">
            <span></span>
            <span>{{ $t('settings.ai.colId') }}</span>
          </div>
          <div v-for="row in filteredPickRows" :key="row.id" class="pick-row" :class="{ added: row.added }">
            <el-checkbox v-model="row.picked" :disabled="row.added" />
            <span class="pick-cell">
              <span class="pick-id mono" :title="row.id">{{ row.id }}</span>
              <span v-if="row.added" class="pick-added">{{ $t('settings.ai.pickAdded') }}</span>
            </span>
          </div>
          <div v-if="!filteredPickRows.length" class="pick-state">{{ $t('settings.ai.pickEmpty') }}</div>
        </div>
      </template>
    </div>
    <template #footer>
      <el-button @click="picker.visible = false">{{ $t('settings.cancel') }}</el-button>
      <el-button type="primary" :disabled="!pickedCount" @click="confirmPick">
        {{ $t('settings.ai.pickConfirm') }}{{ pickedCount ? ' (' + pickedCount + ')' : '' }}
      </el-button>
    </template>
  </el-dialog>

  <el-dialog
    :title="$t('settings.ai.modelConfigTitle')"
    v-model="modelDlg.visible"
    width="560px"
    append-to-body
    :close-on-click-modal="false"
  >
    <label class="mdlg-field">
      <span>{{ $t('settings.ai.colId') }}</span>
      <el-input :model-value="modelDlg.modelId" class="mono" disabled />
    </label>
    <label class="mdlg-field">
      <span>{{ $t('settings.ai.colAlias') }}</span>
      <el-input v-model="modelDlg.alias" maxlength="60" :placeholder="modelDlg.modelId" @keyup.enter="saveModelEdit" />
    </label>

    <div class="mdlg-section">{{ $t('settings.ai.ctxTitle') }}</div>
    <div class="mdlg-ctx-row">
      <span class="mdlg-ctx-label">{{ $t('settings.ai.ctxIn') }}</span>
      <el-select v-model="modelDlg.contextK" class="mdlg-select">
        <el-option :label="$t('settings.ai.ctxDefault')" :value="0" />
        <el-option v-for="k in contextOptions" :key="k" :label="k + 'k'" :value="k" />
      </el-select>
    </div>
    <div class="mdlg-ctx-row">
      <span class="mdlg-ctx-label">{{ $t('settings.ai.ctxOut') }}</span>
      <el-select v-model="modelDlg.outputK" class="mdlg-select">
        <el-option :label="$t('settings.ai.ctxDefault')" :value="0" />
        <el-option v-for="k in CTX_OUT_PRESETS" :key="k" :label="k + 'k'" :value="k" />
      </el-select>
    </div>
    <p class="mdlg-tip">{{ $t('settings.ai.ctxOutTip') }}</p>

    <div class="mdlg-section">{{ $t('settings.ai.imgTitle') }}</div>
    <el-radio-group v-model="modelDlg.supportImages" class="mdlg-radio-row">
      <el-radio :value="true">{{ $t('settings.ai.imgYes') }}</el-radio>
      <el-radio :value="false">{{ $t('settings.ai.imgNo') }}</el-radio>
    </el-radio-group>

    <div class="mdlg-section">
      {{ $t('settings.ai.reasonTitle') }}
      <el-tooltip :content="$t('settings.ai.reasonTip')" placement="top"><el-icon><InfoFilled /></el-icon></el-tooltip>
    </div>
    <el-select v-model="modelDlg.thinkingLevel" class="mdlg-select" :aria-label="$t('settings.ai.reasonTitle')">
      <el-option v-for="level in thinkingLevels" :key="level" :value="level" :label="$t('settings.ai.thinking.' + level)" />
    </el-select>

    <template #footer>
      <el-button @click="modelDlg.visible = false">{{ $t('settings.cancel') }}</el-button>
      <el-button type="primary" @click="saveModelEdit">{{ $t('settings.save') }}</el-button>
    </template>
  </el-dialog>
</template>

<script>
import { shallowReactive } from 'vue';
import { api, unwrap } from '@/src/store';
import { t } from '@/src/i18n';
import {
  AI_PERMISSIONS,
  AI_DEFAULTS,
  AI_THINKING_LEVELS,
  AI_LIMITS,
  AI_SEARCH_PROVIDERS,
  AI_SEARCH_LIMITS,
  AI_SEARCH_FRESHNESS,
  AI_CONTEXT_DEFAULT_K,
  AI_CONTEXT_PRESETS,
  AI_CTX_IN_PRESETS,
  AI_CTX_OUT_PRESETS,
  AI_RULE_MAX,
} from '@/src/constants';
import AiRulesDialog from '@/src/components/dialogs/settings/AiRulesDialog.vue';

/** 上下文窗口：界面按 k token 输入（1k = 1000 token），落盘仍是 token。 */
const K_UNIT = 1000;
const MODEL_DRAG_TYPE = 'application/x-novoterminal-model';
const clampK = (n) => Math.min(AI_LIMITS.contextK[1], Math.max(AI_LIMITS.contextK[0], n));
const ruleKey = (rule) => rule.action + '\n' + rule.resource + '\n' + (rule.assetId || '');

/** 模型 ID 对应的窗口初值（k token）：只在新增、拉取和旧记录缺字段时预填，保存后以设置值为准。 */
function presetContextK(id) {
  const key = String(id || '').toLowerCase();
  const hit = AI_CONTEXT_PRESETS.find(([prefix]) => key.startsWith(prefix));
  return clampK(hit ? hit[1] : AI_CONTEXT_DEFAULT_K);
}

/** 存的始终是 token，界面按 k 输入：把任何来源都收敛成一个可显示的 k 值。 */
function contextK(tokens, id) {
  const n = Math.round(Number(tokens));
  return n > 0 ? clampK(n / K_UNIT) : presetContextK(id);
}

/** 输入框里的 k 值 → token：越界夹住，清空视为未填并按模型 ID 的预置兜底。 */
function toTokens(k, id) {
  const n = Number(k);
  return Math.round((n > 0 ? clampK(n) : presetContextK(id)) * K_UNIT);
}

/** 落盘/读入的输出值已经是 token：只做范围收敛，不能当 k 再乘一次。 */
function clampOutputTokens(tokens) {
  const n = Math.round(Number(tokens));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(1024 * K_UNIT, n);
}

/** 输出 token → 界面下拉档位（k）：命中预设才显示具体档，否则显示默认值（0）。 */
function outputK(tokens) {
  const k = Math.round(Number(tokens) / K_UNIT);
  return AI_CTX_OUT_PRESETS.includes(k) ? k : 0;
}

/** 手输新增那行的草稿：模型 ID 唯一必填，其余字段都用默认值，进编辑弹框再改。 */
const newModelDraft = () => ({ id: '' });

/** 新模型的默认高级配置：窗口按 ID 预置，输出自适应，图片输入放开，思考参数不发送。 */
function newModel(id) {
  return {
    id,
    alias: id,
    contextTokens: presetContextK(id) * K_UNIT,
    outputTokens: 0,
    supportImages: true,
    thinkingLevel: 'default',
  };
}

/** 服务与模型的临时字段（测试状态、新增草稿）不进持久化对象；窗口一律落成明确的 token 数。 */
function cleanModel(m) {
  return {
    id: m.id,
    alias: m.alias || m.id,
    contextTokens: toTokens(contextK(m.contextTokens, m.id), m.id),
    outputTokens: clampOutputTokens(m.outputTokens),
    supportImages: m.supportImages !== false,
    thinkingLevel: AI_THINKING_LEVELS.includes(m.thinkingLevel) ? m.thinkingLevel : 'default',
  };
}

function cleanService(svc) {
  return { id: svc.id, name: String(svc.name || '').trim(), apiType: svc.apiType === 'anthropic-messages' ? svc.apiType : 'openai-completions', baseUrl: String(svc.baseUrl || '').trim(), apiKey: String(svc.apiKey || ''), models: (svc.models || []).map(cleanModel) };
}

/** 手输的模型 ID：非空、不含空白、长度受主进程 normalize 的 120 上限约束。 */
const MODEL_ID_RE = /^[^\s]{1,120}$/;

/** 搜索测试按服务商发一条真实查询（探活≠能搜到内容）；没列出的走通用查询。 */
const SEARCH_TEST_QUERIES = {
  tavily: 'OpenAI latest model release',
  brave: 'independent web search engines',
  bocha: '杭州今日天气',
  exa: 'Anthropic Claude announcement',
  bailian: '阿里云最新产品动态',
};

/** 什么都没填的服务商是误点「添加」留下的，保存时直接丢掉，不该拦住整次保存。 */
function isEmptyService(svc) {
  return !String(svc.name || '').trim() && !String(svc.baseUrl || '').trim()
    && !String(svc.apiKey || '').trim() && !(svc.models || []).length;
}

const emptyModelDlg = () => ({
  visible: false,
  svcId: '',
  modelId: '',
  alias: '',
  contextK: 0,
  outputK: 0,
  supportImages: true,
  thinkingLevel: 'default',
});

const emptyPicker = () => ({ visible: false, service: null, loading: false, error: '', filter: '', rows: [] });

export default {
  name: 'SettingsAi',
  components: { AiRulesDialog },
  props: {
    /** 已落盘的 settings.ai 快照：父组件每次读设置都会换新引用，这里按引用变化重新载入 */
    seed: { type: Object, default: null },
  },
  data() {
    return {
      newSvcIds: new Set(),
      permissions: AI_PERMISSIONS,
      draft: {},
      manual: {},
      /** 审批规则弹窗开关与入口卡片用来判断「未保存」的基线 */
      rulesOpen: false,
      rulesSeed: [],
      /** 编辑模型弹框：svcId/modelId 定位目标行，其余是可编辑的别名与高级配置副本。 */
      modelDlg: emptyModelDlg(),
      thinkingLevels: AI_THINKING_LEVELS,
      /** 模型行拖动排序：svcId + from 标记被拖行，to 是插入位置（0 ~ length），-1 表示未在拖。 */
      modelDrag: { svcId: '', from: -1, to: -1 },
      picker: emptyPicker(),
      /** 搜索 Key 与模型 Key 同一套展示口径：默认打码，查看前先过系统身份验证。 */
      searchKey: { visible: false, checking: false },
      /** 删除按钮 hover 提示的虚拟触发节点（按 服务|模型 存放按钮 DOM） */
      delTipRefs: shallowReactive({}),
      /** 服务商删除按钮的虚拟触发节点（按服务 id 存放按钮 DOM） */
      svcDelTipRefs: shallowReactive({}),
      searchTesting: false,
      ai: { ...AI_DEFAULTS, compaction: { ...AI_DEFAULTS.compaction }, services: [], defaultRef: null },
    };
  },
  computed: {
    contextOptions() {
      const dlg = this.modelDlg;
      const svc = this.ai.services.find((s) => s.id === dlg.svcId);
      const model = svc?.models.find((m) => m.id === dlg.modelId);
      if (!model) return AI_CTX_IN_PRESETS;
      const configured = contextK(model.contextTokens, model.id);
      return [...new Set([...AI_CTX_IN_PRESETS, configured])].sort((a, b) => a - b);
    },
    /** 弹窗里的模型行，按用户输入的关键词过滤模型 ID。 */
    filteredPickRows() {
      const kw = String(this.picker.filter || '').trim().toLowerCase();
      return kw ? this.picker.rows.filter((r) => r.id.toLowerCase().includes(kw)) : this.picker.rows;
    },
    pickedCount() {
      return this.picker.rows.filter((r) => r.picked && !r.added).length;
    },
    /** 搜索地址的占位提示：跟随当前所选服务商的默认地址，留空即生效。 */
    searchBaseUrlPlaceholder() {
      const hit = AI_SEARCH_PROVIDERS.find((p) => p.id === this.ai.search.provider);
      return hit ? hit.baseUrl : '';
    },
    rulesSummary() {
      const total = this.ai.permissionRules.length;
      if (!total) return { title: t('settings.ai.rulesSummaryEmpty'), counts: null };
      const counts = { allow: 0, ask: 0, deny: 0 };
      for (const rule of this.ai.permissionRules) {
        if (counts[rule.effect] !== undefined) counts[rule.effect] += 1;
      }
      return { title: t('settings.ai.rulesSummary', { n: total }), counts };
    },
    rulesDirty() {
      return JSON.stringify(this.ai.permissionRules) !== JSON.stringify(this.rulesSeed);
    },
  },
  watch: {
    seed(v) {
      this.applySeed(v);
    },
  },
  created() {
    this._permissionRequestId = 0;
    this._searchTestId = 0;
    // 模板里引用的静态界限值：普通实例字段，不需要 Vue 观测
    this.AI_LIMITS = AI_LIMITS;
    this.CTX_OUT_PRESETS = AI_CTX_OUT_PRESETS;
    this.AI_SEARCH_PROVIDERS = AI_SEARCH_PROVIDERS;
    this.AI_SEARCH_LIMITS = AI_SEARCH_LIMITS;
    this.AI_SEARCH_FRESHNESS = AI_SEARCH_FRESHNESS;
    this._ruleBaseIds = new Set();
    this._ruleBaseKeys = new Set();
    if (this.seed) this.applySeed(this.seed);
  },
  beforeUnmount() {
    this.reset();
  },
  methods: {
    /** 用已落盘的 settings.ai 重建整个 AI 分区：草稿、弹框与悬停提示一并归零。 */
    applySeed(raw) {
      this._permissionRequestId++;
      this._searchTestId++;
      this.searchTesting = false;
      const ai = raw || {};
      const services = (Array.isArray(ai.services) ? ai.services : []).map(cleanService);
      const ref = ai.defaultRef;
      const refOk = !!(ref && services.some((sv) => sv.id === ref.serviceId && sv.models.some((m) => m.id === ref.modelId)));
      this.newSvcIds = new Set();
      this.draft = {};
      this.manual = {};
      this.modelDlg = emptyModelDlg();
      this.picker = emptyPicker();
      this.rulesOpen = false;
      this.ai = {
        ...AI_DEFAULTS,
        ...ai,
        compaction: { ...AI_DEFAULTS.compaction, ...ai.compaction },
        permission: AI_PERMISSIONS.some((p) => p.id === ai.permission) ? ai.permission : AI_DEFAULTS.permission,
        // 规则在弹窗里维护草稿，主进程保存时会再归一化一次；这里只筛掉读不懂的条目
        permissionRules: (Array.isArray(ai.permissionRules) ? ai.permissionRules : [])
          .filter((rule) => rule && typeof rule === 'object' && typeof rule.action === 'string' && typeof rule.resource === 'string')
          .map((rule) => ({ ...rule })),
        services,
        defaultRef: refOk ? { serviceId: ref.serviceId, modelId: ref.modelId } : null,
        search: { ...AI_DEFAULTS.search, ...(ai.search || {}) },
      };
      const rules = this.ai.permissionRules;
      this.rulesSeed = rules.map((rule) => ({ ...rule }));
      this._ruleBaseIds = new Set(rules.map((rule) => rule.id).filter(Boolean));
      this._ruleBaseKeys = new Set(rules.map(ruleKey));
      this.ensureDrafts();
    },
    /** 「完全访问」跳过所有审批，与面板内切换共用同一条风险确认；取消就不改级别。 */
    setAiPermission(id) {
      const request = ++this._permissionRequestId;
      const ai = this.ai;
      if (id !== 'full' || this.ai.permission === 'full') {
        this.ai.permission = id;
        return;
      }
      this.$confirm(t('ai.fullWarn'), t('ai.fullTitle'), {
        confirmButtonText: t('ai.fullOk'),
        cancelButtonText: t('msg.cancel'),
        type: 'warning',
      }).then(() => {
        if (this.ai === ai && request === this._permissionRequestId) ai.permission = 'full';
      }).catch(() => {});
    },
    /** 弹窗「应用」只写回设置草稿，落盘仍由设置底部「保存」统一提交。 */
    onRulesApply(rules) {
      this.ai.permissionRules = rules;
    },
    /** 其它窗口的审批卡「始终允许」直接写盘；保存前把基线之外的新规则并入草稿，避免旧快照覆盖它们。 */
    async mergePersistedRules() {
      const ai = this.ai;
      const latest = unwrap(await api.getSettings());
      if (this.ai !== ai) return;
      const persisted = Array.isArray(latest && latest.ai && latest.ai.permissionRules) ? latest.ai.permissionRules : [];
      const extra = persisted.filter((rule) => rule && typeof rule === 'object'
        && typeof rule.action === 'string' && typeof rule.resource === 'string'
        && !this._ruleBaseKeys.has(ruleKey(rule))
        && !(rule.id && this._ruleBaseIds.has(rule.id)));
      if (!extra.length) return;
      const list = this.ai.permissionRules.slice();
      const seen = new Set(list.map(ruleKey));
      for (const rule of extra) {
        const key = ruleKey(rule);
        if (seen.has(key)) continue;
        seen.add(key);
        list.push({ ...rule });
      }
      this.ai.permissionRules = list.slice(-AI_RULE_MAX);
    },
    /* ---- AI 服务与模型：与终端面板共用同一份 settings.ai ---- */
    ensureDrafts() {
      for (const svc of this.ai.services) {
        if (!this.draft[svc.id]) this.draft[svc.id] = newModelDraft();
      }
    },
    addService() {
      const id = 'svc-' + crypto.randomUUID();
      this.ai.services = [...this.ai.services, { id, name: '', apiType: 'openai-completions', baseUrl: '', apiKey: '', models: [] }];
      this.draft[id] = newModelDraft();
      this.newSvcIds.add(id);
    },
    async onToggleKeyVisible(svc) {
      if (svc._keyChecking) return;
      if (svc._keyVisible) {
        svc._keyVisible = false;
        return;
      }
      if (!String(svc.apiKey || '').trim() || this.newSvcIds.has(svc.id)) {
        svc._keyVisible = true;
        return;
      }
      if (!api.verifySystemAuth) {
        this.$message.error(t('auth.needElectron'));
        return;
      }
      svc._keyChecking = true;
      try {
        const r = unwrap(await api.verifySystemAuth(t('auth.viewKeyReason')));
        if (r && r.ok) {
          svc._keyVisible = true;
        } else {
          const code = (r && r.code) || '';
          let msg = t('auth.failed');
          if (/Canceled|UserCanceled/i.test(code)) msg = t('auth.canceled');
          else if (/NotConfigured/i.test(code)) msg = t('auth.notConfigured');
          else if (r && r.message) msg = r.message;
          this.$message.error(msg);
        }
      } catch (e) {
        const code = e.code || '';
        let msg = e.message || t('auth.failed');
        if (/Canceled|UserCanceled/i.test(code)) msg = t('auth.canceled');
        else if (/NotConfigured/i.test(code)) msg = t('auth.notConfigured');
        this.$message.error(msg);
      } finally {
        svc._keyChecking = false;
      }
    },
    /** 搜索 Key 的查看流程与模型 Key 一致：非空时先过系统身份验证再显示。 */
    async onToggleSearchKeyVisible() {
      if (this.searchKey.checking) return;
      if (this.searchKey.visible) {
        this.searchKey.visible = false;
        return;
      }
      if (!String(this.ai.search.apiKey || '').trim()) {
        this.searchKey.visible = true;
        return;
      }
      if (!api.verifySystemAuth) {
        this.$message.error(t('auth.needElectron'));
        return;
      }
      const state = this.searchKey;
      const search = this.ai.search;
      const key = search.apiKey;
      const current = () => this.searchKey === state && this.ai.search === search && search.apiKey === key;
      state.checking = true;
      try {
        const r = unwrap(await api.verifySystemAuth(t('auth.viewKeyReason')));
        if (!current()) return;
        if (r && r.ok) {
          state.visible = true;
        } else {
          const code = (r && r.code) || '';
          let msg = t('auth.failed');
          if (/Canceled|UserCanceled/i.test(code)) msg = t('auth.canceled');
          else if (/NotConfigured/i.test(code)) msg = t('auth.notConfigured');
          else if (r && r.message) msg = r.message;
          this.$message.error(msg);
        }
      } catch (e) {
        if (!current()) return;
        const code = e.code || '';
        let msg = e.message || t('auth.failed');
        if (/Canceled|UserCanceled/i.test(code)) msg = t('auth.canceled');
        else if (/NotConfigured/i.test(code)) msg = t('auth.notConfigured');
        this.$message.error(msg);
      } finally {
        state.checking = false;
      }
    },
    /** 搜索测试：按当前所选服务商发一条真实查询，成功与否都用提示条给出。 */
    async testSearch() {
      if (this.searchTesting) return;
      if (!String(this.ai.search.apiKey || '').trim()) {
        this.$message.warning(t('settings.ai.searchTestNeedKey'));
        return;
      }
      const search = this.ai.search;
      const request = ++this._searchTestId;
      const current = () => this.ai.search === search && request === this._searchTestId;
      this.searchTesting = true;
      const started = Date.now();
      try {
        unwrap(await api.aiSearchTest({
          provider: this.ai.search.provider,
          baseUrl: String(this.ai.search.baseUrl || '').trim(),
          apiKey: String(this.ai.search.apiKey || ''),
          maxResults: Number(this.ai.search.maxResults) || AI_DEFAULTS.search.maxResults,
          freshness: this.ai.search.freshness,
          query: SEARCH_TEST_QUERIES[this.ai.search.provider] || 'hello world',
        }));
        if (current()) this.$message.success(t('settings.ai.testOk', { ms: Date.now() - started }));
      } catch (e) {
        if (current()) this.$message.error(this.aiErrorText(e));
      } finally {
        if (current()) this.searchTesting = false;
      }
    },
    /** 删除按钮的 hover 提示：popconfirm 的 reference 里包 tooltip 会互相抢触发，改用虚拟触发绑到按钮 DOM */
    setDelTipRef(svc, model, el) {
      const key = svc.id + '|' + model.id;
      const dom = el && el.$el ? el.$el : el;
      if (dom) this.delTipRefs[key] = dom;
      else delete this.delTipRefs[key];
    },
    /** 服务商删除按钮的 hover 提示，虚拟触发口径与模型行一致 */
    setSvcDelTipRef(svc, el) {
      const dom = el && el.$el ? el.$el : el;
      if (dom) this.svcDelTipRefs[svc.id] = dom;
      else delete this.svcDelTipRefs[svc.id];
    },
    removeService(i) {
      const [gone] = this.ai.services.splice(i, 1);
      if (!gone) return;
      delete this.draft[gone.id];
      delete this.manual[gone.id];
      this.newSvcIds.delete(gone.id);
      if (this.ai.defaultRef && this.ai.defaultRef.serviceId === gone.id) this.ai.defaultRef = null;
      if (this.picker.service && this.picker.service.id === gone.id) this.picker.visible = false;
      if (this.modelDlg.svcId === gone.id) this.modelDlg.visible = false;
    },
    isDefaultModel(svc, model) {
      const ref = this.ai.defaultRef;
      return !!(ref && ref.serviceId === svc.id && ref.modelId === model.id);
    },
    /** 默认只由模型行的星标切换，新增模型时不提供默认选项。 */
    toggleDefaultModel(svc, model) {
      this.ai.defaultRef = this.isDefaultModel(svc, model) ? null : { serviceId: svc.id, modelId: model.id };
    },
    openManual(svc) {
      if (!this.draft[svc.id]) this.draft[svc.id] = newModelDraft();
      this.manual[svc.id] = true;
    },
    closeManual(svc) {
      this.draft[svc.id] = newModelDraft();
      this.manual[svc.id] = false;
    },
    /** 编辑弹框里改的是副本，保存时才写回模型行。 */
    startModelEdit(svc, model) {
      this.modelDlg = {
        visible: true,
        svcId: svc.id,
        modelId: model.id,
        alias: model.alias || model.id,
        contextK: contextK(model.contextTokens, model.id),
        outputK: outputK(model.outputTokens),
        supportImages: model.supportImages !== false,
        thinkingLevel: model.thinkingLevel || 'default',
      };
    },
    /** 下拉选「默认」（0）时按模型 ID 预置窗口 / 输出留空自适应；别名留空回落模型 ID。 */
    saveModelEdit() {
      const dlg = this.modelDlg;
      const svc = this.ai.services.find((s) => s.id === dlg.svcId);
      const model = svc && svc.models.find((m) => m.id === dlg.modelId);
      if (!model) {
        dlg.visible = false;
        return;
      }
      model.alias = String(dlg.alias || '').trim() || model.id;
      model.contextTokens = toTokens(dlg.contextK, model.id);
      model.outputTokens = dlg.outputK > 0 ? dlg.outputK * K_UNIT : 0;
      model.supportImages = !!dlg.supportImages;
      model.thinkingLevel = dlg.thinkingLevel;
      dlg.visible = false;
    },
    /** 模型行的测试连接：跳过 /models 捷径，用该模型真实补全一次才算数。 */
    async testModel(svc, model) {
      if (model.testing) return;
      if (!api.aiTest) {
        this.$message.warning(t('msg.needElectron'));
        return;
      }
      if (!String(svc.baseUrl || '').trim() || !String(svc.apiKey || '').trim()) {
        this.$message.warning(t('settings.ai.testIncomplete'));
        return;
      }
      model.testing = true;
      try {
        const r = unwrap(await api.aiTest({ baseUrl: svc.baseUrl, apiType: svc.apiType, apiKey: svc.apiKey, model: model.id, requireModel: true }));
        this.$message.success(t('settings.ai.testOk', { ms: r.ms }));
      } catch (e) {
        this.$message.error(this.aiErrorText(e));
      } finally {
        model.testing = false;
      }
    },
    removeModel(svc, j) {
      const [gone] = svc.models.splice(j, 1);
      if (!gone) return;
      const ref = this.ai.defaultRef;
      if (ref && ref.serviceId === svc.id && ref.modelId === gone.id) this.ai.defaultRef = null;
    },
    addModel(svc) {
      const box = this.draft[svc.id] || newModelDraft();
      const id = String(box.id || '').trim();
      if (!MODEL_ID_RE.test(id)) {
        this.$message.warning(t('settings.ai.modelIdInvalid'));
        return;
      }
      if (svc.models.some((m) => m.id === id)) {
        this.$message.warning(t('settings.ai.modelExists'));
        return;
      }
      svc.models.push(newModel(id));
      this.closeManual(svc);
    },
    onModelDragStart(event, svc, j) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData(MODEL_DRAG_TYPE, svc.id + '#' + j);
      // 整行作为拖拽影像，只有柄可拖，输入框里的选区不受影响
      event.dataTransfer.setDragImage(event.currentTarget.parentNode, 12, 10);
      this.modelDrag = { svcId: svc.id, from: j, to: -1 };
    },
    onModelDragOver(event, svc, j) {
      const d = this.modelDrag;
      if (d.from < 0 || d.svcId !== svc.id || !this.isModelDragPayload(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      const rect = event.currentTarget.getBoundingClientRect();
      d.to = event.clientY - rect.top < rect.height / 2 ? j : j + 1;
    },
    onModelDrop(event, svc) {
      const d = this.modelDrag;
      if (d.from < 0 || d.to < 0 || d.svcId !== svc.id || !this.isModelDragPayload(event)) return;
      event.preventDefault();
      const target = d.to > d.from ? d.to - 1 : d.to;
      if (target !== d.from) {
        const list = svc.models;
        list.splice(target, 0, list.splice(d.from, 1)[0]);
      }
      this.endModelDrag();
    },
    endModelDrag() {
      this.modelDrag = { svcId: '', from: -1, to: -1 };
    },
    /** 落在被拖行自身或其原位相邻侧时不画插入线。 */
    modelDropEdge(svc, j) {
      const d = this.modelDrag;
      if (d.from < 0 || d.to < 0 || d.svcId !== svc.id) return '';
      if (d.to === j && j !== d.from) return 'before';
      if (d.to === j + 1 && j + 1 !== d.from) return 'after';
      return '';
    },
    isModelDragPayload(event) {
      const types = event.dataTransfer && event.dataTransfer.types;
      return !!types && Array.from(types).includes(MODEL_DRAG_TYPE);
    },
    /** 点「模型」旁的加号：拉服务商的 /models，勾选后按行写别名。 */
    async openModelPicker(svc) {
      if (!api.aiModels) {
        this.$message.warning(t('msg.needElectron'));
        return;
      }
      if (!String(svc.baseUrl || '').trim() || !String(svc.apiKey || '').trim()) {
        this.$message.warning(t('settings.ai.testIncomplete'));
        return;
      }
      const existing = new Set((svc.models || []).map((m) => m.id));
      svc.picking = true;
      this.picker = { visible: true, service: svc, loading: true, error: '', filter: '', rows: [] };
      const picker = this.picker;
      try {
        const r = unwrap(await api.aiModels({ baseUrl: svc.baseUrl, apiType: svc.apiType, apiKey: svc.apiKey }));
        // 网关回什么 ID 都有可能：含空格或超长的 ID 主进程收不下，别让用户勾一个存不进去的
        if (this.picker !== picker || !picker.visible) return;
        picker.rows = (r.models || [])
          .filter((id) => MODEL_ID_RE.test(String(id)))
          .map((id) => ({ id, added: existing.has(id), picked: false }));
      } catch (e) {
        if (this.picker === picker && picker.visible) picker.error = this.aiErrorText(e);
      } finally {
        picker.loading = false;
        svc.picking = false;
      }
    },
    confirmPick() {
      const svc = this.picker.service;
      if (!svc) return;
      const chosen = this.picker.rows.filter((r) => r.picked && !r.added);
      if (!chosen.length) {
        this.$message.warning(t('settings.ai.pickNone'));
        return;
      }
      for (const row of chosen) {
        if (svc.models.some((m) => m.id === row.id)) continue;
        svc.models.push(newModel(row.id));
      }
      this.picker.visible = false;
    },
    async testService(svc) {
      if (!api.aiTest) {
        this.$message.warning(t('msg.needElectron'));
        return;
      }
      if (!String(svc.baseUrl || '').trim() || !String(svc.apiKey || '').trim()) {
        this.$message.warning(t('settings.ai.testIncomplete'));
        return;
      }
      svc.testing = true;
      try {
        const r = unwrap(await api.aiTest({ baseUrl: svc.baseUrl, apiType: svc.apiType, apiKey: svc.apiKey, model: svc.models[0] ? svc.models[0].id : '' }));
        this.$message.success(t('settings.ai.testOk', { ms: r.ms }));
      } catch (e) {
        this.$message.error(this.aiErrorText(e));
      } finally {
        svc.testing = false;
      }
    },
    /** 主进程错误码优先翻成产品文案，没有对应译文时回退原始 message。 */
    aiErrorText(e) {
      const key = 'err.' + (e && e.code ? e.code : '');
      const mapped = e && e.code ? t(key) : '';
      return (mapped && mapped !== key ? mapped : (e && e.message)) || t('settings.ai.testFail');
    },
    payload() {
      const temp = Number(this.ai.temperature);
      const services = this.ai.services.filter((svc) => !isEmptyService(svc)).map(cleanService);
      const ref = this.ai.defaultRef;
      // 默认模型必须指向仍然存在的模型，删掉服务商后留下的悬空引用在这里断掉
      const refOk = !!(ref && services.some((sv) => sv.id === ref.serviceId && sv.models.some((m) => m.id === ref.modelId)));
      return {
        // 「启用助手」开关已取消：助手恒可用，是否真正生效只取决于是否配置了模型
        enabled: true,
        permission: this.ai.permission,
        permissionRules: this.ai.permissionRules,
        readScreen: !!this.ai.readScreen,
        commandTimeoutSec: Number(this.ai.commandTimeoutSec) || AI_DEFAULTS.commandTimeoutSec,
        maxTurns: Number(this.ai.maxTurns) || AI_DEFAULTS.maxTurns,
        temperature: Number.isFinite(temp) ? temp : AI_DEFAULTS.temperature,
        compaction: { ...this.ai.compaction },
        services,
        defaultRef: refOk ? { serviceId: ref.serviceId, modelId: ref.modelId } : null,
        search: {
          enabled: !!this.ai.search.enabled,
          provider: this.ai.search.provider,
          baseUrl: String(this.ai.search.baseUrl || '').trim(),
          apiKey: String(this.ai.search.apiKey || ''),
          maxResults: Number(this.ai.search.maxResults) || AI_DEFAULTS.search.maxResults,
          freshness: AI_SEARCH_FRESHNESS.some((f) => f.id === this.ai.search.freshness) ? this.ai.search.freshness : AI_DEFAULTS.search.freshness,
        },
      };
    },
    /** 切换搜索服务商就清掉自填地址：自建代理只对配置时的那家有意义，残留会指向错误的端点。 */
    onSearchProviderChange() {
      this._searchTestId++;
      this.searchTesting = false;
      this.ai.search.baseUrl = '';
    },
    /** 保存前收尾：开着的模型编辑弹框一并提交（原行内编辑也是点保存即生效），手输框残留的 ID 必须先生效或清空。 */
    commitPending() {
      if (this.modelDlg.visible) this.saveModelEdit();
      const stale = this.ai.services.some((svc) => {
        const box = this.draft[svc.id];
        return !!(box && String(box.id || '').trim());
      });
      if (stale) this.$message.warning(t('settings.ai.pendingModel'));
      return !stale;
    },
    /** 主进程 normalize 会整条丢掉没有 http(s) 前缀的服务，连带它下面的模型一起消失；
     *  不前端拦一下，用户看到的是「保存成功」，重开设置却发现服务没了。 */
    checkServices() {
      let bad = null;
      for (const svc of this.ai.services) {
        const ok = isEmptyService(svc) || /^https?:\/\//i.test(String(svc.baseUrl || '').trim());
        if (!ok && !bad) bad = svc;
        svc._bad = !ok;
      }
      if (!bad) return true;
      const name = String(bad.name || '').trim();
      this.$message.error(name
        ? t('settings.ai.baseUrlInvalid', { name })
        : t('settings.ai.baseUrlMissing', { name: t('settings.ai.serviceUnnamed') }));
      return false;
    },
    /** 清掉本次留下的临时状态：这些都是「点了但没保存」的东西，重开弹窗时不能带进来。 */
    reset() {
      this._permissionRequestId++;
      this._searchTestId++;
      this.rulesOpen = false;
      this.modelDrag = { svcId: '', from: -1, to: -1 };
      this.searchKey = { visible: false, checking: false };
      this.searchTesting = false;
      this.picker = emptyPicker();
      this.modelDlg = emptyModelDlg();
      // 悬停提示挂在按钮 DOM 上，弹窗重建后旧节点已经没用了
      for (const k of Object.keys(this.delTipRefs)) delete this.delTipRefs[k];
      for (const k of Object.keys(this.svcDelTipRefs)) delete this.svcDelTipRefs[k];
    },
  },
};
</script>

<style scoped>
/* Element Plus 的 radio-group 是 inline-flex，竖排要在容器上改方向；radio 自带 32px 行高 */
.el-radio-group { display: inline-flex; flex-direction: column; align-items: flex-start; }
.el-radio-group .el-radio { margin-right: 0; }
.el-radio-group .el-radio .el-icon { color: var(--text-3); cursor: help; }
.el-radio-group .el-radio .el-icon:hover { color: var(--accent); }
/* 需要横排的单选组：命令审批级别，窄窗口下也不折行 */
.el-radio-group.radio-row { display: flex; flex-direction: row; flex-wrap: nowrap; align-items: center; gap: 20px; }
.el-radio-group.radio-row .el-radio { margin-right: 0; white-space: nowrap; }
.mono { font-family: var(--font-mono); }
/* 审批规则入口：只展示摘要，规则的新增、编辑与删除都在弹窗里维护 */
.rules-entry {
  width: 100%;
  min-width: 0;
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--border) 85%, transparent);
  border-radius: var(--r-panel);
  background: var(--bg-elevated);
  box-shadow: var(--shadow-1);
}
.rules-entry-top { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; min-width: 0; }
.rules-entry-title { font-size: calc(13px * var(--fs-scale)); color: var(--text); white-space: nowrap; }
.rules-entry-stats { font-size: calc(12px * var(--fs-scale)); color: var(--text-2); white-space: nowrap; }
.rules-entry-stats .is-allow { color: var(--accent); }
.rules-entry-stats .is-deny { color: var(--danger); }
.rules-dirty {
  padding: 0 7px;
  border: 1px solid color-mix(in srgb, var(--warning) 35%, transparent);
  border-radius: var(--r-pill);
  background: color-mix(in srgb, var(--warning) 12%, transparent);
  color: var(--warning);
  font-size: calc(11px * var(--fs-scale));
  line-height: 18px;
  white-space: nowrap;
}
.rules-manage {
  margin-left: auto;
  flex: none;
  width: 20px;
  height: 20px;
  padding: 0;
  font-size: calc(15px * var(--fs-scale));
  color: var(--text-3);
}
.rules-manage :deep(.el-icon) { font-size: calc(15px * var(--fs-scale)); }
.rules-manage:hover { color: var(--accent); }
.svc-list { display: flex; flex-direction: column; gap: 10px; width: 100%; min-width: 0; }
/* 卡片要撑满整列，末尾的「添加服务商」按钮只按内容宽 */
.svc-list > .el-button { align-self: flex-start; }
.svc-card {
  background: var(--bg-elevated);
  border: 1px solid color-mix(in srgb, var(--border) 85%, transparent);
  border-radius: var(--r-panel);
  box-shadow: var(--shadow-1);
  padding: 10px 12px;
}
.svc-card.is-bad { border-color: color-mix(in srgb, var(--danger) 55%, var(--border)); }
.svc-top { display: flex; align-items: center; gap: 8px; margin-bottom: 9px; }
.svc-name { max-width: 150px; flex: none; }
.svc-ops { margin-left: auto; display: flex; align-items: center; flex: none; gap: 6px; }
/* 服务商操作图标与模型行同一口径：固定 20px、hover 提亮，删除 hover 走危险色 */
.svc-op { width: 20px; height: 20px; margin: 0; padding: 0; font-size: calc(15px * var(--fs-scale)); color: var(--text-3); }
.svc-op :deep(.el-icon) { font-size: calc(15px * var(--fs-scale)); }
.svc-op:hover { color: var(--accent); }
.svc-op.svc-del:hover { color: var(--danger); }
.svc-count { margin-bottom: 9px; width: 150px; }
.svc-count .el-input-number { width: 100%; }
/* el-button 的 type="text" 在 Element Plus 3.0 移除，按官方说明改用 link 属性（配 type 指定主题色）。
   link 默认高度自适应、上下左右内边距 2px，与旧 text 按钮（32px 行高、左右无内边距）不同，
   这里补回旧尺寸，免得这一屏的操作按钮换行、错位。 */
.el-button.is-link {
  height: 32px;
  padding: 8px 0;
  --el-button-hover-link-text-color: var(--el-color-primary-light-3);
}
.svc-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px 12px; }
.svc-grid-provider { grid-template-columns: minmax(150px, 1fr) 1.4fr 1.4fr; }
.svc-field { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.svc-field > span { font-size: calc(11px * var(--fs-scale)); color: var(--text-3); }
.svc-models { margin-top: 10px; padding-top: 8px; border-top: 1px dashed color-mix(in srgb, var(--border) 75%, transparent); }
.svc-models-head { display: flex; align-items: center; gap: 6px; font-size: calc(11px * var(--fs-scale)); color: var(--text-3); margin-bottom: 2px; }
.svc-models-head .el-button.head-plus { padding: 0; height: 18px; font-size: calc(13px * var(--fs-scale)); color: var(--accent); }
/* 模型行列宽：拖拽柄 / ID / 别名 / 操作 */
.model-cols,
.model-row {
  display: grid;
  grid-template-columns: 14px minmax(0, 1.5fr) minmax(0, 1fr) 118px;
  align-items: center;
  gap: 8px;
  font-size: calc(12px * var(--fs-scale));
}
.model-cols { padding: 0 0 5px; border-bottom: 1px solid var(--border); font-size: calc(11px * var(--fs-scale)); letter-spacing: 0.4px; color: var(--text-3); }
.model-row { position: relative; padding: 3px 0; }
.model-handle { cursor: grab; font-size: calc(12px * var(--fs-scale)); color: var(--text-3); }
.model-handle:hover { color: var(--accent); }
.model-handle:active { cursor: grabbing; }
.model-row.is-dragging { opacity: 0.5; }
.model-row.drop-before::before,
.model-row.drop-after::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  height: 2px;
  border-radius: 1px;
  background: var(--accent);
  pointer-events: none;
}
.model-row.drop-before::before { top: 0; }
.model-row.drop-after::after { bottom: 0; }
.model-id { color: var(--text); font-family: var(--font-mono); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.model-alias { color: var(--text-2); font-size: calc(12px * var(--fs-scale)); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* 操作按钮组和表头从同一列起点开始 */
.model-ops { display: flex; align-items: center; min-width: 0; }
.model-op { width: 20px; height: 20px; margin: 0; padding: 0; font-size: calc(15px * var(--fs-scale)); color: var(--text-3); }
.model-op + .model-op { margin-left: 8px; }
.model-op :deep(.el-icon) { font-size: calc(15px * var(--fs-scale)); }
.model-star.on { color: var(--warning); }
/* hover 规则要压过 .model-op 的基础色，统一提亮；删除用警示色提示不可逆 */
.model-op:hover, .model-star:hover { color: var(--accent); }
.model-star.on, .model-star.on:hover { color: var(--warning); }
.model-op.model-del:hover { color: var(--danger); }
.model-empty { font-size: calc(12px * var(--fs-scale)); color: var(--text-3); padding: 2px 0 4px; }
.model-add { margin-top: 4px; }
/* 手动添加行：对号/叉号做成圆形图标并紧跟输入框，不甩到最右的操作列 */
.model-add-box { display: flex; align-items: center; gap: 6px; min-width: 0; }
.model-add-box .el-input { flex: 1 1 auto; min-width: 0; }
.model-round {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 1px solid currentColor;
  border-radius: 50%;
  background: transparent;
  font-size: calc(13px * var(--fs-scale));
}
.model-round :deep(.el-icon) { font-size: calc(13px * var(--fs-scale)); }
.model-round.is-ok { color: var(--success); }
.model-round.is-no { color: var(--danger); }
.model-round.is-ok:hover { background: color-mix(in srgb, var(--success) 16%, transparent); }
.model-round.is-no:hover { background: color-mix(in srgb, var(--danger) 16%, transparent); }
/* 三种状态共用固定高度：加载时不会只有一行、结果回来也不会突然撑开弹窗 */
.pick-stage { height: 320px; display: flex; flex-direction: column; }
.pick-head { margin-bottom: 8px; }
.pick-list { flex: 1; min-height: 0; overflow-y: auto; }
.pick-list::-webkit-scrollbar { width: 6px; }
.pick-list::-webkit-scrollbar-thumb { background: var(--border); border-radius: 3px; }
.pick-list::-webkit-scrollbar-thumb:hover { background: var(--text-3); }
.pick-list::-webkit-scrollbar-track { background: transparent; }
/* 与模型列表同一套观感：勾选框 / 模型 ID */
.pick-row {
  display: grid;
  grid-template-columns: 18px minmax(0, 1fr);
  align-items: center;
  gap: 8px;
  font-size: calc(12px * var(--fs-scale));
  padding: 3px 0;
}
/* 列头与模型列表的 .model-cols 保持同一外观：只有一条下边框，不铺底色 */
.pick-row.is-head {
  padding: 0 0 5px;
  border-bottom: 1px solid var(--border);
  font-size: calc(11px * var(--fs-scale));
  letter-spacing: 0.4px;
  color: var(--text-3);
}
.pick-row.added { opacity: 0.55; }
.pick-row :deep(.el-checkbox) { margin-right: 0; }
.pick-cell { display: flex; align-items: center; gap: 8px; min-width: 0; }
.pick-id { color: var(--text); font-family: var(--font-mono); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pick-added { font-size: calc(11px * var(--fs-scale)); color: var(--text-3); flex: none; }
.pick-state { font-size: calc(12px * var(--fs-scale)); color: var(--text-3); padding: 10px 0; }
.pick-state.bad { color: var(--danger); }
.pick-stage > .pick-state { flex: 1; display: flex; align-items: center; justify-content: center; gap: 8px; }
.pick-state.is-loading-state .el-icon { font-size: calc(18px * var(--fs-scale)); }
/* 编辑模型弹框：窄标签 + 控件的表单节奏，与设置页字段一致 */
.mdlg-field { display: flex; align-items: center; gap: 10px; margin-bottom: 10px; }
.mdlg-field > span { flex: none; width: 72px; font-size: calc(12px * var(--fs-scale)); color: var(--text-2); }
.mdlg-section {
  display: flex; align-items: center; gap: 5px;
  margin: 14px 0 8px; font-size: calc(12px * var(--fs-scale)); font-weight: 600; color: var(--text);
}
.mdlg-ctx-row { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; }
.mdlg-ctx-label { flex: none; width: 72px; font-size: calc(12px * var(--fs-scale)); color: var(--text-2); }
.mdlg-ctx-row .mdlg-select { width: 190px; }
.mdlg-tip { margin: 2px 0 0; font-size: calc(11px * var(--fs-scale)); color: var(--text-3); line-height: 1.6; }
/* 通用 radio-group 是竖排且 margin-right:0，这里提高特异性让两项横排并留出间距 */
.el-radio-group.mdlg-radio-row { display: inline-flex; flex-direction: row; align-items: center; gap: 24px; }
.el-radio-group.mdlg-radio-row .el-radio { margin-right: 0; }
.svc-key-reveal {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 34px;
  height: 100%;
  padding: 0 6px;
  border: none;
  background: transparent;
  color: var(--text-2);
  cursor: pointer;
}
.svc-key-reveal:hover:not(:disabled) {
  color: var(--accent);
}
.svc-key-reveal:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
</style>
