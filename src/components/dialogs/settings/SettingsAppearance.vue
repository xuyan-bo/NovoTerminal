<template>
  <el-form-item :label="$t('settings.theme')" prop="theme">
    <div class="theme-picks">
      <button
        v-for="th in themes"
        :key="th.id"
        type="button"
        class="theme-pick"
        :class="{ on: theme === th.id }"
        @click="$emit('theme-change', th.id)"
      >{{ $t('settings.theme.' + th.id) }}</button>
    </div>
  </el-form-item>
  <el-form-item :label="$t('settings.zoom')">
    <div class="zoom-row">
      <el-slider
        :model-value="zoom"
        :min="50"
        :max="200"
        :step="10"
        :format-tooltip="formatPercent"
        @update:model-value="$emit('update:zoom', $event)"
      />
      <span class="zoom-val">{{ zoom }}%</span>
    </div>
  </el-form-item>
  <el-form-item :label="$t('settings.font')">
    <el-select :model-value="font" style="width: 100%; max-width: 240px" @change="$emit('font-change', $event)">
      <el-option
        v-for="f in fonts"
        :key="f.id"
        :label="$t('settings.font.' + f.id)"
        :value="f.id"
      />
    </el-select>
  </el-form-item>
  <el-form-item :label="$t('settings.fontSize')">
    <el-radio-group
      :model-value="fontSize"
      class="radio-row"
      @change="$emit('font-size-change', $event)"
    >
      <el-radio value="normal">{{ $t('settings.fontSizeNormal') }}</el-radio>
      <el-radio value="large">{{ $t('settings.fontSizeLarge') }}</el-radio>
      <el-radio value="bold">{{ $t('settings.fontSizeBold') }}</el-radio>
    </el-radio-group>
  </el-form-item>

  <el-form-item :label="$t('settings.accent')">
    <div class="swatch-grid">
      <button
        type="button"
        class="swatch-cell"
        :class="{ on: !accentColor }"
        :aria-pressed="!accentColor"
        @click="$emit('accent-change', '')"
      >
        <span class="swatch" :style="{ background: defaultAccent }"></span>
        <span class="swatch-name">{{ $t('settings.accentDefault') }}</span>
      </button>
      <button
        v-for="c in accentPresets"
        :key="c.hex"
        type="button"
        class="swatch-cell"
        :class="{ on: (accentColor || '').toLowerCase() === c.hex }"
        :aria-pressed="(accentColor || '').toLowerCase() === c.hex"
        :title="presetName(c)"
        @click="$emit('accent-change', c.hex)"
      >
        <span class="swatch" :style="{ background: c.hex }"></span>
        <span class="swatch-name">{{ presetName(c) }}</span>
      </button>
      <div
        class="swatch-cell swatch-cell-custom"
        :class="{ on: accentIsCustom }"
        @click="$emit('accent-custom-select')"
      >
        <span class="swatch" :style="{ background: customAccentSwatch }" @click.stop>
          <el-color-picker
            :model-value="customAccentSwatch"
            size="small"
            :predefine="accentPredefine"
            @update:model-value="$emit('accent-custom-pick', $event)"
          />
        </span>
        <span class="swatch-name">{{ $t('settings.bgCustom') }}</span>
      </div>
    </div>
  </el-form-item>

  <el-form-item :label="$t('settings.bgColor')">
    <div class="swatch-grid">
      <button
        v-for="p in visiblePresets"
        :key="p.id"
        type="button"
        class="swatch-cell"
        :class="{ on: currentPresetId === p.id }"
        :title="presetName(p)"
        @click="$emit('bg-preset-change', p.id)"
      >
        <span class="swatch" :style="{ background: p.bgApp, borderColor: p.border }">
          <span class="swatch-inner" :style="{ background: p.bgPanel }"></span>
        </span>
        <span class="swatch-name">{{ presetName(p) }}</span>
      </button>
      <div
        class="swatch-cell swatch-cell-custom"
        :class="{ on: bgPreset === 'custom' }"
        @click="$emit('bg-custom-select')"
      >
        <!-- 自定义只让用户挑一个底色，面板/悬浮层的对照色由底色算出来，色块与预设同构（左底右面板） -->
        <span
          class="swatch"
          :style="{ background: customBgSwatch.bgApp, borderColor: customBgSwatch.border }"
          @click.stop
        >
          <span class="swatch-inner" :style="{ background: customBgSwatch.bgPanel }"></span>
          <el-color-picker
            :model-value="customBgSwatch.bgApp"
            size="small"
            :predefine="bgCustomPredefine"
            @update:model-value="$emit('update:bg-custom', $event)"
            @change="$emit('bg-custom-change', $event)"
          />
        </span>
        <span class="swatch-name">{{ $t('settings.bgCustom') }}</span>
      </div>
    </div>
  </el-form-item>

  <el-form-item :label="$t('settings.uiOpacity')">
    <div class="zoom-row">
      <el-slider
        :model-value="transparencyPercent"
        :format-tooltip="formatPercent"
        @input="onTransparencyInput"
      />
      <span class="zoom-val">{{ formatPercent(transparencyPercent) }}</span>
    </div>
  </el-form-item>

  <el-form-item :label="$t('settings.bgImage')">
    <el-upload
      v-model:file-list="bgFileList"
      class="bg-uploader"
      :class="{ 'bg-uploader-filled': !!bgImage }"
      list-type="picture-card"
      :limit="1"
      :disabled="uploadingBg"
      accept="image/png,image/jpeg,image/webp,image/gif,image/bmp"
      :before-upload="beforeBgUpload"
      :http-request="uploadBgImage"
      :on-preview="openBgViewer"
      :on-remove="clearBgImage"
    >
      <el-icon><Plus /></el-icon>
    </el-upload>
    <el-image-viewer
      v-if="bgViewerVisible"
      :url-list="[bgImageSrc]"
      hide-on-click-modal
      @close="bgViewerVisible = false"
    />
  </el-form-item>

  <el-form-item :label="$t('settings.terminalTheme')">
    <div class="term-list">
      <div
        class="term-item"
        :class="{ on: terminalTheme.id === 'custom' }"
        role="button"
        tabindex="0"
        @click="$emit('terminal-scheme-change', 'custom')"
        @keydown.enter.prevent="$emit('terminal-scheme-change', 'custom')"
      >
        <span class="term-preview" :style="{ background: customTheme.background }">
          <span
            v-for="(c, i) in customTheme.ansi"
            :key="i"
            class="term-chip"
            :style="{ background: c }"
          ></span>
        </span>
        <span class="term-name">{{ $t('settings.termCustom') }}</span>
        <el-icon
          class="term-edit"
          role="button"
          tabindex="0"
          :title="$t('settings.termEdit')"
          :aria-label="$t('settings.termEdit')"
          @click.stop="openTerminalCustom"
          @keydown.enter.stop.prevent="openTerminalCustom"
        ><EditPen /></el-icon>
      </div>

      <div
        v-for="tt in terminalThemes"
        :key="tt.id"
        class="term-item"
        :class="{ on: terminalTheme.id === tt.id }"
        role="button"
        tabindex="0"
        @click="$emit('terminal-scheme-change', tt.id)"
        @keydown.enter.prevent="$emit('terminal-scheme-change', tt.id)"
      >
        <span class="term-preview" :style="{ background: tt.background }">
          <span
            v-for="(c, i) in tt.ansi"
            :key="i"
            class="term-chip"
            :style="{ background: c }"
          ></span>
        </span>
        <span class="term-name">{{ terminalThemeName(tt) }}</span>
        <el-icon v-if="terminalTheme.id === tt.id" class="term-check"><Check /></el-icon>
      </div>
    </div>
  </el-form-item>
  <terminal-theme-dialog
    v-model="termDialogVisible"
    :colors="termDialogSeed"
    @save="onTerminalCustomSave"
  />
