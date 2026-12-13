<template>
  <el-dialog
    v-model="visible"
    width="520px"
    top="10vh"
    append-to-body
    :close-on-click-modal="false"
  >
    <template #header>
      <div class="dlg-head">
        <svg-icon name="palette" :size="16" class="dlg-icon" />
        <span>{{ $t('theme.title') }}</span>
      </div>
    </template>

    <div class="theme-sec-title">{{ $t('theme.textColors') }}</div>
    <div v-for="row in basicRows" :key="row.key" class="theme-row">
      <span class="theme-row-label">{{ row.label }}</span>
      <el-color-picker v-model="form[row.key]" :predefine="predefine" />
      <span class="theme-row-hex">{{ form[row.key] }}</span>
    </div>

    <div class="theme-sec-title">{{ $t('theme.ansiColors') }}</div>
    <div class="ansi-grid">
      <div
        v-for="(c, i) in form.ansi"
        :key="i"
        class="ansi-cell"
        :title="'ANSI ' + i + ' · ' + c"
      >
        <el-color-picker v-model="form.ansi[i]" size="small" :predefine="predefine" />
        <span class="ansi-idx">{{ i }}</span>
      </div>
    </div>

    <div class="theme-sec-title">{{ $t('theme.preview') }}</div>
    <div class="theme-preview" :style="previewStyle">
      <div class="preview-normal">{{ $t('theme.previewNormal') }}</div>
      <div class="preview-ansi">
        <span
          v-for="(c, i) in form.ansi"
          :key="i"
          class="preview-swatch"
          :style="{ background: c }"
        ></span>
      </div>
    </div>

    <template #footer>
      <el-button @click="reset">{{ $t('theme.reset') }}</el-button>
      <el-button @click="visible = false">{{ $t('settings.cancel') }}</el-button>
      <el-button type="primary" @click="confirm">{{ $t('settings.save') }}</el-button>
    </template>
  </el-dialog>
</template>

<script>
import { store } from '../../store';
import { resolveSshTheme } from '../../constants';
import { t } from '../../i18n';

const PRE = [
  '#000000', '#0f1419', '#1e1e1e', '#282c34', '#c0c0c0', '#d7dde8', '#ffffff',
];

/** 终端配色编辑器：只负责编辑并回传颜色，不落盘（由设置页统一保存） */
export default {
  name: 'TerminalThemeDialog',
  props: {
    modelValue: { type: Boolean, default: false },
    /** 打开时的初值，结构同 resolveSshTheme：background / foreground / cursor / ansi[16] */
    colors: { type: Object, default: null },
  },
  emits: ['update:modelValue', 'save'],
  data() {
    return {
      form: resolveSshTheme(null),
      predefine: PRE,
    };
  },
  computed: {
    visible: {
      get() {
        return this.modelValue;
      },
      set(v) {
        this.$emit('update:modelValue', v);
      },
    },
    basicRows() {
      // 标签按当前语言求值，切换语言后跟着变
      void store.localeTick;
      return [
        { key: 'foreground', label: t('theme.normal') },
        { key: 'background', label: t('theme.background') },
        { key: 'cursor', label: t('theme.cursor') },
      ];
    },
    previewStyle() {
      return {
        background: this.form.background,
        color: this.form.foreground,
        borderColor: 'rgba(128,128,128,0.3)',
      };
    },
  },
  watch: {
    modelValue(v) {
      // 每次打开都按传入的配色重建，避免残留上一次编辑的临时值
      if (v) this.form = resolveSshTheme(this.colors);
    },
  },
  methods: {
    reset() {
      this.form = resolveSshTheme(null);
    },
    confirm() {
      this.$emit('save', resolveSshTheme(JSON.parse(JSON.stringify(this.form))));
      this.visible = false;
    },
  },
};
</script>

<style scoped>
.theme-sec-title {
  font-size: calc(12px * var(--fs-scale));
  color: var(--text-3, #6b7789);
  margin: 10px 0 8px;
  padding-bottom: 4px;
  border-bottom: 1px solid color-mix(in srgb, var(--border, #2a3544) 70%, transparent);
}
.theme-row {
  display: flex;
  align-items: center;
  gap: 12px;
  margin: 8px 0;
}
.theme-row-label {
  width: 100px;
  font-size: calc(13px * var(--fs-scale));
  color: var(--text, #d7dde8);
}
.theme-row-hex {
  font-family: var(--font-mono);
  font-size: calc(12px * var(--fs-scale));
  color: var(--text-3, #6b7789);
  font-variant-numeric: tabular-nums;
}
.ansi-grid {
  display: grid;
  grid-template-columns: repeat(8, 1fr);
  gap: 8px;
}
.ansi-cell {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
}
.ansi-idx {
  font-family: var(--font-mono);
  font-size: calc(10px * var(--fs-scale));
  color: var(--text-3, #6b7789);
}
.theme-preview {
  border: 1px solid color-mix(in srgb, var(--border-strong, #343d49) 85%, transparent);
  border-radius: var(--r-panel);
  box-shadow: var(--shadow-2);
  padding: 10px 12px;
  font-family: var(--font-mono);
  font-size: calc(13px * var(--fs-scale));
  line-height: 1.6;
}
.preview-normal {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.preview-ansi {
  display: flex;
  gap: 6px;
  margin-top: 8px;
}
.preview-swatch {
  flex: 1;
  height: 14px;
  border-radius: 2px;
}
</style>
