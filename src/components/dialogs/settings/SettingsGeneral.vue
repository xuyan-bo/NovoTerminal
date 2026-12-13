<template>
  <div class="set-group-title">{{ $t('settings.groupStartup') }}</div>
  <el-form-item :label="$t('settings.autoLaunch')">
    <el-switch
      :model-value="autoLaunch"
      @update:model-value="$emit('update:auto-launch', $event)"
    />
  </el-form-item>
  <el-form-item :label="$t('settings.autoUpdateCheck')">
    <el-switch
      :model-value="autoUpdateCheck"
      @update:model-value="$emit('update:auto-update-check', $event)"
    />
  </el-form-item>

  <div class="set-group-title">{{ $t('settings.groupLanguage') }}</div>
  <el-form-item :label="$t('settings.lang')" prop="lang">
    <div class="theme-picks">
      <button
        type="button"
        class="theme-pick"
        :class="{ on: lang === 'zh' }"
        @click="$emit('lang-change', 'zh')"
      >中文</button>
      <button
        type="button"
        class="theme-pick"
        :class="{ on: lang === 'en' }"
        @click="$emit('lang-change', 'en')"
      >English</button>
    </div>
  </el-form-item>
  <el-form-item :label="$t('settings.closeAction')">
    <el-radio-group
      :model-value="closeAction"
      class="radio-row"
      @update:model-value="$emit('update:close-action', $event)"
    >
      <el-radio value="ask">{{ $t('settings.closeActionAsk') }}</el-radio>
      <el-radio value="minimize">{{ $t('settings.closeActionMin') }}</el-radio>
      <el-radio value="quit">{{ $t('settings.closeActionQuit') }}</el-radio>
    </el-radio-group>
  </el-form-item>

  <div class="set-group-title">{{ $t('settings.groupNetwork') }}</div>
  <el-form-item>
    <template #label>
      {{ $t('settings.proxyMode') }}
      <el-tooltip :content="$t('settings.proxyModeTip')" placement="top">
        <el-icon><InfoFilled /></el-icon>
      </el-tooltip>
    </template>
    <el-select :model-value="network.proxyMode" class="proxy-mode" @update:model-value="onMode">
      <el-option value="none" :label="$t('settings.proxyNone')" />
      <el-option value="system" :label="$t('settings.proxySystem')" />
      <el-option value="manual" :label="$t('settings.proxyManual')" />
    </el-select>
  </el-form-item>
  <!-- 系统档只读展示：让用户一眼确认梯子到底有没有被认到，而不是猜 -->
  <el-form-item v-if="network.proxyMode === 'system'" :label="$t('settings.proxySystemCurrent')">
    <span class="proxy-note mono">{{ systemProxy || $t('settings.proxySystemNone') }}</span>
  </el-form-item>
  <el-form-item v-if="network.proxyMode === 'system'" :label="$t('settings.proxyBypass')">
    <span class="proxy-note mono">{{ $t('settings.proxyBypassBuiltin') }}</span>
  </el-form-item>
  <template v-if="network.proxyMode === 'manual'">
    <el-form-item :label="$t('settings.proxyUrl')" prop="network.proxyUrl">
      <el-input
        :model-value="network.proxyUrl"
        clearable
        @update:model-value="patch({ proxyUrl: $event })"
      />
    </el-form-item>
    <el-form-item :label="$t('settings.proxyBypass')">
      <el-input
        :model-value="network.proxyBypass"
        :placeholder="$t('settings.proxyBypassPh')"
        clearable
        @update:model-value="patch({ proxyBypass: $event })"
      />
    </el-form-item>
    <el-form-item>
      <el-button :loading="testing" @click="test">{{ $t('settings.proxyTest') }}</el-button>
    </el-form-item>
  </template>

  <div class="set-group-title">{{ $t('settings.groupLog') }}</div>
  <el-form-item>
    <template #label>
      {{ $t('settings.logTotal') }}
      <el-tooltip :content="$t('settings.logTotalTip')" placement="top">
        <el-icon><InfoFilled /></el-icon>
      </el-tooltip>
    </template>
    <el-input-number
      :model-value="logTotalMb"
      :min="LOG_TOTAL_MIN_MB"
      :max="LOG_TOTAL_MAX_MB"
      :step="5"
      controls-position="right"
      @update:model-value="$emit('update:log-total-mb', $event)"
    />
  </el-form-item>
</template>

<script>
import { api, unwrap } from '../../../store';
import { t } from '../../../i18n';
import { LOG_TOTAL_MIN_MB, LOG_TOTAL_MAX_MB } from '../../../constants';

export default {
  name: 'SettingsGeneral',
  props: {
    autoLaunch: { type: Boolean, default: false },
    autoUpdateCheck: { type: Boolean, default: true },
    lang: { type: String, default: 'zh' },
    closeAction: { type: String, default: 'ask' },
    logTotalMb: { type: Number, default: null },
    /** 网络代理草稿：{ proxyMode, proxyUrl, proxyBypass }，保存由容器统一提交 */
    network: {
      type: Object,
      default: () => ({ proxyMode: 'system', proxyUrl: '', proxyBypass: '' }),
    },
  },
  emits: [
    'update:auto-launch',
    'update:auto-update-check',
    'lang-change',
    'update:close-action',
    'update:log-total-mb',
    'update:network',
  ],
  data() {
    return {
      /** 系统档解析出来的代理地址；空串表示直连（或读不到） */
      systemProxy: '',
      testing: false,
    };
  },
  watch: {
    'network.proxyMode': {
      immediate: true,
      handler(v) {
        if (v === 'system') this.loadSystemProxy();
      },
    },
  },
  created() {
    // 模板里引用的静态界限值：普通实例字段，不需要 Vue 观测
    this.LOG_TOTAL_MIN_MB = LOG_TOTAL_MIN_MB;
    this.LOG_TOTAL_MAX_MB = LOG_TOTAL_MAX_MB;
  },
  methods: {
    patch(part) {
      this.$emit('update:network', { ...this.network, ...part });
    },
    onMode(v) {
      this.patch({ proxyMode: v });
    },
    async loadSystemProxy() {
      if (!api.proxyStatus) return;
      try {
        const r = unwrap(await api.proxyStatus());
        this.systemProxy = (r && r.system) || '';
      } catch (_) {
        this.systemProxy = '';
      }
    },
    async test() {
      if (!api.proxyTest) return;
      this.testing = true;
      try {
        const r = unwrap(await api.proxyTest(this.network));
        if (r && r.ok) this.$message.success(t('settings.proxyTestOk', { status: r.status }));
        else this.$message.error(t('settings.proxyTestFail', { msg: (r && r.message) || r.code || '' }));
      } catch (e) {
        this.$message.error(t('settings.proxyTestFail', { msg: e.message || '' }));
      } finally {
        this.testing = false;
      }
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
/* 需要横排的单选组：关闭行为，窄窗口下也不折行 */
.el-radio-group.radio-row { display: flex; flex-direction: row; flex-wrap: nowrap; align-items: center; gap: 20px; }
.el-radio-group.radio-row .el-radio { margin-right: 0; white-space: nowrap; }
/* 分区标题 .set-group-title 定义在全局样式里，设置弹窗与这里共用 */
.proxy-mode { width: 220px; }
.proxy-note { font-size: calc(12px * var(--fs-scale)); color: var(--text-3); }
</style>