</template>

<script>
import { api, unwrap, store, connectionErrorMessage } from '@/src/store';
import { t } from '@/src/i18n';
import {
  ACCENT_PRESETS, CUSTOM_ACCENT_DEFAULT, backgroundImageSrc, buildCustomPreset, defaultAccentColor,
} from '@/src/lib/appearance';
import {
  UI_FONTS,
  TERMINAL_THEMES,
  CUSTOM_THEME_DEFAULT,
  resolveSshTheme,
} from '@/src/constants';
import { ElImageViewer } from 'element-plus';
import TerminalThemeDialog from '@/src/components/dialogs/TerminalThemeDialog.vue';

/** 把本地文件读成 data URL：字符串跨 contextBridge 传输比二进制稳定 */
function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('read background image failed'));
    reader.readAsDataURL(file);
  });
}

export default {
  name: 'SettingsAppearance',
  components: { ElImageViewer, TerminalThemeDialog },
  props: {
    theme: { type: String, default: 'system' },
    lightMode: { type: Boolean, default: false },
    zoom: { type: Number, default: 100 },
    font: { type: String, default: 'default' },
    fontSize: { type: String, default: 'normal' },
    accentColor: { type: String, default: '' },
    accentCustom: { type: String, default: '' },
    bgPreset: { type: String, default: '' },
    bgCustom: { type: String, default: '' },
    uiOpacity: { type: Number, default: 1 },
    bgImage: { type: String, default: '' },
    terminalTheme: { type: Object, required: true },
    visiblePresets: { type: Array, default: () => [] },
    currentPresetId: { type: String, default: '' },
    customTheme: { type: Object, required: true },
  },
  emits: [
    'theme-change',
    'update:zoom',
    'font-change',
    'font-size-change',
    'accent-change',
    'accent-custom-pick',
    'accent-custom-select',
    'bg-preset-change',
    'bg-custom-change',
    'bg-custom-select',
    'update:bg-custom',
    'opacity-input',
    'update:bg-image',
    'update:ui-opacity',
    'bg-cleared',
    'preview',
    'terminal-scheme-change',
    'terminal-custom-save',
  ],
  data() {
    return {
      themes: [{ id: 'dark' }, { id: 'light' }, { id: 'system' }],
      fonts: UI_FONTS,
      terminalThemes: TERMINAL_THEMES,
      uploadingBg: false,
      bgViewerVisible: false,
      bgFileList: [],
      /** 终端配色编辑弹窗：seed 是打开时载入的初值 */
      termDialogVisible: false,
      termDialogSeed: null,
    };
  },
  computed: {
    transparencyPercent() {
      return 100 - Math.round(this.uiOpacity * 100);
    },
    /** 背景图预览地址：走 novo-bg 协议，和界面里实际使用的地址完全一致 */
    bgImageSrc() {
      return backgroundImageSrc(this.bgImage);
    },
    /** 自定义底色的完整色阶：面板/悬浮层/描边都由这一个色算出来，色块与预设一样显示深浅两半 */
    customBgSwatch() {
      return buildCustomPreset(this.bgCustom, this.lightMode);
    },
    bgCustomPredefine() {
      return this.lightMode
        ? ['#f5f7fa', '#eef5fd', '#f1faf4', '#fdf8e9']
        : ['#0f1419', '#151b23', '#1c2430', '#0c1a2b', '#1a1220', '#0e1f1c'];
    },
    defaultAccent() {
      return defaultAccentColor(this.lightMode);
    },
    accentPresets() {
      const mode = this.lightMode ? 'light' : 'dark';
      return ACCENT_PRESETS.filter((preset) => preset.mode === mode);
    },
    accentPredefine() {
      return this.accentPresets.map((preset) => preset.hex);
    },
    accentIsCustom() {
      const color = this.accentColor.toLowerCase();
      return !!color && !this.accentPresets.some((preset) => preset.hex === color);
    },
    customAccentSwatch() {
      return (this.accentIsCustom ? this.accentColor : this.accentCustom) || CUSTOM_ACCENT_DEFAULT;
    },
  },
  watch: {
    bgImage(v) {
      this.syncFileList(v);
    },
  },
  created() {
    this._bgUploadId = 0;
    this._bgRemoved = false;
    this.syncFileList(this.bgImage);
  },
  beforeUnmount() {
    this._bgUploadId++;
  },
  methods: {
    formatPercent(value) {
      return `${value}%`;
    },
    onTransparencyInput(value) {
      this.$emit('opacity-input', (100 - value) / 100);
    },
    presetName(p) {
      void store.localeTick;
      return (store.snapshot.settings || {}).lang === 'en' ? p.en : p.zh;
    },
    terminalThemeName(tt) {
      void store.localeTick;
      return (store.snapshot.settings || {}).lang === 'en' ? tt.en : tt.zh;
    },
    /** 上传组件受控列表跟随背景图重建，打开设置时就能看到缩略图 */
    syncFileList(name) {
      this.bgFileList = name
        ? [{ name: 'background', url: backgroundImageSrc(name), uid: -1, status: 'success' }]
        : [];
      this.bgViewerVisible = false;
    },
    /** 打开自定义配色编辑器：始终以已保存的自定义值为初值，没编辑过就是默认那套 */
    openTerminalCustom() {
      this.termDialogSeed = resolveSshTheme(this.terminalTheme.custom || CUSTOM_THEME_DEFAULT);
      this.termDialogVisible = true;
    },
    onTerminalCustomSave(colors) {
      this.termDialogVisible = false;
      this.$emit('terminal-custom-save', colors);
    },
    /** 上传前拦截：类型与大小在这里挡掉，避免把 20MB 以上的图送进 IPC */
    beforeBgUpload(file) {
      const okType = /^image\/(png|jpeg|webp|gif|bmp)$/i.test(file.type || '')
        || /\.(png|jpe?g|webp|gif|bmp)$/i.test(file.name || '');
      if (!okType) {
        this.$message.error(t('settings.bgImageTypeInvalid'));
        return false;
      }
      if (file.size > 20 * 1024 * 1024) {
        this.$message.error(t('settings.bgImageTooLarge'));
        return false;
      }
      return true;
    },
    /**
     * el-upload 自定义上传：FileReader 读成 data URL 再交给主进程，
     * 字符串能稳定穿过 contextBridge（裸 ArrayBuffer 在部分版本会丢数据）。
     */
    async uploadBgImage(option) {
      const file = option?.file;
      if (!file || this.uploadingBg || this.bgImage) return;
      const request = ++this._bgUploadId;
      this.uploadingBg = true;
      try {
        const dataUrl = await readFileAsDataUrl(file);
        if (request !== this._bgUploadId) return;
        const r = unwrap(await api.uploadBackgroundImage({ name: file.name, dataUrl, removedCurrent: this._bgRemoved }));
        if (request !== this._bgUploadId) return;
        if (!r || !r.name) throw new Error('empty upload result');
        this._bgRemoved = false;
        this.$emit('update:bg-image', r.name);
        // 上传后默认把不透明度收到 0.9，否则背景图会被不透明面板完全挡住
        if (Number(this.uiOpacity) >= 0.99) this.$emit('update:ui-opacity', 0.9);
        this.$emit('preview');
        this.$message.success(t('settings.bgImagePicked'));
        if (option.onSuccess) option.onSuccess(r);
      } catch (e) {
        if (request !== this._bgUploadId) return;
        if (option.onError) option.onError(e);
        this.$message.error(e && e.code === 'BG_TOO_LARGE' ? t('settings.bgImageTooLarge') : connectionErrorMessage(e));
      } finally {
        if (request === this._bgUploadId) this.uploadingBg = false;
      }
    },
    openBgViewer() {
      if (this.bgImage) this.bgViewerVisible = true;
    },
    clearBgImage() {
      this._bgRemoved = true;
      this._bgUploadId++;
      this.uploadingBg = false;
      this.$emit('update:bg-image', '');
      this.bgFileList = [];
      this.bgViewerVisible = false;
      // 只清表单：取消设置时背景图要能回来，文件等保存成功后再删
      this.$emit('bg-cleared');
      this.$emit('preview');
    },
    reset() {
      this._bgUploadId++;
      this._bgRemoved = false;
      this.uploadingBg = false;
      this.bgViewerVisible = false;
      this.termDialogVisible = false;
      this.termDialogSeed = null;
    },
  },
};
</script>

