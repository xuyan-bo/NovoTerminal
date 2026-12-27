<template>
  <el-dialog
    v-model="visible"
    width="1120px"
    top="5vh"
    :close-on-click-modal="false"
  >
    <template #header>
    <div class="dlg-head">
      <svg-icon name="gear" :size="16" class="dlg-icon" />
      <span>{{ $t('settings.title') }}</span>
    </div>
    </template>

    <div class="settings-layout">
      <div class="settings-nav">
        <button
          v-for="sec in sections"
          :key="sec.id"
          type="button"
          class="nav-item"
          :class="{ on: activeMenu === sec.id }"
          @click="activeMenu = sec.id"
        >
          <svg-icon v-if="sec.svg" :name="sec.svg" :size="13" />
          <el-icon v-else><component :is="sec.icon" /></el-icon>
          <span>{{ $t('settings.' + sec.id) }}</span>
        </button>
      </div>
      <div
        v-loading="settingsLoading"
        class="settings-body"
        :aria-busy="settingsLoading && activeMenu !== 'about'"
      >
        <el-form
          ref="form"
          :model="form"
          :rules="rules"
          :inert="!settingsLoaded && activeMenu !== 'about'"
          label-width="150px"
          @submit.prevent
        >
        <div v-show="activeMenu === 'general'" class="set-section">
          <settings-general
            :auto-launch="form.autoLaunch"
            :auto-update-check="form.autoUpdateCheck"
            :lang="form.lang"
            :close-action="form.closeAction"
            :log-total-mb="form.logTotalMb"
            :network="form.network"
            :active="visible && activeMenu === 'general'"
            @update:auto-launch="form.autoLaunch = $event"
            @update:auto-update-check="form.autoUpdateCheck = $event"
            @lang-change="onLang"
            @update:close-action="form.closeAction = $event"
            @update:log-total-mb="form.logTotalMb = $event"
            @update:network="form.network = $event"
          >
            <div class="set-group-title">{{ $t('settings.groupData') }}</div>
            <settings-data
              ref="data"
              :data-path="form.dataPath"
              :file-editor="form.fileEditor"
              :browsing-data-path="browsingDataPath"
              :saving="saving"
              @browse-data-path="browseDataPath"
              @update:file-editor="form.fileEditor = $event"
              @backup="openBackup"
            />
          </settings-general>
        </div>

        <div v-show="activeMenu === 'personalize'" class="set-section">
          <settings-appearance
            ref="appearance"
            :theme="form.theme"
            :zoom="form.zoom"
            :font="form.font"
            :font-size="form.fontSize"
            :accent-color="form.accentColor"
            :accent-custom="form.accentCustom"
            :bg-preset="form.bgPreset"
            :bg-custom="form.bgCustom"
            :ui-opacity="form.uiOpacity"
            :bg-image="form.bgImage"
            :terminal-theme="form.terminalTheme"
            :visible-presets="visiblePresets"
            :visible-accents="visibleAccents"
            :accent-predefine="accentPredefine"
            :accent-is-custom="accentIsCustom"
            :current-preset-id="currentPresetId"
            :custom-theme="customTheme"
            @theme-change="onTheme"
            @update:zoom="form.zoom = $event"
            @font-change="onFont"
            @font-size-change="onFontSize"
            @accent-change="onAccent"
            @accent-custom-pick="onAccentCustomPick"
            @accent-custom-select="onAccentCustomSelect"
            @bg-preset-change="onBgPreset"
            @bg-custom-change="onBgCustom"
            @bg-custom-select="onBgCustomSelect"
            @update:bg-custom="form.bgCustom = $event"
            @opacity-input="onAppearanceInput"
            @update:bg-image="form.bgImage = $event"
            @update:ui-opacity="form.uiOpacity = $event"
            @bg-cleared="onBgCleared"
            @preview="previewAppearance"
            @terminal-scheme-change="onTerminalScheme"
            @terminal-custom-save="saveTerminalCustom"
          />
        </div>

        <div v-show="activeMenu === 'ai'" class="set-section">
          <settings-ai ref="ai" :seed="aiSeed" />
        </div>

        <div v-show="activeMenu === 'shortcuts'" class="set-section">
          <settings-shortcuts
            ref="shortcuts"
            :shortcuts="form.shortcuts"
            @update:shortcuts="form.shortcuts = $event"
          />
        </div>

        <div v-show="activeMenu === 'about'" class="set-section">
          <settings-about ref="about" />
        </div>
        </el-form>
      </div>
    </div>

    <template #footer>
      <el-button @click="visible = false">{{ $t('settings.cancel') }}</el-button>
      <el-button type="primary" :loading="saving" :disabled="!settingsLoaded || browsingDataPath" @click="save">
        {{ $t('settings.save') }}
      </el-button>
    </template>
  </el-dialog>
