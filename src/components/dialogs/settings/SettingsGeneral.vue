<template>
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
import { LOG_TOTAL_MIN_MB, LOG_TOTAL_MAX_MB } from '../../../constants';

export default {
  name: 'SettingsGeneral',
  props: {
    autoLaunch: { type: Boolean, default: false },
    autoUpdateCheck: { type: Boolean, default: true },
    lang: { type: String, default: 'zh' },
    closeAction: { type: String, default: 'ask' },
    logTotalMb: { type: Number, default: null },
  },
  emits: [
    'update:auto-launch',
    'update:auto-update-check',
    'lang-change',
    'update:close-action',
    'update:log-total-mb',
  ],
  created() {
    // 模板里引用的静态界限值：普通实例字段，不需要 Vue 观测
    this.LOG_TOTAL_MIN_MB = LOG_TOTAL_MIN_MB;
    this.LOG_TOTAL_MAX_MB = LOG_TOTAL_MAX_MB;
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
</style>