<style scoped src="@/src/components/dialogs/settings/themePicks.css"></style>
<style scoped>
/* .el-form-item__content 在 Element Plus 是 flex，自定义行必须显式占满，否则按内容收缩 */
.zoom-row {
  display: flex;
  align-items: center;
  gap: 12px;
  flex: 1;
  width: 100%;
  min-width: 0;
  max-width: 360px;
}
.zoom-row .el-slider {
  flex: 1;
  min-width: 0;
}
.zoom-val {
  flex: none;
  width: 44px;
  text-align: right;
  font-family: var(--font-mono);
  font-size: calc(12px * var(--fs-scale));
  color: var(--text-2);
  font-variant-numeric: tabular-nums;
}
/* ---------- 个性化：背景预设 / 主题色共用同一套色块网格 ---------- */
.swatch-grid {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 10px;
  width: 100%;
  max-width: 600px;
}
.swatch-cell {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 5px;
  padding: 5px;
  background: none;
  border: 1px solid transparent;
  border-radius: var(--r-ctl);
  color: var(--text-2);
  font-size: calc(11px * var(--fs-scale));
  cursor: pointer;
  transition: color var(--dur-1) var(--ease), border-color var(--dur-1) var(--ease),
    background var(--dur-1) var(--ease);
}
.swatch-cell:hover { background: var(--bg-hover); color: var(--text); }
.swatch-cell.on {
  border-color: color-mix(in srgb, var(--accent) 55%, var(--border));
  background: var(--accent-soft);
  color: var(--accent);
}
.swatch {
  position: relative;
  display: block;
  width: 100%;
  height: 26px;
  border: 1px solid color-mix(in srgb, var(--border) 85%, transparent);
  border-radius: var(--r-ctl);
  box-shadow: var(--shadow-1);
  overflow: hidden;
}
/* 右半是面板色，与左半的底色构成一组深浅对照；绝对定位才能在自定义格里和取色器叠在一起 */
.swatch-inner {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  width: 55%;
}
.swatch-name { line-height: 1.2; white-space: nowrap; }
/* 自定义色块：整格可点选「自定义」，颜色条本身是取色器触发区 */
.swatch-cell-custom { cursor: pointer; }
.swatch-cell-custom .swatch {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
}
/* el-color-picker 默认只有 24px，撑满整条颜色条才能点哪儿都弹取色面板。
   面板色是绝对定位的一层，触发区必须叠在它上面，否则图标会被盖住 */