</template>

<script>
import { store, api, unwrap, refresh, connectionErrorMessage } from '@/src/store';
import { applyTheme, applyFont, setLocale, t } from '@/src/i18n';
import {
  BG_PRESETS,
  ACCENT_PRESETS,
  UI_OPACITY_MIN,
  CUSTOM_ACCENT_DEFAULT,
  defaultPresetId,
  findBgPreset,
  buildCustomPreset,
  adaptAccentToMode,
  systemPrefersLight,
  systemThemeTick,
  applyAppearance as applyAppearanceVars,
} from '@/src/lib/appearance';
import {
  CUSTOM_THEME_DEFAULT,
  resolveSshTheme,
  LOG_TOTAL_DEFAULT_MB,
  LOG_TOTAL_MIN_MB,
  LOG_TOTAL_MAX_MB,
} from '@/src/constants';
import { resolveBindings, defaultBindings, countConflicts } from '@/src/lib/shortcuts';
import SettingsGeneral from '@/src/components/dialogs/settings/SettingsGeneral.vue';
import SettingsData from '@/src/components/dialogs/settings/SettingsData.vue';
import SettingsAppearance from '@/src/components/dialogs/settings/SettingsAppearance.vue';
import SettingsAi from '@/src/components/dialogs/settings/SettingsAi.vue';
import SettingsShortcuts from '@/src/components/dialogs/settings/SettingsShortcuts.vue';
import SettingsAbout from '@/src/components/dialogs/settings/SettingsAbout.vue';

/** 自定义配色的初值副本：编辑弹窗会就地改对象，不能让它改到常量本身 */
function defaultCustomTheme() {
  return { ...CUSTOM_THEME_DEFAULT, ansi: CUSTOM_THEME_DEFAULT.ansi.slice() };
}

/** 老设置没有 accentCustom：当时自定义色直接写进 accentColor，非预设色就是自定义色 */
function legacyAccentCustom(s) {
  const color = String((s && s.accentColor) || '').toLowerCase();
  if (!color || ACCENT_PRESETS.some((p) => p.hex === color)) return '';
  return String(s.accentColor);
}

/** 当前主题对应的实际明暗；手动 light/dark 直接由值决定，system 跟随系统偏好。 */
function themeLight(theme) {
  return theme === 'light' || (theme === 'system' && systemPrefersLight());
}

/** 把一份完整设置裁剪成外观字段：广播负载里绝不能带上 AI Key 与快捷键 */
function appearanceOfSettings(s) {
  return {
    theme: s.theme || 'system',
    bgPreset: s.bgPreset || '',
    bgCustom: s.bgCustom || '',
    accentColor: s.accentColor || '',
    bgImage: s.bgImage || '',
    fontSize: s.fontSize || 'normal',
    uiOpacity: s.uiOpacity == null ? 1 : Number(s.uiOpacity),
    terminalTheme: s.terminalTheme || { id: 'xshell', custom: null },
  };
}

