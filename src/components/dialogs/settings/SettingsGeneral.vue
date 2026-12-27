<template>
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

  <slot />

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
  <el-form-item v-if="network.proxyMode === 'system'" :label="$t('settings.proxySystemCurrent')">
    <span class="proxy-note mono">{{ systemProxy === null ? '—' : systemProxy || $t('settings.proxySystemNone') }}</span>
  </el-form-item>
  <el-form-item v-if="network.proxyMode === 'system'" :label="$t('settings.proxyBypass')">
    <span class="proxy-note mono">{{ $t('settings.proxyBypassSystem') }}</span>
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
  <el-form-item>
    <template #label>
      {{ $t('settings.sshDefaultTerminal') }}
      <el-tooltip :content="$t('settings.sshDefaultTip')" placement="top">
        <el-icon><InfoFilled /></el-icon>
      </el-tooltip>
    </template>
    <el-switch
      :model-value="sshDefault"
      :disabled="!sshDefaultAvailable || sshDefaultBusy"
      @update:model-value="setSshDefault"
    />
  </el-form-item>
</template>

<script>
import { api, unwrap, connectionErrorMessage } from '@/src/store';
import { t } from '@/src/i18n';
import { LOG_TOTAL_MIN_MB, LOG_TOTAL_MAX_MB } from '@/src/constants';

const PROXY_REFRESH_MS = 5000;

export default {
  name: 'SettingsGeneral',
  props: {
    autoLaunch: { type: Boolean, default: false },
    autoUpdateCheck: { type: Boolean, default: true },
    lang: { type: String, default: 'zh' },
    closeAction: { type: String, default: 'ask' },
    logTotalMb: { type: Number, default: null },
    active: { type: Boolean, default: false },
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
      systemProxy: null,
      testing: false,
      sshDefault: false,
      sshDefaultAvailable: false,
      sshDefaultBusy: false,
    };
  },
  computed: {
    showSystemProxy() {
      return this.active && this.network.proxyMode === 'system';
    },
  },
  watch: {
    network: {
      deep: true,
      handler() { this.invalidateProxyTest(); },
    },
    active(value) {
      if (!value) this.invalidateProxyTest();
      else this.loadSshDefault();
    },
    showSystemProxy(show) {
      this.stopProxyRefresh();
      this.systemProxy = null;
      if (show) this.startProxyRefresh();
    },
  },
  created() {
    // 模板里引用的静态界限值：普通实例字段，不需要 Vue 观测
    this.LOG_TOTAL_MIN_MB = LOG_TOTAL_MIN_MB;
    this.LOG_TOTAL_MAX_MB = LOG_TOTAL_MAX_MB;
    this._proxyRefresh = null;
    this._proxyTimer = null;
    this._proxyTestId = 0;
    this._disposed = false;
    if (this.showSystemProxy) this.startProxyRefresh();
    this.loadSshDefault();
    if (typeof window !== 'undefined') window.addEventListener('focus', this.loadSshDefault);
  },
  beforeUnmount() {
    this._disposed = true;
    if (typeof window !== 'undefined') window.removeEventListener('focus', this.loadSshDefault);
    this.invalidateProxyTest();
    this.stopProxyRefresh();
  },
  methods: {
    async loadSshDefault() {
      if (this._disposed || !api.sshDefaultStatus || this.sshDefaultBusy) return;
      try {
        const r = unwrap(await api.sshDefaultStatus());
        if (this._disposed) return;
        this.sshDefaultAvailable = !!r?.available;
        this.sshDefault = !!r?.enabled;
      } catch (_) {
        if (!this._disposed) this.sshDefaultAvailable = false;
      }
    },
    async setSshDefault(value) {
      if (this._disposed || !api.setSshDefault || this.sshDefaultBusy) return;
      this.sshDefaultBusy = true;
      try {
        const r = unwrap(await api.setSshDefault(!!value));
        if (this._disposed) return;
        this.sshDefault = !!r?.enabled;
      } catch (error) {
        if (!this._disposed) this.$message.error(connectionErrorMessage(error));
        await this.loadSshDefault();
      } finally {
        this.sshDefaultBusy = false;
      }
    },
    patch(part) {
      this.$emit('update:network', { ...this.network, ...part });
    },
    onMode(v) {
      this.patch({ proxyMode: v });
    },
    startProxyRefresh() {
      if (!api.proxyStatus) return;
      this._proxyRefresh = new AbortController();
      this.loadSystemProxy(this._proxyRefresh.signal);
    },
    stopProxyRefresh() {
      this._proxyRefresh?.abort();
      this._proxyRefresh = null;
      clearTimeout(this._proxyTimer);
    },
    async loadSystemProxy(signal) {
      let system = null;
      try {
        const r = unwrap(await api.proxyStatus());
        system = r?.system ?? null;
      } catch (_) { /* 查询失败时显示未知，下一次刷新重试。 */ }
      if (signal.aborted) return;
      this.systemProxy = system;
      this._proxyTimer = setTimeout(() => this.loadSystemProxy(signal), PROXY_REFRESH_MS);
    },
    invalidateProxyTest() {
      this._proxyTestId += 1;
      this.testing = false;
    },
    async test() {
      if (!api.proxyTest || this._disposed || this.active === false || this.testing) return;
      const requestId = ++this._proxyTestId;
      const network = this.network;
      const config = { ...network };
      const current = () => requestId === this._proxyTestId && !this._disposed && this.active !== false
        && network === this.network && Object.keys(config).every((key) => network[key] === config[key]);
      this.testing = true;
      try {
        const r = unwrap(await api.proxyTest(config));
        if (!current()) return;
        if (r?.ok && r.reachable) this.$message.success(t('settings.proxyTestOk', { status: r.status }));
        else this.$message.error(t('settings.proxyTestFail', { msg: r?.message || r?.code || (r?.status ? `HTTP ${r.status}` : '') }));
      } catch (e) {
        if (!current()) return;
        this.$message.error(t('settings.proxyTestFail', { msg: e.message || '' }));
      } finally {
        if (requestId === this._proxyTestId) this.testing = false;
      }
    },
  },
};
</script>

<style scoped src="@/src/components/dialogs/settings/themePicks.css"></style>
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