.swatch-cell-custom :deep(.el-color-picker) {
  position: relative;
  z-index: 1;
  display: block;
  width: 100%;
  height: 100%;
}
.swatch-cell-custom :deep(.el-color-picker__trigger) {
  width: 100%;
  height: 100%;
  padding: 0;
  border: none;
  background: transparent;
}
.swatch-cell-custom :deep(.el-color-picker__color) { display: none; }
.swatch-cell-custom :deep(.el-color-picker__icon) {
  color: var(--text);
  font-size: calc(12px * var(--fs-scale));
  /* 默认只在 hover 时显示，自定义格需要常驻提示「可点开选色」 */
  opacity: 1;
}
.bg-uploader :deep(.el-upload--picture-card),
.bg-uploader :deep(.el-upload-list--picture-card .el-upload-list__item) {
  width: 96px;
  height: 64px;
}
/* 只允许一张背景图：已有图时隐藏上传触发器，要换图先删 */
.bg-uploader-filled :deep(.el-upload--picture-card) { display: none; }
.bg-uploader :deep(.el-upload-list--picture-card) { display: flex; gap: 8px; }
/* picture-card 的「按 Delete 键可删除」提示在 :focus:not(:hover) 时显示，
   打开 viewer 或点击其他地方后容易残留；背景图已有删除按钮，直接隐藏 */