export default {
  name: 'SettingsDialog',
  components: {
    SettingsGeneral,
    SettingsData,
    SettingsAppearance,
    SettingsAi,
    SettingsShortcuts,
    SettingsAbout,
  },
  data() {
    return {
      saving: false,
      browsingDataPath: false,
      settingsLoaded: false,
      settingsLoading: false,
      activeMenu: 'general',
      /** 已落盘 settings.ai 的快照：每次读设置换新引用，AI 分区据此重建 */
      aiSeed: null,
      sections: [
        { id: 'general', icon: 'Setting' },
        { id: 'personalize', icon: 'Brush' },
        { id: 'ai', icon: '', svg: 'ai' },
        { id: 'shortcuts', icon: 'Operation' },
        { id: 'about', icon: 'InfoFilled' },
      ],
      form: {
        theme: 'system',
        lang: 'zh',
        dataPath: '',
        zoom: 100,
        font: 'default',
        closeAction: 'ask',
        autoUpdateCheck: true,
        autoLaunch: false,
        bgPreset: '',
        bgCustom: '',
        accentColor: '',
        accentCustom: '',
        bgImage: '',
        fontSize: 'normal',
        uiOpacity: 1,
        terminalTheme: { id: 'xshell', custom: defaultCustomTheme() },
        logTotalMb: LOG_TOTAL_DEFAULT_MB,
        network: { proxyMode: 'system', proxyUrl: '', proxyBypass: '' },
        fileEditor: '',
        shortcuts: defaultBindings(),
      },
      rules: {
        theme: [
          {
            validator(rule, value, cb) {
              if (!value) cb(new Error(t('settings.themeRequired')));
              else cb();
            },
            trigger: 'change',
          },
        ],
        lang: [
          {
            validator(rule, value, cb) {
              if (!value) cb(new Error(t('settings.langRequired')));
              else cb();
            },
            trigger: 'change',
          },
        ],
        'network.proxyUrl': [
          {
            // 这个表单项只在手动模式渲染，所以不必再判断模式；空值与格式错误都拦下来
            validator(rule, value, cb) {
              const url = String(value || '').trim();
              if (/^(https?|socks[45]?):\/\/[^\s/]+$/i.test(url)) return cb();
              return cb(new Error(t('settings.proxyUrlRequired')));
            },
            trigger: 'blur',
          },
        ],
      },
    };
  },
  computed: {
    visible: {
      get() {
        return store.settingsDialog;
      },
      set(v) {
        store.settingsDialog = v;
        if (!v) {
          this._settingsLoadId++;
          this.settingsLoading = false;
          this.resetTransient();
          // 没保存就不该留下预览效果：按已落盘的设置重新应用一遍（保存路径里 snapshot 已刷新，等于保持新外观）
          const saved = (store.snapshot && store.snapshot.settings) || {};
          this.applyAppearance(saved);
          // 预览同时切了系统标题栏、窗口不透明度和其它已开窗口，退回也要走同一条广播
          if (api.previewAppearance) {
            api.previewAppearance({ theme: saved.theme || 'system', appearance: appearanceOfSettings(saved) }).catch(() => {});
          }
          if (this.$refs.form) this.$nextTick(() => this.$refs.form.clearValidate());
        }
      },
    },
    /** 预设按当前明暗过滤：浅色主题下选深色背景会让文本色与背景打架 */
    lightMode() {
      // 「跟随系统」的实际明暗要等主进程改完 themeSource 才翻转，读一下版本号才会跟着换组
      void systemThemeTick.value;
      return themeLight(this.form.theme);
    },
    systemThemeTickValue() {
      return systemThemeTick.value;
    },
    visiblePresets() {
      const mode = this.lightMode ? 'light' : 'dark';
      return BG_PRESETS.filter((p) => p.mode === mode);
    },
    /** 主题色同样按明暗推荐：深底要亮色、浅底要深色 */
    visibleAccents() {
      const mode = this.lightMode ? 'light' : 'dark';
      return ACCENT_PRESETS.filter((p) => p.mode === mode);
    },
    /** 取色器的预定义色板跟着当前明暗走 */
    accentPredefine() {
      return this.visibleAccents.map((p) => p.hex);
    },
    /** 选过色且不在当前推荐列表里，才算「自定义」 */
    accentIsCustom() {
      const cur = (this.form.accentColor || '').toLowerCase();
      return !!cur && !this.visibleAccents.some((p) => p.hex === cur);
    },
    /** 当前实际生效的预设：表单值缺失或明暗不匹配时回落该明暗下的默认项 */
    currentPresetId() {
      // 自定义色不走预设表：只要选了自定义就保持选中，明暗由底色的亮度决定
      if (this.form.bgPreset === 'custom') return 'custom';
      const hit = findBgPreset(this.form.bgPreset);
      if (hit && hit.mode === (this.lightMode ? 'light' : 'dark')) return hit.id;
      return defaultPresetId(this.lightMode);
    },
    /** 自定义配色行始终有内容：没编辑过就用默认那套，保证能直接选中 */
    customTheme() {
      const cur = this.form.terminalTheme || {};
      return resolveSshTheme(cur.custom || CUSTOM_THEME_DEFAULT);
    },
    restoredSettingsRevision() {
      return store.restoredSettingsRevision;
    },
    persistedSettings() {
      return store.snapshot.settings;
    },
  },
  watch: {
    visible(v) {
      if (v) {
        this.activeMenu = 'general';
        // 上一次没保存的临时状态一律不带到这次：配色弹窗、录制、拖动、草稿、悬停提示缓存
        this.resetTransient();
        this.load();
      }
    },
    restoredSettingsRevision() {
      if (this.visible) this.load();
    },
    /** 任何 store:changed 都会 refresh() 并按已落盘值重贴外观，弹窗开着时未保存的预览不能被它打回。 */
    persistedSettings() {
      if (this.visible && this.settingsLoaded) this.applyAppearance(this.form);
    },
    /** 跟随系统时 OS 明暗翻转会晚一步生效：与手动切深浅一样，背景回该明暗的默认首项并同步推荐主题色。 */
    systemThemeTickValue() {
      if (!this.visible || !this.settingsLoaded || this.form.theme !== 'system') return;
      const light = systemPrefersLight();
      this.form.bgPreset = defaultPresetId(light);
      this.form.accentColor = adaptAccentToMode(this.form.accentColor, light);
      this.previewAppearance();
    },
  },
  created() {
    // 下划线字段不会被代理到 this：背景图删除要等保存成功才落盘，先记住意图
    this._bgCleared = false;
    this._settingsLoadId = 0;
  },
  methods: {
    // 日志总量以 MB 表示，主进程按 5MB 单文件折算保留份数
    clampedLogTotalMb(v) {
      return Math.min(LOG_TOTAL_MAX_MB, Math.max(LOG_TOTAL_MIN_MB, Math.floor(Number(v)) || LOG_TOTAL_DEFAULT_MB));
    },
    /** 透明度 0 是合法值（完全透明），不能用 `|| 1` 兜底 */
    clampedOpacity(v) {
      const n = Number(v);
      return Math.min(1, Math.max(UI_OPACITY_MIN, Number.isFinite(n) ? n : 1));
    },
    async load() {
      const loadId = ++this._settingsLoadId;
      this.settingsLoaded = false;
      this.settingsLoading = true;
      let s;
      try {
        s = unwrap(await api.getSettings());
      } catch (e) {
        api.logWrite?.({ level: 'error', source: 'settings', message: 'settings load failed', meta: { code: e.code } }).catch(() => {});
        if (this._settingsLoadId === loadId) this.$message.error(connectionErrorMessage(e));
        return;
      } finally {
        if (this._settingsLoadId === loadId) this.settingsLoading = false;
      }
      if (!s || this._settingsLoadId !== loadId) return;
      this.form = {
        theme: s.theme || 'system',
        lang: s.lang || 'zh',
        dataPath: s.dataPath || '',
        zoom: Math.min(200, Math.max(50, Number(s.zoom) || 100)),
        font: s.font || 'default',
        closeAction: s.closeAction || 'ask',
        autoUpdateCheck: s.autoUpdateCheck !== false,
        autoLaunch: s.autoLaunch === true,
        bgPreset: s.bgPreset || '',
        bgCustom: s.bgCustom || '',
        accentColor: s.accentColor || '',
        accentCustom: s.accentCustom || legacyAccentCustom(s),
        bgImage: s.bgImage || '',
        fontSize: ['normal', 'large', 'bold'].includes(s.fontSize) ? s.fontSize : 'normal',
        uiOpacity: this.clampedOpacity(s.uiOpacity),
        terminalTheme: {
          id: (s.terminalTheme && s.terminalTheme.id) || 'xshell',
          custom: (s.terminalTheme && s.terminalTheme.custom) || defaultCustomTheme(),
        },
        logTotalMb: this.clampedLogTotalMb(s.logTotalMb),
        network: {
          proxyMode: ['none', 'system', 'manual'].includes(s.network && s.network.proxyMode) ? s.network.proxyMode : 'system',
          proxyUrl: (s.network && s.network.proxyUrl) || '',
          proxyBypass: (s.network && s.network.proxyBypass) || '',
        },
        fileEditor: s.fileEditor || '',
        shortcuts: resolveBindings(s.shortcuts),
      };
      this.aiSeed = s.ai || {};
      this._bgCleared = false;
      this.applyAppearance(this.form);
      this.$nextTick(() => {
        if (this.$refs.form) this.$refs.form.clearValidate();
      });
      this.settingsLoaded = true;
    },
    async browseDataPath() {
      if (this.browsingDataPath || this.saving) return;
      if (!api.browseDataPath) {
        this.$message.warning(t('msg.needElectron'));
        return;
      }
      this.browsingDataPath = true;
      try {
        const result = unwrap(await api.browseDataPath());
        if (!result) return;
        if (result.switchedLibrary) {
          this.resetTransient();
          await this.load();
        } else {
          this.form.dataPath = result.dataPath;
        }
        if (result.remainingDataPath) {
          this.$message.warning(t('settings.dataMigrationIncomplete', { path: result.remainingDataPath }));
        }
        await refresh();
      } catch (e) {
        this.$message.error(connectionErrorMessage(e));
      } finally {
        this.browsingDataPath = false;
      }
    },
    /** 主题、字体、语言、配色是「先预览、保存才落盘」，所以生效与回退都走同一条路径。 */
    applyAppearance(s) {
      const lang = s.lang || 'zh';
      applyTheme(s.theme || 'system');
      applyFont(s.font || 'default');
      setLocale(lang);
      applyAppearanceVars(s);
      store.localeTick++;
    },
    /** 只挑外观字段：form 里还带着 AI Key 与快捷键，整包广播等于把凭证发给其它窗口 */
    appearancePayload() {
      return appearanceOfSettings(this.form);
    },
    /** 外观预览：本地立即生效，同时广播给其它已开窗口与系统标题栏；不落盘 */
    previewAppearance() {
      this.applyAppearance(this.form);
      if (api.previewAppearance) {
        api.previewAppearance({ theme: this.form.theme, appearance: this.appearancePayload() }).catch(() => {});
      }
    },
    onFont(id) {
      this.form.font = id;
      this.applyAppearance(this.form);
    },
    onTheme(id) {
      const beforeLight = themeLight(this.form.theme);
      this.form.theme = id;
      // 实际明暗真的变了才重置：背景回新明暗的默认首项，已选推荐主题色换到同槽位色值，避免被误判成自定义
      const afterLight = themeLight(id);
      if (afterLight !== beforeLight) {
        this.form.bgPreset = defaultPresetId(afterLight);
        this.form.accentColor = adaptAccentToMode(this.form.accentColor, afterLight);
      }
      this.previewAppearance();
      if (this.$refs.form) this.$refs.form.validateField('theme', () => {});
    },
    onBgPreset(id) {
      const preset = findBgPreset(id);
      const beforeLight = themeLight(this.form.theme);
      this.form.bgPreset = id;
      // 预设自带明暗，选浅色预设就同时把主题切到浅色，避免文本色与背景打架
      if (preset) this.form.theme = preset.mode;
      const afterLight = themeLight(this.form.theme);
      if (afterLight !== beforeLight) this.form.accentColor = adaptAccentToMode(this.form.accentColor, afterLight);
      this.previewAppearance();
      if (this.$refs.form) this.$refs.form.validateField('theme', () => {});
    },
    /** 自定义背景色：选中即切到「自定义」，主题明暗跟随底色亮度 */
    onBgCustom(color) {
      const hex = String(color || '').trim();
      if (!hex) return;
      this.form.bgCustom = hex;
      this.applyBgCustom();
    },
    /** 点自定义格的文字/留白：沿用已选背景色切回自定义，不强制重新取色 */
    onBgCustomSelect() {
      this.applyBgCustom();
    },
    applyBgCustom() {
      const beforeLight = themeLight(this.form.theme);
      const mode = buildCustomPreset(this.form.bgCustom).mode;
      this.form.bgPreset = 'custom';
      this.form.theme = mode;
      if ((mode === 'light') !== beforeLight) this.form.accentColor = adaptAccentToMode(this.form.accentColor, mode === 'light');
      this.previewAppearance();
      if (this.$refs.form) this.$refs.form.validateField('theme', () => {});
    },
    onFontSize(id) {
      this.form.fontSize = id;
      this.previewAppearance();
    },
    onAccent(color) {
      // 内置色只改当前生效色，自定义格记住的值不能被覆盖
      this.form.accentColor = color || '';
      this.previewAppearance();
    },
    /** 取色器选完自定义色：同时记住色值并让它立即生效 */
    onAccentCustomPick(color) {
      const hex = String(color || '').trim();
      if (!hex) return;
      this.form.accentCustom = hex;
      this.form.accentColor = hex;
      this.previewAppearance();
    },
    /** 点自定义格的文字/留白：用上次记住的色值切回自定义主题色 */
    onAccentCustomSelect() {
      this.form.accentColor = this.form.accentCustom || CUSTOM_ACCENT_DEFAULT;
      this.previewAppearance();
    },
    /** 选中内置方案：保留已保存的自定义配色，切回自定义时不用重填 */
    onTerminalScheme(id) {
      const prev = this.form.terminalTheme || {};
      this.form.terminalTheme = { id, custom: prev.custom || null };
      this.previewAppearance();
    },
    saveTerminalCustom(colors) {
      this.form.terminalTheme = { id: 'custom', custom: colors };
      this.previewAppearance();
    },
    onAppearanceInput(v) {
      this.form.uiOpacity = v;
      this.previewAppearance();
    },
    onBgCleared() {
      // 只清表单：取消设置时背景图要能回来，文件等保存成功后再删
      this._bgCleared = true;
    },
    onLang(lang) {
      this.form.lang = lang;
      this.applyAppearance(this.form);
      if (this.$refs.form) this.$refs.form.validateField('lang', () => {});
    },
    openBackup(mode) {
      store.backupDialog = mode;
    },
    /** 清掉本次留下的临时状态：重开弹窗时不该把上一次「点了但没保存」的东西带进来。 */
    resetTransient() {
      if (this.$refs.shortcuts) this.$refs.shortcuts.reset();
      if (this.$refs.ai) this.$refs.ai.reset();
      if (this.$refs.appearance) this.$refs.appearance.reset();
      if (this.$refs.data) this.$refs.data.reset();
      if (this.$refs.about) this.$refs.about.reset();
    },
    async save() {
      if (!this.visible || !this.settingsLoaded || this.browsingDataPath || this.saving) return;
      const form = this.form;
      const loadId = this._settingsLoadId;
      const current = () => this.visible && this.form === form && loadId === this._settingsLoadId;
      this.saving = true;
      try {
        const valid = await this.$refs.form.validate().catch(() => false);
        if (!current()) return;
        if (!valid) {
          this.activeMenu = 'general';
          return;
        }
        const ai = this.$refs.ai;
        if (!ai.commitPending() || !ai.checkServices()) {
          this.activeMenu = 'ai';
          return;
        }
        // 硬冲突（同一组合键落在会同时生效的两个动作上）不允许保存，先让用户改掉
        if (countConflicts(this.form.shortcuts)) {
          this.activeMenu = 'shortcuts';
          this.$message.error(t('shortcuts.conflictBlock'));
          return;
        }
        // 手动代理没写地址就等于把整个应用的出网掐掉，宁可不保存
        const net = this.form.network || {};
        const bgChanged = (store.snapshot?.settings?.bgImage || '') !== this.form.bgImage;
        await ai.mergePersistedRules();
        if (!current()) return;
        unwrap(
          await api.updateSettings({
            theme: this.form.theme,
            lang: this.form.lang,
            zoom: this.form.zoom,
            font: this.form.font,
            closeAction: this.form.closeAction,
            autoUpdateCheck: !!this.form.autoUpdateCheck,
            autoLaunch: !!this.form.autoLaunch,
            bgPreset: this.currentPresetId,
            bgCustom: this.form.bgCustom || '',
            accentColor: this.form.accentColor || '',
            accentCustom: this.form.accentCustom || '',
            bgImage: this.form.bgImage || '',
            fontSize: this.form.fontSize || 'normal',
            uiOpacity: this.clampedOpacity(this.form.uiOpacity),
            terminalTheme: this.form.terminalTheme,
            logTotalMb: this.clampedLogTotalMb(this.form.logTotalMb),
            network: {
              proxyMode: net.proxyMode || 'system',
              proxyUrl: (net.proxyUrl || '').trim(),
              proxyBypass: (net.proxyBypass || '').trim(),
            },
            fileEditor: this.form.fileEditor,
            shortcuts: this.form.shortcuts,
            ai: ai.payload(),
          })
        );
        await refresh();
        if (!current()) return;
        // 删除和替换都要等保存成功才清理旧文件。
        if ((bgChanged || this._bgCleared) && api.clearBackgroundImage) {
          this._bgCleared = false;
          api.clearBackgroundImage().catch(() => {});
        }
        this.applyAppearance(this.form);
        this.$message.success(t('msg.settingsSaved'));
        this.visible = false;
      } catch (e) {
        if (current()) this.$message.error(connectionErrorMessage(e));
      } finally {
        this.saving = false;
      }
    },
  },
};
</script>