.bg-uploader :deep(.el-icon--close-tip) { display: none !important; }
/* ---------- 终端配色列表：色板缩略 + 名称，选中行描边 ---------- */
/* 列表直接平铺，滚动交给设置弹窗自己的 body，避免出现两条滚动条 */
.term-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
  max-width: 520px;
}
.term-item {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 7px 10px;
  border: 1px solid color-mix(in srgb, var(--border) 85%, transparent);
  border-radius: var(--r-panel);
  background: var(--bg-elevated);
  box-shadow: var(--shadow-1);
  color: var(--text-2);
  cursor: pointer;
  outline: none;
  transition: border-color var(--dur-1) var(--ease), background var(--dur-1) var(--ease),
    box-shadow var(--dur-1) var(--ease), color var(--dur-1) var(--ease);
}
.term-item:hover {
  border-color: color-mix(in srgb, var(--accent) 45%, var(--border));
  color: var(--text);
}
.term-item:focus-visible { border-color: var(--accent); }
.term-item.on {
  border-color: color-mix(in srgb, var(--accent) 55%, var(--border));
  background: var(--accent-soft);
  color: var(--text);
}
/* 缩略图底色用方案自身的背景色，色块是它的 16 个 ANSI 色（8 列两行） */
.term-preview {
  flex: none;
  display: grid;
  grid-template-columns: repeat(8, 11px);
  gap: 2px;
  padding: 4px;
  border: 1px solid color-mix(in srgb, var(--border) 85%, transparent);
  border-radius: var(--r-ctl);
}
.term-chip {
  display: block;
  width: 11px;
  height: 9px;
  border-radius: 2px;
}
.term-name {
  flex: 1;
  min-width: 0;
  font-size: calc(13px * var(--fs-scale));
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
/* 自定义行的编辑入口：与侧栏/路径栏同款图标按钮，只有点它才进配色编辑弹窗 */
.term-edit {
  flex: none;
  width: 26px;
  height: 26px;
  border: 1px solid color-mix(in srgb, var(--border) 85%, transparent);
  border-radius: var(--r-ctl);
  background: var(--bg-panel);
  color: var(--text-2);
  font-size: calc(14px * var(--fs-scale));
  cursor: pointer;
  outline: none;
  transition: color var(--dur-1) var(--ease), border-color var(--dur-1) var(--ease),
    background var(--dur-1) var(--ease);
}
.term-edit:hover,
.term-edit:focus-visible {
  color: var(--accent);
  border-color: color-mix(in srgb, var(--accent) 55%, var(--border));
  background: var(--accent-soft);
}
.term-check {
  flex: none;
  color: var(--accent);
  font-size: calc(14px * var(--fs-scale));
}
/* Element Plus 的 radio-group 是 inline-flex，竖排要在容器上改方向；radio 自带 32px 行高 */
.el-radio-group { display: inline-flex; flex-direction: column; align-items: flex-start; }
.el-radio-group .el-radio { margin-right: 0; }
.el-radio-group .el-radio .el-icon { color: var(--text-3); cursor: help; }
.el-radio-group .el-radio .el-icon:hover { color: var(--accent); }
/* 需要横排的单选组：字号，窄窗口下也不折行 */
.el-radio-group.radio-row { display: flex; flex-direction: row; flex-wrap: nowrap; align-items: center; gap: 20px; }
.el-radio-group.radio-row .el-radio { margin-right: 0; white-space: nowrap; }
</style>