<style scoped>
.settings-layout {
  display: flex;
  align-items: stretch;
  height: 62vh;
}
.settings-nav {
  flex: none;
  width: 190px;
  padding-right: 12px;
  border-right: 1px solid color-mix(in srgb, var(--border) 60%, transparent);
}
.nav-item {
  position: relative;
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  height: 36px;
  padding: 0 12px;
  margin-bottom: 2px;
  background: none;
  border: none;
  border-radius: var(--r-ctl);
  color: var(--text-2);
  font-size: calc(13px * var(--fs-scale));
  text-align: left;
  cursor: pointer;
  transition: color var(--dur-1) var(--ease), background var(--dur-1) var(--ease);
}
.nav-item:hover {
  background: var(--bg-hover);
  color: var(--text);
}
.nav-item.on {
  background: var(--bg-hover);
  color: var(--text);
  font-weight: 600;
}
/* 选中项只靠左侧 2px 指示线与文字提亮定位，不再整块刷主色底 */
.nav-item.on::before {
  content: '';
  position: absolute;
  left: 0;
  top: 9px;
  bottom: 9px;
  width: 2px;
  border-radius: var(--r-pill);
  background: var(--accent);
}
.settings-body {
  flex: 1;
  min-width: 0;
  padding-left: 20px;
  height: 100%;
  overflow-y: auto;
}
.settings-body > :deep(.el-loading-mask) {
  pointer-events: none;
}
.settings-body[aria-busy='false'] > :deep(.el-loading-mask) {
  visibility: hidden;
}
.settings-body > .el-form[inert] {
  visibility: hidden;
}
.settings-body::-webkit-scrollbar {
  width: 6px;
}
.settings-body::-webkit-scrollbar-thumb {
  background: var(--border);
  border-radius: 3px;
}
.settings-body::-webkit-scrollbar-thumb:hover {
  background: var(--text-3);
}
.settings-body::-webkit-scrollbar-track {
  background: transparent;
}
.set-section {
  margin-bottom: 4px;
}
</style>

<!-- 气泡框 teleport 到 body，scoped 样式打不到；确认框（popconfirm）关闭淡出改为即时消失 -->
<style>
.el-popper:has(.el-popconfirm).el-fade-in-linear-leave-active { transition-duration: 0s; }
</style>
