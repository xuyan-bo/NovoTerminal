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
      <div class="settings-body">
        <el-form
          ref="form"
          :model="form"
          :rules="rules"
          label-width="150px"
          @submit.prevent
        >
        <div v-show="activeMenu === 'general'" class="set-section">
          <el-form-item :label="$t('settings.autoLaunch')">
            <el-switch v-model="form.autoLaunch" />
          </el-form-item>
          <el-form-item :label="$t('settings.autoUpdateCheck')">
            <el-switch v-model="form.autoUpdateCheck" />
          </el-form-item>
          <el-form-item :label="$t('settings.lang')" prop="lang">
            <div class="theme-picks">
              <button
                type="button"
                class="theme-pick"
                :class="{ on: form.lang === 'zh' }"
                @click="onLang('zh')"
              >中文</button>
              <button
                type="button"
                class="theme-pick"
                :class="{ on: form.lang === 'en' }"
                @click="onLang('en')"
              >English</button>
            </div>
          </el-form-item>
          <el-form-item :label="$t('settings.closeAction')">
            <el-radio-group v-model="form.closeAction" class="radio-row">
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
              v-model="form.logTotalMb"
              :min="LOG_TOTAL_MIN_MB"
              :max="LOG_TOTAL_MAX_MB"
              :step="5"
              controls-position="right"
            />
          </el-form-item>
          <el-form-item :label="$t('settings.dataPath')">
            <div class="path-row">
              <el-input v-model="form.dataPath" readonly />
              <el-button :loading="browsing" @click="browse">{{ $t('settings.browse') }}</el-button>
            </div>
          </el-form-item>
          <el-form-item>
            <template #label>
              {{ $t('settings.fileEditor') }}
              <el-tooltip :content="$t('settings.fileEditorTip')" placement="top">
                <el-icon><InfoFilled /></el-icon>
              </el-tooltip>
            </template>
            <div class="path-row">
              <el-input v-model="form.fileEditor" readonly />
              <el-button :loading="pickingEditor" @click="browseEditor">{{ $t('settings.browse') }}</el-button>
            </div>
          </el-form-item>
          <el-form-item :label="$t('settings.backup')">
            <el-button icon="Download" @click="openBackup('export')">{{ $t('settings.exportCfg') }}</el-button>
            <el-button icon="Upload" @click="openBackup('import')">{{ $t('settings.importCfg') }}</el-button>
          </el-form-item>
        </div>

        <div v-show="activeMenu === 'personalize'" class="set-section">
          <el-form-item :label="$t('settings.theme')" prop="theme">
            <div class="theme-picks">
              <button
                v-for="th in themes"
                :key="th.id"
                type="button"
                class="theme-pick"
                :class="{ on: form.theme === th.id }"
                @click="onTheme(th.id)"
              >{{ $t('settings.theme.' + th.id) }}</button>
            </div>
          </el-form-item>
          <el-form-item :label="$t('settings.zoom')">
            <div class="zoom-row">
              <el-slider v-model="form.zoom" :min="50" :max="200" :step="10" />
              <span class="zoom-val">{{ form.zoom }}%</span>
            </div>
          </el-form-item>
          <el-form-item :label="$t('settings.font')">
            <el-select v-model="form.font" style="width: 100%; max-width: 240px" @change="onFont">
              <el-option
                v-for="f in fonts"
                :key="f.id"
                :label="$t('settings.font.' + f.id)"
                :value="f.id"
              />
            </el-select>
          </el-form-item>
          <el-form-item :label="$t('settings.fontSize')">
            <el-radio-group v-model="form.fontSize" class="radio-row" @change="onFontSize">
              <el-radio value="normal">{{ $t('settings.fontSizeNormal') }}</el-radio>
              <el-radio value="large">{{ $t('settings.fontSizeLarge') }}</el-radio>
              <el-radio value="bold">{{ $t('settings.fontSizeBold') }}</el-radio>
            </el-radio-group>
          </el-form-item>

          <el-form-item :label="$t('settings.accent')">
            <div class="swatch-grid">
              <button
                v-for="c in visibleAccents"
                :key="c.hex"
                type="button"
                class="swatch-cell"
                :class="{ on: (form.accentColor || '').toLowerCase() === c.hex }"
                :title="presetName(c)"
                @click="onAccent(c.hex)"
              >
                <span class="swatch" :style="{ background: c.hex }"></span>
                <span class="swatch-name">{{ presetName(c) }}</span>
              </button>
              <div class="swatch-cell swatch-cell-custom" :class="{ on: accentIsCustom }">
                <span class="swatch" :style="{ background: form.accentColor || '#409eff' }">
                  <el-color-picker
                    v-model="form.accentColor"
                    size="small"
                    :predefine="accentPredefine"
                    @change="onAccent"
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
                @click="onBgPreset(p.id)"
              >
                <span class="swatch" :style="{ background: p.bgApp, borderColor: p.border }">
                  <span class="swatch-inner" :style="{ background: p.bgPanel }"></span>
                </span>
                <span class="swatch-name">{{ presetName(p) }}</span>
              </button>
              <div class="swatch-cell swatch-cell-custom" :class="{ on: form.bgPreset === 'custom' }">
                <span class="swatch" :style="{ background: form.bgCustom || '#151b23' }">
                  <el-color-picker
                    v-model="form.bgCustom"
                    size="small"
                    :predefine="bgCustomPredefine"
                    @change="onBgCustom"
                  />
                </span>
                <span class="swatch-name">{{ $t('settings.bgCustom') }}</span>
              </div>
            </div>
          </el-form-item>

          <el-form-item :label="$t('settings.uiOpacity')">
            <div class="zoom-row">
              <el-slider
                v-model="form.uiOpacity"
                :min="UI_OPACITY_MIN"
                :max="1"
                :step="0.01"
                @input="onAppearanceInput"
              />
              <span class="zoom-val">{{ Math.round(form.uiOpacity * 100) }}%</span>
            </div>
          </el-form-item>

          <el-form-item :label="$t('settings.bgImage')">
            <el-upload
              v-model:file-list="bgFileList"
              class="bg-uploader"
              :class="{ 'bg-uploader-filled': !!form.bgImage }"
              list-type="picture-card"
              :limit="1"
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
                :class="{ on: form.terminalTheme.id === 'custom' }"
                role="button"
                tabindex="0"
                @click="onTerminalScheme('custom')"
                @keydown.enter.prevent="onTerminalScheme('custom')"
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
                :class="{ on: form.terminalTheme.id === tt.id }"
                role="button"
                tabindex="0"
                @click="onTerminalScheme(tt.id)"
                @keydown.enter.prevent="onTerminalScheme(tt.id)"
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
                <el-icon v-if="form.terminalTheme.id === tt.id" class="term-check"><Check /></el-icon>
              </div>
            </div>
          </el-form-item>
          <terminal-theme-dialog
            v-model="termDialogVisible"
            :colors="termDialogSeed"
            @save="saveTerminalCustom"
          />
        </div>

        <div v-show="activeMenu === 'ai'" class="set-section">
          <el-form-item :label="$t('settings.ai.enabled')">
            <el-switch v-model="ai.enabled" />
          </el-form-item>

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
                <div class="svc-grid">
                  <label class="svc-field">
                    <span>{{ $t('settings.ai.baseUrl') }}</span>
                    <el-input v-model="svc.baseUrl" class="mono" maxlength="300" placeholder="https://api.example.com/v1" @input="svc._bad = false" />
                    <span v-if="isInsecureUrl(svc.baseUrl)" class="svc-warn">{{ $t('settings.ai.baseUrlInsecure') }}</span>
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
        </div>

        <div v-show="activeMenu === 'shortcuts'" class="set-section">
          <div class="sc-toolbar">
            <el-input
              v-model="scSearch"
              class="sc-search"
              :placeholder="$t('shortcuts.search')"
              clearable
            />
            <el-tag v-if="scErrorCount" type="danger" size="small" effect="dark">
              {{ $t('shortcuts.conflictCount', { n: scErrorCount }) }}
            </el-tag>
            <div class="sc-toolbar-right">
              <el-button @click="detectScConflicts">{{ $t('shortcuts.detect') }}</el-button>
              <el-button @click="resetScAll">{{ $t('shortcuts.resetAll') }}</el-button>
            </div>
          </div>

          <div v-for="group in scGroups" :key="group.id" class="sc-group">
            <div class="sc-group-head">
              <span class="sc-group-title">{{ $t('shortcuts.group.' + group.id) }}</span>
              <span class="sc-group-count">{{ group.items.length }}</span>
              <span class="sc-group-scope">{{ $t('shortcuts.scope.' + group.id) }}</span>
            </div>

            <div
              v-for="item in group.items"
              :key="item.id"
              class="sc-row"
              :class="scRowClass(item.id)"
            >
              <div class="sc-main">
                <div class="sc-name">{{ $t('shortcuts.' + item.id) }}</div>
                <div
                  v-if="scConflictText(item.id)"
                  class="sc-conflict-text"
                  :class="{ warn: !scHardConflict(item.id) }"
                >{{ scConflictText(item.id) }}</div>
              </div>

              <div class="sc-keys">
                <template v-if="item.grid">
                  <button
                    type="button"
                    class="sc-key-btn"
                    :title="$t('shortcuts.recordPrefix')"
                    @click="startScRecord(item.id, 'prefix')"
                  >
                    <span v-if="isScRecording(item.id, 'prefix')" class="sc-rec">{{ $t('shortcuts.recording') }}</span>
                    <template v-else>
                      <template v-for="(part, i) in scParts(scGridPrefix)" :key="i">
                        <span v-if="i" class="sc-plus">+</span>
                        <kbd class="sc-kbd">{{ part }}</kbd>
                      </template>
                    </template>
                  </button>
                  <span class="sc-grid">
                    <span v-for="n in 9" :key="n" class="sc-slot">
                      <kbd class="sc-kbd">{{ n }}</kbd>
                    </span>
                  </span>
                </template>

                <template v-else>
                  <button
                    v-for="(combo, slot) in form.shortcuts[item.id]"
                    :key="slot"
                    type="button"
                    class="sc-key-btn"
                    :disabled="scLocked(item.id)"
                    :title="scLocked(item.id) ? $t('shortcuts.locked') : combo"
                    @click="startScRecord(item.id, slot)"
                  >
                    <span v-if="isScRecording(item.id, slot)" class="sc-rec">{{ $t('shortcuts.recording') }}</span>
                    <span v-else-if="!scParts(combo).length" class="sc-unset">{{ $t('shortcuts.unset') }}</span>
                    <template v-else>
                      <template v-for="(part, i) in scParts(combo)" :key="i">
                        <span v-if="i" class="sc-plus">+</span>
                        <kbd class="sc-kbd">{{ part }}</kbd>
                      </template>
                    </template>
                  </button>
                  <span v-if="item.altKeys && item.altKeys.length" class="sc-alts">
                    <span class="sc-alt-label">{{ $t('shortcuts.alt') }}</span>
                    <kbd v-for="(alt, i) in item.altKeys" :key="i" class="sc-kbd">{{ alt }}</kbd>
                  </span>
                </template>

                <el-button
                  link
                  class="sc-reset"
                  :title="$t('shortcuts.reset')"
                  @click="resetScItem(item.id)"
                >↺</el-button>
              </div>
            </div>
          </div>

          <div v-if="!scGroups.length" class="sc-empty">{{ $t('shortcuts.noMatch') }}</div>
        </div>

        <div v-show="activeMenu === 'about'" class="set-section">
          <div class="about-hero">
            <div class="about-logo">
              <img src="../../assets/logo.svg" alt="Logo" width="30" height="30" />
            </div>
            <div class="about-title">
              NovoTerminal<span class="about-ver">v{{ appVersion }}</span>
            </div>
            <div class="about-desc">{{ $t('settings.aboutDesc') }}</div>
          </div>

          <div class="about-card">
            <div class="about-card-title">{{ $t('settings.aboutInfoTitle') }}</div>
            <dl class="about-info">
              <dt>{{ $t('settings.aboutVersion') }}</dt>
              <dd><span class="about-badge">v{{ appVersion }}</span></dd>
              <dt>{{ $t('settings.aboutLicense') }}</dt>
              <dd>Apache-2.0 License</dd>
              <dt>{{ $t('settings.aboutSource') }}</dt>
              <dd class="about-links">
                <a class="about-link" @click="openUrl(repoUrl)">
                  <img class="brand brand-github" :src="'icons/github.svg'" alt="" />GitHub
                </a>
                <a v-if="giteeUrl" class="about-link" @click="openUrl(giteeUrl)">
                  <img class="brand" :src="'icons/gitee.svg'" alt="" />Gitee
                </a>
              </dd>
            </dl>
          </div>

          <div class="about-card">
            <div class="about-card-title">{{ $t('settings.aboutStackTitle') }}</div>
            <dl class="about-info">
              <dt>{{ $t('settings.aboutRuntime') }}</dt>
              <dd>Electron · Node.js</dd>
              <dt>{{ $t('settings.aboutFrontend') }}</dt>
              <dd>Vue 3 · Element Plus</dd>
              <dt>{{ $t('settings.aboutBuild') }}</dt>
              <dd>Vite</dd>
              <dt>{{ $t('settings.aboutSsh') }}</dt>
              <dd>xterm.js · ssh2</dd>
              <dt>{{ $t('settings.aboutRdp') }}</dt>
              <dd>IronRDP (WASM)</dd>
              <dt>{{ $t('settings.aboutVnc') }}</dt>
              <dd>noVNC</dd>
            </dl>
          </div>

          <div class="about-actions">
            <el-button icon="Refresh" :loading="checkingUpdate" @click="checkUpdate">
              {{ $t('settings.aboutCheckUpdate') }}
            </el-button>
            <!-- 发布页给两个源：Gitee 国内直达，GitHub 是主仓库 -->
            <el-dropdown
              split-button
              type="primary"
              @click="openUrl(releasesUrl)"
              @command="openUrl"
            >
              {{ $t('settings.aboutReleases') }}
              <template #dropdown>
                <el-dropdown-menu>
                  <el-dropdown-item :command="releasesUrl">
                    <span class="menu-src"><img class="brand brand-github" :src="'icons/github.svg'" alt="" />GitHub</span>
                  </el-dropdown-item>
                  <el-dropdown-item :command="giteeReleases" :disabled="!giteeReleases">
                    <span class="menu-src"><img class="brand" :src="'icons/gitee.svg'" alt="" />Gitee</span>
                  </el-dropdown-item>
                </el-dropdown-menu>
              </template>
            </el-dropdown>
          </div>

          <div class="about-footer">
            © {{ new Date().getFullYear() }} NovoTerminal
          </div>
        </div>
        </el-form>
      </div>
    </div>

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
          <el-option v-for="k in CTX_IN_PRESETS" :key="k" :label="k + 'k'" :value="k" />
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
      <div class="mdlg-reason">
        <label class="mdlg-reason-param">
          <span>{{ $t('settings.ai.reasonParam') }}</span>
          <el-input v-model="modelDlg.reasoning.param" class="mono" maxlength="120" placeholder="reasoning_effort" />
        </label>
        <label class="mdlg-reason-param">
          <span>{{ $t('settings.ai.reasonValues') }}</span>
          <div class="mdlg-tags">
            <el-tag
              v-for="(v, i) in modelDlg.reasoning.values"
              :key="i + '-' + v"
              closable
              @close="modelDlg.reasoning.values.splice(i, 1)"
            >{{ v }}</el-tag>
            <el-input
              v-model="reasonDraft"
              maxlength="60"
              :placeholder="$t('settings.ai.reasonValuePlaceholder')"
              @keyup.enter="addReasonValue"
            />
          </div>
        </label>
      </div>

      <template #footer>
        <el-button @click="modelDlg.visible = false">{{ $t('settings.cancel') }}</el-button>
        <el-button type="primary" @click="saveModelEdit">{{ $t('settings.save') }}</el-button>
      </template>
    </el-dialog>

    <template #footer>
      <span style="float:left;color:var(--text-3);font-size: calc(11px * var(--fs-scale));line-height:28px">
        {{ $t('settings.summary', { theme: themeLabel, lang: form.lang === 'zh' ? '中文' : 'English' }) }}
      </span>
      <el-button @click="visible = false">{{ $t('settings.cancel') }}</el-button>
      <el-button type="primary" :loading="saving" @click="save">
        {{ $t('settings.save') }}
      </el-button>
    </template>
  </el-dialog>
</template>

<script>
import { store, api, unwrap, refresh, checkForUpdates, connectionErrorMessage } from '../../store';
import { shallowReactive } from 'vue';
import { applyTheme, applyFont, setLocale, t } from '../../i18n';
import {
  BG_PRESETS,
  ACCENT_PRESETS,
  UI_OPACITY_MIN,
  defaultPresetId,
  findBgPreset,
  buildCustomPreset,
  systemPrefersLight,
  backgroundImageSrc,
  applyAppearance as applyAppearanceVars,
} from '../../lib/appearance';
import {
  UI_FONTS,
  TERMINAL_THEMES,
  SSH_THEME_DEFAULT,
  CUSTOM_THEME_DEFAULT,
  resolveSshTheme,
  AI_PERMISSIONS,
  AI_DEFAULTS,
  AI_LIMITS,
  AI_SEARCH_PROVIDERS,
  AI_SEARCH_LIMITS,
  AI_SEARCH_FRESHNESS,
  AI_CONTEXT_DEFAULT_K,
  AI_CONTEXT_PRESETS,
  AI_CTX_IN_PRESETS,
  AI_CTX_OUT_PRESETS,
  LOG_TOTAL_DEFAULT_MB,
  LOG_TOTAL_MIN_MB,
  LOG_TOTAL_MAX_MB,
} from '../../constants';
import {
  SHORTCUT_GROUPS,
  shortcutItems,
  resolveBindings,
  defaultBindings,
  detectConflicts,
  countConflicts,
  comboFromEvent,
  modifiersFromEvent,
  expandPrefix,
  prefixOfBindings,
  splitCombo,
} from '../../lib/shortcuts';
import TerminalThemeDialog from './TerminalThemeDialog.vue';

/** 自定义配色的初值副本：编辑弹窗会就地改对象，不能让它改到常量本身 */
function defaultCustomTheme() {
  return { ...CUSTOM_THEME_DEFAULT, ansi: CUSTOM_THEME_DEFAULT.ansi.slice() };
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

/** 把本地文件读成 data URL：字符串跨 contextBridge 传输比二进制稳定 */
function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('read background image failed'));
    reader.readAsDataURL(file);
  });
}

/** 上下文窗口：界面按 k token 输入（1k = 1000 token），落盘仍是 token。 */
const K_UNIT = 1000;
const MODEL_DRAG_TYPE = 'application/x-novoterminal-model';
const clampK = (n) => Math.min(AI_LIMITS.contextK[1], Math.max(AI_LIMITS.contextK[0], n));

/** 模型 ID 对应的窗口初值（k token）：只在新增、拉取和旧记录缺字段时预填，保存后以设置值为准。 */
function presetContextK(id) {
  const key = String(id || '').toLowerCase();
  const hit = AI_CONTEXT_PRESETS.find(([prefix]) => key.startsWith(prefix));
  return clampK(hit ? hit[1] : AI_CONTEXT_DEFAULT_K);
}

/** 存的始终是 token，界面按 k 输入：把任何来源都收敛成一个可显示的 k 值。 */
function contextK(tokens, id) {
  const n = Math.round(Number(tokens));
  return n > 0 ? clampK(Math.round(n / K_UNIT)) : presetContextK(id);
}

/** 输入框里的 k 值 → token：越界夹住，清空视为未填并按模型 ID 的预置兜底。 */
function toTokens(k, id) {
  const n = Math.round(Number(k));
  return (n > 0 ? clampK(n) : presetContextK(id)) * K_UNIT;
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

/** 模型窗口当前档位（k）：命中输入预设才显示具体档，否则显示默认值（0）。 */
function contextPresetK(tokens, id) {
  const k = contextK(tokens, id);
  return AI_CTX_IN_PRESETS.includes(k) ? k : 0;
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
    reasoning: { param: '', values: [] },
  };
}

/** 服务与模型的临时字段（测试状态、新增草稿）不进持久化对象；窗口一律落成明确的 token 数。 */
function cleanModel(m) {
  return {
    id: m.id,
    alias: m.alias || m.id,
    contextTokens: contextK(m.contextTokens, m.id) * K_UNIT,
    outputTokens: clampOutputTokens(m.outputTokens),
    supportImages: m.supportImages !== false,
    reasoning: {
      param: String((m.reasoning && m.reasoning.param) || '').trim(),
      values: ((m.reasoning && m.reasoning.values) || []).map((v) => String(v).trim()).filter(Boolean).slice(0, 10),
    },
  };
}

function cleanService(svc) {
  return { id: svc.id, name: String(svc.name || '').trim(), baseUrl: String(svc.baseUrl || '').trim(), apiKey: String(svc.apiKey || ''), models: (svc.models || []).map(cleanModel) };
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

export default {
  name: 'SettingsDialog',
  components: { TerminalThemeDialog },
  data() {
    return {
      saving: false,
      browsing: false,
      pickingEditor: false,
      checkingUpdate: false,
      repoUrl: import.meta.env.VITE_HOMEPAGE,
      giteeUrl: import.meta.env.VITE_GITEE || '',
      giteeReleases: import.meta.env.VITE_GITEE ? import.meta.env.VITE_GITEE + '/releases' : '',
      releasesUrl: import.meta.env.VITE_HOMEPAGE + '/releases',
      activeMenu: 'general',
      appVersion: import.meta.env.VITE_APP_VERSION || '1.0.0',
      newSvcIds: new Set(),
      permissions: AI_PERMISSIONS,
      draft: {},
      manual: {},
      /** 编辑模型弹框：svcId/modelId 定位目标行，其余是可编辑的别名与高级配置副本。 */
      modelDlg: { visible: false, svcId: '', modelId: '', alias: '', contextK: 0, outputK: 0, supportImages: true, reasoning: { param: '', values: [] } },
      /** 思考模式可选值的待输入草稿。 */
      reasonDraft: '',
      /** 模型行拖动排序：svcId + from 标记被拖行，to 是插入位置（0 ~ length），-1 表示未在拖。 */
      modelDrag: { svcId: '', from: -1, to: -1 },
      picker: { visible: false, service: null, loading: false, error: '', filter: '', rows: [] },
      /** 搜索 Key 与模型 Key 同一套展示口径：默认打码，查看前先过系统身份验证。 */
      searchKey: { visible: false, checking: false },
      /** 删除按钮 hover 提示的虚拟触发节点（按 服务|模型 存放按钮 DOM） */
      delTipRefs: shallowReactive({}),
      /** 服务商删除按钮的虚拟触发节点（按服务 id 存放按钮 DOM） */
      svcDelTipRefs: shallowReactive({}),
      searchTesting: false,
      ai: { ...AI_DEFAULTS, services: [], defaultRef: null },
      sections: [
        { id: 'general', icon: 'Setting' },
        { id: 'personalize', icon: 'Brush' },
        { id: 'ai', icon: '', svg: 'ai' },
        { id: 'shortcuts', icon: 'Operation' },
        { id: 'about', icon: 'InfoFilled' },
      ],
      themes: [{ id: 'dark' }, { id: 'light' }, { id: 'system' }],
      fonts: UI_FONTS,
      bgPresets: BG_PRESETS,
      accentPresets: ACCENT_PRESETS,
      terminalThemes: TERMINAL_THEMES,
      UI_OPACITY_MIN,
      bgCustomPredefine: ['#0f1419', '#151b23', '#1c2430', '#0c1a2b', '#1a1220', '#0e1f1c', '#f5f7fa', '#eef5fd', '#f1faf4', '#fdf8e9'],
      uploadingBg: false,
      bgViewerVisible: false,
      bgFileList: [],
      /** 终端配色编辑弹窗：seed 是打开时载入的初值 */
      termDialogVisible: false,
      termDialogSeed: null,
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
        bgImage: '',
        fontSize: 'normal',
        uiOpacity: 1,
        terminalTheme: { id: 'xshell', custom: defaultCustomTheme() },
        logTotalMb: LOG_TOTAL_DEFAULT_MB,
        fileEditor: '',
        shortcuts: defaultBindings(),
      },
      /** 快捷键分区的临时状态：搜索词与「正在录制」的键位位置 */
      scSearch: '',
      scRecorder: null,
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
          this.resetTransient();
          this.picker.visible = false;
          this.modelDlg.visible = false;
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
    themeLabel() {
      return this.$t('settings.theme.' + this.form.theme);
    },
    /** 预设按当前明暗过滤：浅色主题下选深色背景会让文本色与背景打架 */
    lightMode() {
      return this.form.theme === 'light' || (this.form.theme === 'system' && systemPrefersLight());
    },
    visiblePresets() {
      const mode = this.lightMode ? 'light' : 'dark';
      return this.bgPresets.filter((p) => p.mode === mode);
    },
    /** 主题色同样按明暗推荐：深底要亮色、浅底要深色 */
    visibleAccents() {
      const mode = this.lightMode ? 'light' : 'dark';
      return this.accentPresets.filter((p) => p.mode === mode);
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
    /** 背景图预览地址：走 novo-bg 协议，和界面里实际使用的地址完全一致 */
    bgImageSrc() {
      return backgroundImageSrc(this.form.bgImage);
    },
    /** 自定义配色行始终有内容：没编辑过就用默认那套，保证能直接选中 */
    customTheme() {
      const cur = this.form.terminalTheme || {};
      return resolveSshTheme(cur.custom || CUSTOM_THEME_DEFAULT);
    },
    /** 弹窗里的模型行，按用户输入的关键词过滤模型 ID。 */
    filteredPickRows() {
      const kw = String(this.picker.filter || '').trim().toLowerCase();
      return kw ? this.picker.rows.filter((r) => r.id.toLowerCase().includes(kw)) : this.picker.rows;
    },
    pickedCount() {
      return this.picker.rows.filter((r) => r.picked && !r.added).length;
    },
    /** 备份弹窗开着时设置表单会停在旧值；备份关掉后按最新设置重载，避免用户随手保存又覆盖回去。 */
    backupMode() {
      return store.backupDialog;
    },
    persistedSettings() {
      return store.snapshot.settings;
    },
    /** 快捷键分组：动作定义来自 lib/shortcuts.js，这里只做按搜索词过滤 */
    scGroups() {
      void store.localeTick;
      const kw = String(this.scSearch || '').trim().toLowerCase();
      return SHORTCUT_GROUPS.map((group) => ({
        id: group.id,
        items: shortcutItems().filter((item) => {
          if (item.group !== group.id) return false;
          if (!kw) return true;
          const keys = (this.form.shortcuts[item.id] || []).join(' ');
          return (t('shortcuts.' + item.id) + ' ' + keys).toLowerCase().indexOf(kw) >= 0;
        }),
      })).filter((group) => group.items.length);
    },
    scConflicts() {
      return detectConflicts(this.form.shortcuts);
    },
    scErrorCount() {
      return this.scConflicts.errors;
    },
    /** 「第 N 个页签」只暴露修饰键前缀，数字 1–9 是固定的 */
    scGridPrefix() {
      return prefixOfBindings(this.form.shortcuts['tab.switchTo']);
    },
    /** 搜索地址的占位提示：跟随当前所选服务商的默认地址，留空即生效。 */
    searchBaseUrlPlaceholder() {
      const hit = AI_SEARCH_PROVIDERS.find((p) => p.id === this.ai.search.provider);
      return hit ? hit.baseUrl : '';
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
    backupMode(v) {
      if (!v && this.visible) this.load();
    },
    /** 任何 store:changed 都会 refresh() 并按已落盘值重贴外观，弹窗开着时未保存的预览不能被它打回。 */
    persistedSettings() {
      if (this.visible) this.applyAppearance(this.form);
    },
  },
  created() {
    // 模板里引用的静态界限值：普通实例字段，不需要 Vue 观测
    this.AI_LIMITS = AI_LIMITS;
    this.CTX_IN_PRESETS = AI_CTX_IN_PRESETS;
    this.CTX_OUT_PRESETS = AI_CTX_OUT_PRESETS;
    this.AI_SEARCH_PROVIDERS = AI_SEARCH_PROVIDERS;
    this.AI_SEARCH_LIMITS = AI_SEARCH_LIMITS;
    this.AI_SEARCH_FRESHNESS = AI_SEARCH_FRESHNESS;
    this.LOG_TOTAL_MIN_MB = LOG_TOTAL_MIN_MB;
    this.LOG_TOTAL_MAX_MB = LOG_TOTAL_MAX_MB;
    // 下划线字段不会被代理到 this：背景图删除要等保存成功才落盘，先记住意图
    this._bgCleared = false;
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
    openUrl(url) {
      if (api.openExternal) api.openExternal(url).catch(() => {});
    },
    /** 手动检查必须给结果；有新版本时弹窗已由 store 打开，这里只补「没有更新」「还没有发行版」两种反馈。 */
    async checkUpdate() {
      this.checkingUpdate = true;
      try {
        const r = await checkForUpdates();
        if (r.hasUpdate) return;
        if (r.reason === 'no_release') this.$message.info(t('update.noRelease'));
        else this.$message.success(t('update.latest', { version: r.current }));
      } catch (e) {
        // 具体失败原因（哪一路、HTTP 状态）已经落在运行日志里，界面只给可操作的通用提示
        this.$message.error(t('update.checkFailed'));
      } finally {
        this.checkingUpdate = false;
      }
    },
    /** 「完全访问」跳过所有审批，与面板内切换共用同一条风险确认；取消就不改级别。 */
    setAiPermission(id) {
      if (id !== 'full' || this.ai.permission === 'full') {
        this.ai.permission = id;
        return;
      }
      this.$confirm(t('ai.fullWarn'), t('ai.fullTitle'), {
        confirmButtonText: t('ai.fullOk'),
        cancelButtonText: t('msg.cancel'),
        type: 'warning',
      }).then(() => { this.ai.permission = 'full'; }).catch(() => {});
    },
    async load() {
      // 读失败就保留当前表单：把错误当成「配置为空」会让下一次保存用默认值盖掉真实配置
      let s;
      try {
        s = unwrap(await api.getSettings());
      } catch (e) {
        this.$message.error(connectionErrorMessage(e));
        return;
      }
      if (!s) return;
      this.newSvcIds = new Set();
      this.draft = {};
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
        bgImage: s.bgImage || '',
        fontSize: ['normal', 'large', 'bold'].includes(s.fontSize) ? s.fontSize : 'normal',
        uiOpacity: this.clampedOpacity(s.uiOpacity),
        terminalTheme: {
          id: (s.terminalTheme && s.terminalTheme.id) || 'xshell',
          custom: (s.terminalTheme && s.terminalTheme.custom) || defaultCustomTheme(),
        },
        logTotalMb: this.clampedLogTotalMb(s.logTotalMb),
        fileEditor: s.fileEditor || '',
        shortcuts: resolveBindings(s.shortcuts),
      };
      // 上传组件受控列表跟随已保存的背景图重建，打开设置时就能看到缩略图
      this.bgFileList = this.form.bgImage
        ? [{ name: 'background', url: backgroundImageSrc(this.form.bgImage), uid: -1, status: 'success' }]
        : [];
      this.bgViewerVisible = false;
      const ai = s.ai || {};
      const services = (Array.isArray(ai.services) ? ai.services : []).map(cleanService);
      const ref = ai.defaultRef;
      const refOk = !!(ref && services.some((sv) => sv.id === ref.serviceId && sv.models.some((m) => m.id === ref.modelId)));
      this.manual = {};
      this.modelDlg = { visible: false, svcId: '', modelId: '', alias: '', contextK: 0, outputK: 0, supportImages: true, reasoning: { param: '', values: [] } };
      this.picker = { visible: false, service: null, loading: false, error: '', filter: '', rows: [] };
      this.ai = {
        ...AI_DEFAULTS,
        ...ai,
        permission: AI_PERMISSIONS.some((p) => p.id === ai.permission) ? ai.permission : AI_DEFAULTS.permission,
        services,
        defaultRef: refOk ? { serviceId: ref.serviceId, modelId: ref.modelId } : null,
        search: { ...AI_DEFAULTS.search, ...(ai.search || {}) },
      };
      this.ensureDrafts();
      this._bgCleared = false;
      this.applyAppearance(this.form);
      this.$nextTick(() => {
        if (this.$refs.form) this.$refs.form.clearValidate();
      });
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
      this.applyAppearance(this.form);
    },
    onTheme(id) {
      this.form.theme = id;
      // 主题切换后原来的预设可能明暗不符，这里不强行改写用户选择，交由 currentPresetId 回落默认
      this.previewAppearance();
      if (this.$refs.form) this.$refs.form.validateField('theme', () => {});
    },
    onBgPreset(id) {
      const preset = findBgPreset(id);
      this.form.bgPreset = id;
      // 预设自带明暗，选浅色预设就同时把主题切到浅色，避免文本色与背景打架
      if (preset) this.form.theme = preset.mode;
      this.previewAppearance();
      if (this.$refs.form) this.$refs.form.validateField('theme', () => {});
    },
    /** 自定义背景色：选中即切到「自定义」，主题明暗跟随底色亮度 */
    onBgCustom(color) {
      const hex = String(color || '').trim();
      if (!hex) return;
      this.form.bgCustom = hex;
      this.form.bgPreset = 'custom';
      this.form.theme = buildCustomPreset(hex).mode;
      this.previewAppearance();
      if (this.$refs.form) this.$refs.form.validateField('theme', () => {});
    },
    onFontSize() {
      this.previewAppearance();
    },
    onAccent(color) {
      this.form.accentColor = color || '';
      this.previewAppearance();
    },
    presetName(p) {
      void store.localeTick;
      return (store.snapshot.settings || {}).lang === 'en' ? p.en : p.zh;
    },
    terminalThemeName(tt) {
      void store.localeTick;
      return (store.snapshot.settings || {}).lang === 'en' ? tt.en : tt.zh;
    },
    /** 选中内置方案：保留已保存的自定义配色，切回自定义时不用重填 */
    onTerminalScheme(id) {
      const prev = this.form.terminalTheme || {};
      this.form.terminalTheme = { id, custom: prev.custom || null };
      this.previewAppearance();
    },
    /** 打开自定义配色编辑器：始终以已保存的自定义值为初值，没编辑过就是默认那套 */
    openTerminalCustom() {
      const prev = this.form.terminalTheme || {};
      this.termDialogSeed = resolveSshTheme(prev.custom || CUSTOM_THEME_DEFAULT);
      this.termDialogVisible = true;
    },
    saveTerminalCustom(colors) {
      this.form.terminalTheme = { id: 'custom', custom: colors };
      this.previewAppearance();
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
      const file = option && option.file;
      if (!file) return;
      this.uploadingBg = true;
      try {
        const dataUrl = await readFileAsDataUrl(file);
        const r = unwrap(await api.uploadBackgroundImage({ name: file.name, dataUrl }));
        if (!r || !r.name) throw new Error('empty upload result');
        this.form.bgImage = r.name;
        // 上传后默认把不透明度收到 0.9，否则背景图会被不透明面板完全挡住
        if (Number(this.form.uiOpacity) >= 0.99) this.form.uiOpacity = 0.9;
        this.bgFileList = [{ name: file.name, url: this.bgImageSrc, uid: file.uid, status: 'success' }];
        this.previewAppearance();
        this.$message.success(t('settings.bgImagePicked'));
        if (option.onSuccess) option.onSuccess(r);
      } catch (e) {
        if (option.onError) option.onError(e);
        this.$message.error(e && e.code === 'BG_TOO_LARGE' ? t('settings.bgImageTooLarge') : connectionErrorMessage(e));
      } finally {
        this.uploadingBg = false;
      }
    },
    openBgViewer() {
      if (this.form.bgImage) this.bgViewerVisible = true;
    },
    clearBgImage() {
      this.form.bgImage = '';
      this.bgFileList = [];
      this.bgViewerVisible = false;
      // 只清表单：取消设置时背景图要能回来，文件等保存成功后再删
      this._bgCleared = true;
      this.previewAppearance();
    },
    onAppearanceInput() {
      this.previewAppearance();
    },
    onLang(lang) {
      this.form.lang = lang;
      this.applyAppearance(this.form);
      if (this.$refs.form) this.$refs.form.validateField('lang', () => {});
    },
    /* ---------------- 快捷键分区 ---------------- */

    scParts(combo) {
      // 显示层把方向键换回箭头，存的值仍是 ASCII 名字（Up/Down…），只影响展示
      const view = { Up: '↑', Down: '↓', Left: '←', Right: '→' };
      return splitCombo(combo).map((part) => view[part] || part);
    },
    isScRecording(id, slot) {
      return !!this.scRecorder && this.scRecorder.id === id && this.scRecorder.slot === slot;
    },
    /** Esc 无法录制（录制中按 Esc 表示取消），所以这个键位固定不可改 */
    scLocked(id) {
      return id === 'content.dismiss';
    },
    scBucket(id) {
      return this.scConflicts.byItem.get(id) || null;
    },
    scHardConflict(id) {
      const bucket = this.scBucket(id);
      return !!(bucket && bucket.error.length);
    },
    scConflictText(id) {
      void store.localeTick;
      const bucket = this.scBucket(id);
      if (!bucket) return '';
      const list = bucket.error.length ? bucket.error : bucket.warn;
      if (!list.length) return '';
      const names = list[0].others.map((oid) => t('shortcuts.' + oid)).join(t('shortcuts.listSep'));
      return t(bucket.error.length ? 'shortcuts.conflictHard' : 'shortcuts.conflictSoft', {
        key: list[0].combo,
        names,
      });
    },
    scRowClass(id) {
      const bucket = this.scBucket(id);
      if (!bucket) return '';
      if (bucket.error.length) return 'conflict-error';
      if (bucket.warn.length) return 'conflict-warn';
      return '';
    },
    /** 点键位开始录制：窗口捕获阶段拦键，避免落到输入框或终端里 */
    startScRecord(id, slot) {
      if (this.scLocked(id)) return;
      this.stopScRecord();
      this.scRecorder = { id, slot };
      this._scKeyHandler = (e) => this.onScRecordKey(e);
      this._scKeyUpHandler = (e) => this.onScRecordKeyUp(e);
      window.addEventListener('keydown', this._scKeyHandler, true);
      window.addEventListener('keyup', this._scKeyUpHandler, true);
      // 点到键位以外就放弃录制，否则下一次按键会被录制器吃掉
      this._scClickHandler = (ev) => {
        if (ev.target && ev.target.closest && ev.target.closest('.sc-keys')) return;
        this.stopScRecord();
      };
      document.addEventListener('pointerdown', this._scClickHandler, true);
    },
    /**
     * 清掉本次留下的临时状态：这些都是「点了但没保存」的东西，
     * 重开弹窗时还留着等于把上一次的编辑带进来。
     */
    resetTransient() {
      this.stopScRecord();
      this.scSearch = '';
      this.reasonDraft = '';
      this.modelDrag = { svcId: '', from: -1, to: -1 };
      this.searchKey = { visible: false, checking: false };
      this.searchTesting = false;
      this.termDialogVisible = false;
      this.termDialogSeed = null;
      this.uploadingBg = false;
      this.browsing = false;
      this.pickingEditor = false;
      this.checkingUpdate = false;
      // 悬停提示挂在按钮 DOM 上，弹窗重建后旧节点已经没用了
      for (const k of Object.keys(this.delTipRefs)) delete this.delTipRefs[k];
      for (const k of Object.keys(this.svcDelTipRefs)) delete this.svcDelTipRefs[k];
    },
    stopScRecord() {
      if (this._scKeyHandler) window.removeEventListener('keydown', this._scKeyHandler, true);
      if (this._scKeyUpHandler) window.removeEventListener('keyup', this._scKeyUpHandler, true);
      if (this._scClickHandler) document.removeEventListener('pointerdown', this._scClickHandler, true);
      this._scKeyHandler = null;
      this._scKeyUpHandler = null;
      this._scClickHandler = null;
      this._scLastMods = '';
      this.scRecorder = null;
    },
    onScRecordKey(e) {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.metaKey) {
        this.stopScRecord();
        return;
      }
      if ((e.key === 'Backspace' || e.key === 'Delete') && !e.ctrlKey && !e.altKey && !e.metaKey) {
        this.stopScRecord();
        return;
      }
      const rec = this.scRecorder;
      // 前缀模式：只取修饰键。纯修饰键按下时先不停手，否则 Ctrl 一按就定稿，Alt 永远加不进去
      if (rec && rec.slot === 'prefix') {
        if (['Control', 'Shift', 'Alt', 'Meta'].indexOf(e.key) >= 0) {
          this._scLastMods = modifiersFromEvent(e);
          return;
        }
        const mods = modifiersFromEvent(e) || this._scLastMods;
        if (!mods) {
          this.$message.warning(t('shortcuts.needModifier'));
          return;
        }
        this.applyScPrefix(mods);
        return;
      }
      const combo = comboFromEvent(e);
      if (combo) this.setScCombo(combo);
    },
    applyScPrefix(prefix) {
      const rec = this.scRecorder;
      if (!rec) return;
      const expanded = expandPrefix(prefix);
      if (!expanded.length) return;
      this.form.shortcuts = { ...this.form.shortcuts, [rec.id]: expanded };
      this.stopScRecord();
      if (countConflicts(this.form.shortcuts)) this.$message.warning(t('shortcuts.conflictWarn'));
    },
    /** 松开最后一个修饰键即确认前缀，这样「按下 Ctrl+Alt 再松手」就能完成录制 */
    onScRecordKeyUp(e) {
      const rec = this.scRecorder;
      if (!rec || rec.slot !== 'prefix') return;
      if (['Control', 'Shift', 'Alt', 'Meta'].indexOf(e.key) < 0) return;
      if (e.ctrlKey || e.altKey || e.shiftKey || e.metaKey) return;
      const mods = this._scLastMods || modifiersFromEvent(e);
      if (!mods) return;
      e.preventDefault();
      this.applyScPrefix(mods);
    },
    setScCombo(combo) {
      const rec = this.scRecorder;
      if (!rec) return;
      const next = (this.form.shortcuts[rec.id] || []).slice();
      next[rec.slot] = combo;
      this.form.shortcuts = { ...this.form.shortcuts, [rec.id]: next };
      this.stopScRecord();
      if (countConflicts(this.form.shortcuts)) this.$message.warning(t('shortcuts.conflictWarn'));
    },
    resetScItem(id) {
      this.stopScRecord();
      const base = defaultBindings();
      this.form.shortcuts = { ...this.form.shortcuts, [id]: base[id] };
    },
    resetScAll() {
      this.stopScRecord();
      this.form.shortcuts = defaultBindings();
      this.$message.success(t('shortcuts.resetDone'));
    },
    detectScConflicts() {
      const result = detectConflicts(this.form.shortcuts);
      if (result.errors) {
        this.$message.error(t('shortcuts.conflictCount', { n: result.errors }));
        return;
      }
      let soft = 0;
      result.byItem.forEach((bucket) => {
        soft += bucket.warn.length;
      });
      this.$message.success(t(soft ? 'shortcuts.conflictSoftOnly' : 'shortcuts.conflictNone', { n: soft }));
    },
    async browse() {
      if (!api.browseDataPath) {
        this.$message.warning(t('msg.needElectron'));
        return;
      }
      this.browsing = true;
      try {
        const s = unwrap(await api.browseDataPath());
        if (s && s.dataPath) this.form.dataPath = s.dataPath;
        await refresh();
      } catch (e) {
        this.$message.error(connectionErrorMessage(e));
      } finally {
        this.browsing = false;
      }
    },
    /** 浏览只收可执行程序，主进程选完即判；输入框只读，遗留或导入的坏值仍由点「编辑文件」那次如实报错。 */
    async browseEditor() {
      if (!api.browseFileEditor) {
        this.$message.warning(t('msg.needElectron'));
        return;
      }
      this.pickingEditor = true;
      try {
        const r = unwrap(await api.browseFileEditor());
        if (r && r.path) this.form.fileEditor = r.path;
      } catch (e) {
        this.$message.error(connectionErrorMessage(e));
      } finally {
        this.pickingEditor = false;
      }
    },
    /* ---- AI 服务与模型：与终端面板共用同一份 settings.ai ---- */
    ensureDrafts() {
      for (const svc of this.ai.services) {
        if (!this.draft[svc.id]) this.draft[svc.id] = newModelDraft();
      }
    },
    addService() {
      const id = 'svc-' + crypto.randomUUID();
      this.ai.services = [...this.ai.services, { id, name: '', baseUrl: '', apiKey: '', models: [] }];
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
      this.searchKey.checking = true;
      try {
        const r = unwrap(await api.verifySystemAuth(t('auth.viewKeyReason')));
        if (r && r.ok) {
          this.searchKey.visible = true;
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
        this.searchKey.checking = false;
      }
    },
    /** 搜索测试：按当前所选服务商发一条真实查询，成功与否都用提示条给出。 */
    async testSearch() {
      if (this.searchTesting) return;
      if (!String(this.ai.search.apiKey || '').trim()) {
        this.$message.warning(t('settings.ai.searchTestNeedKey'));
        return;
      }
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
        this.$message.success(t('settings.ai.testOk', { ms: Date.now() - started }));
      } catch (e) {
        this.$message.error(this.aiErrorText(e));
      } finally {
        this.searchTesting = false;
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
        contextK: contextPresetK(model.contextTokens, model.id),
        outputK: outputK(model.outputTokens),
        supportImages: model.supportImages !== false,
        reasoning: {
          param: String((model.reasoning && model.reasoning.param) || ''),
          values: ((model.reasoning && model.reasoning.values) || []).slice(),
        },
      };
      this.reasonDraft = '';
    },
    addReasonValue() {
      const v = String(this.reasonDraft || '').trim();
      if (!v) return;
      if (this.modelDlg.reasoning.values.includes(v)) {
        this.$message.warning(t('settings.ai.reasonValueExists'));
        return;
      }
      this.modelDlg.reasoning.values.push(v);
      this.reasonDraft = '';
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
      model.reasoning = {
        param: String(dlg.reasoning.param || '').trim(),
        values: dlg.reasoning.values.map((v) => String(v).trim()).filter(Boolean).slice(0, 10),
      };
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
        const r = unwrap(await api.aiTest({ baseUrl: svc.baseUrl, apiKey: svc.apiKey, model: model.id, requireModel: true }));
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
      try {
        const r = unwrap(await api.aiModels({ baseUrl: svc.baseUrl, apiKey: svc.apiKey }));
        // 网关回什么 ID 都有可能：含空格或超长的 ID 主进程收不下，别让用户勾一个存不进去的
        this.picker.rows = (r.models || [])
          .filter((id) => MODEL_ID_RE.test(String(id)))
          .map((id) => ({ id, added: existing.has(id), picked: false }));
      } catch (e) {
        this.picker.error = this.aiErrorText(e);
      } finally {
        this.picker.loading = false;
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
        const r = unwrap(await api.aiTest({ baseUrl: svc.baseUrl, apiKey: svc.apiKey, model: svc.models[0] ? svc.models[0].id : '' }));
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
    aiPayload() {
      const temp = Number(this.ai.temperature);
      const services = this.ai.services.filter((svc) => !isEmptyService(svc)).map(cleanService);
      const ref = this.ai.defaultRef;
      // 默认模型必须指向仍然存在的模型，删掉服务商后留下的悬空引用在这里断掉
      const refOk = !!(ref && services.some((sv) => sv.id === ref.serviceId && sv.models.some((m) => m.id === ref.modelId)));
      return {
        enabled: !!this.ai.enabled,
        permission: this.ai.permission,
        readScreen: !!this.ai.readScreen,
        commandTimeoutSec: Number(this.ai.commandTimeoutSec) || AI_DEFAULTS.commandTimeoutSec,
        maxTurns: Number(this.ai.maxTurns) || AI_DEFAULTS.maxTurns,
        temperature: Number.isFinite(temp) ? temp : AI_DEFAULTS.temperature,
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
      this.ai.search.baseUrl = '';
    },

    /** 备份的系统身份验证就在点这颗按钮时做完，弹窗内的导出/导入不再重复认证。 */
    async openBackup(mode) {
      if (!api.verifySystemAuth) {
        this.$message.error(t('auth.needElectron'));
        return;
      }
      try {
        const r = unwrap(await api.verifySystemAuth(t(mode === 'import' ? 'auth.importReason' : 'auth.exportReason')));
        if (!r || !r.ok) {
          this.authFriendlyError(r);
          return;
        }
      } catch (e) {
        this.authFriendlyError(e);
        return;
      }
      store.backupDialog = mode;
    },
    /** 身份验证错误码优先翻成产品文案，没有对应译文时回退原始 message。 */
    authFriendlyError(e) {
      const code = (e && e.code) || '';
      const msg = (e && e.message) || '';
      let text;
      if (/Canceled|UserCanceled/i.test(code) || /已取消|Canceled/i.test(msg)) text = t('auth.canceled');
      else if (/NotConfigured/i.test(code) || /未配置身份验证|Hello/i.test(msg)) text = t('auth.notConfigured');
      else text = msg || t('auth.failed');
      this.$message.error(text);
    },
    /** 保存前收尾：开着的模型编辑弹框一并提交（原行内编辑也是点保存即生效），手输框残留的 ID 必须先生效或清空。 */
    commitPendingAi() {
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
    checkAiServices() {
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
    /** 明文 HTTP 不拦（内网网关确实这么部署），但要提醒 Key 和命令内容会被窃听。 */
    isInsecureUrl(url) {
      return /^http:\/\//i.test(String(url || '').trim());
    },
    save() {
      this.$refs.form.validate(async (valid) => {
        if (!valid) {
          this.activeMenu = 'general';
          return;
        }
        if (!this.commitPendingAi() || !this.checkAiServices()) {
          this.activeMenu = 'ai';
          return;
        }
        // 硬冲突（同一组合键落在会同时生效的两个动作上）不允许保存，先让用户改掉
        if (countConflicts(this.form.shortcuts)) {
          this.activeMenu = 'shortcuts';
          this.$message.error(t('shortcuts.conflictBlock'));
          return;
        }
        this.saving = true;
        try {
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
              bgImage: this.form.bgImage || '',
              fontSize: this.form.fontSize || 'normal',
              uiOpacity: this.clampedOpacity(this.form.uiOpacity),
              terminalTheme: this.form.terminalTheme,
              logTotalMb: this.clampedLogTotalMb(this.form.logTotalMb),
              fileEditor: this.form.fileEditor,
              shortcuts: this.form.shortcuts,
              ai: this.aiPayload(),
            })
          );
          await refresh();
          // 背景图是保存成功后才真正删文件：取消设置时旧图还要能回来
          if (this._bgCleared && !this.form.bgImage && api.clearBackgroundImage) {
            this._bgCleared = false;
            api.clearBackgroundImage().catch(() => {});
          }
          this.applyAppearance(this.form);
          this.$message.success(t('msg.settingsSaved'));
          this.visible = false;
        } catch (e) {
          this.$message.error(connectionErrorMessage(e));
        } finally {
          this.saving = false;
        }
      });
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
  width: 148px;
  padding-right: 10px;
  border-right: 1px solid var(--border);
}
.nav-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 9px 12px;
  margin-bottom: 4px;
  background: none;
  border: none;
  border-radius: 6px;
  color: var(--text-2);
  font-size: calc(13px * var(--fs-scale));
  text-align: left;
  cursor: pointer;
}
.nav-item:hover {
  background: var(--bg-hover);
}
.nav-item.on {
  background: var(--bg-hover);
  color: var(--accent);
  font-weight: 600;
}
/* ---------- 快捷键分区 ---------- */
.sc-toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--border);
}
.sc-search {
  max-width: 260px;
}
/* 相邻按钮沿用 Element Plus 默认的 12px 间距，不再叠加 gap */
.sc-toolbar-right {
  margin-left: auto;
  display: flex;
  align-items: center;
}
.sc-group-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 14px 0 2px;
  padding: 0 4px;
}
.sc-group-title {
  font-size: calc(12px * var(--fs-scale));
  font-weight: 600;
  color: var(--text-2);
}
.sc-group-count {
  min-width: 16px;
  padding: 0 5px;
  border-radius: 8px;
  background: var(--bg-elevated);
  color: var(--text-3);
  font-size: calc(10px * var(--fs-scale));
  line-height: 16px;
  text-align: center;
}
.sc-group-scope {
  margin-left: auto;
  padding: 1px 6px;
  border: 1px solid var(--border);
  border-radius: 3px;
  color: var(--text-3);
  font-size: calc(10px * var(--fs-scale));
}
.sc-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 7px 8px;
  border-radius: 6px;
  min-height: 44px;
}
.sc-row:hover {
  background: var(--bg-hover);
}
.sc-row.conflict-error {
  background: rgba(245, 108, 108, 0.1);
  box-shadow: inset 0 0 0 1px rgba(245, 108, 108, 0.5);
}
.sc-row.conflict-warn {
  background: rgba(230, 162, 60, 0.1);
  box-shadow: inset 0 0 0 1px rgba(230, 162, 60, 0.42);
}
.sc-main {
  flex: 1;
  min-width: 0;
}
.sc-name {
  font-size: calc(13px * var(--fs-scale));
  color: var(--text);
}
.sc-conflict-text {
  margin-top: 2px;
  font-size: calc(11px * var(--fs-scale));
  color: var(--danger);
}
.sc-conflict-text.warn {
  color: var(--warning);
}
.sc-keys {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 4px;
  max-width: 420px;
}
.sc-key-btn {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px 4px;
  background: none;
  border: 1px solid transparent;
  border-radius: 4px;
  cursor: pointer;
}
.sc-key-btn:hover {
  border-color: var(--border);
  background: var(--bg-elevated);
}
.sc-key-btn:disabled {
  cursor: default;
}
.sc-kbd {
  min-width: 20px;
  padding: 2px 5px;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  border-bottom-width: 2px;
  border-radius: 4px;
  color: var(--text-2);
  font-family: ui-monospace, Consolas, monospace;
  font-size: calc(11px * var(--fs-scale));
  line-height: 14px;
  text-align: center;
}
.sc-plus {
  color: var(--text-3);
  font-size: calc(10px * var(--fs-scale));
}
.sc-unset {
  padding: 2px 8px;
  border: 1px dashed var(--border);
  border-radius: 4px;
  color: var(--text-3);
  font-size: calc(11px * var(--fs-scale));
}
.sc-rec {
  min-width: 108px;
  padding: 3px 10px;
  border: 1px dashed var(--accent);
  border-radius: 4px;
  background: var(--accent-soft);
  color: var(--accent);
  font-size: calc(11px * var(--fs-scale));
  text-align: center;
}
.sc-alts {
  display: flex;
  align-items: center;
  gap: 4px;
  padding-left: 6px;
  margin-left: 2px;
  border-left: 1px dashed var(--border);
}
.sc-alt-label {
  font-size: calc(10px * var(--fs-scale));
  color: var(--text-3);
}
.sc-grid {
  display: grid;
  grid-template-columns: repeat(5, auto);
  gap: 4px;
}
.sc-grid .sc-key-btn {
  padding: 1px 3px;
}
.sc-slot {
  display: inline-flex;
  align-items: center;
}
.sc-slot .sc-kbd {
  color: var(--text-3);
}
.sc-grid .sc-kbd {
  min-width: 18px;
  padding: 1px 4px;
  font-size: calc(10px * var(--fs-scale));
}
.sc-reset {
  margin-left: 2px;
  color: var(--text-3);
}
.sc-empty {
  padding: 32px 0;
  text-align: center;
  color: var(--text-3);
  font-size: calc(12px * var(--fs-scale));
}
.settings-body {
  flex: 1;
  min-width: 0;
  padding-left: 20px;
  height: 100%;
  overflow-y: auto;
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
.path-row {
  display: flex;
  gap: 8px;
  width: 100%;
  max-width: 560px;
}
.path-row .el-input {
  flex: 1;
}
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
/* ---------- 个性化：背景预设 / 主题色共用同一套色块网格 ---------- */
.swatch-grid {
  display: grid;
  /* 固定 5 列：每套 9 个预设 + 自定义正好排满两行，第二行末尾是自定义色块 */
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
  border-radius: 8px;
  color: var(--text-2);
  font-size: calc(11px * var(--fs-scale));
  cursor: pointer;
}
.swatch-cell:hover { background: var(--bg-hover); }
.swatch-cell.on { border-color: var(--accent); color: var(--accent); }
.swatch {
  display: block;
  width: 100%;
  height: 26px;
  border: 1px solid var(--border);
  border-radius: 5px;
  overflow: hidden;
}
.swatch-inner {
  display: block;
  width: 55%;
  height: 100%;
  margin-left: 45%;
}
.swatch-name { line-height: 1.2; white-space: nowrap; }
/* 自定义色块：色块本身就是取色器的触发区，点哪儿都能打开取色面板 */
.swatch-cell-custom { cursor: default; }
.swatch-cell-custom .swatch {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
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
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-elevated);
  color: var(--text-2);
  cursor: pointer;
  outline: none;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}
.term-item:hover { border-color: var(--text-3); }
.term-item:focus-visible { border-color: var(--accent); }
.term-item.on {
  border-color: var(--accent);
  box-shadow: inset 0 0 0 1px var(--accent);
  color: var(--text);
}
/* 缩略图底色用方案自身的背景色，色块是它的 16 个 ANSI 色（8 列两行） */
.term-preview {
  flex: none;
  display: grid;
  grid-template-columns: repeat(8, 11px);
  gap: 2px;
  padding: 4px;
  border: 1px solid var(--border);
  border-radius: 5px;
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
  font-size: calc(12.5px * var(--fs-scale));
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
/* 自定义行的编辑入口：与侧栏/路径栏同款图标按钮，只有点它才进配色编辑弹窗 */
.term-edit {
  flex: none;
  width: 26px;
  height: 26px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-panel);
  color: var(--text-2);
  font-size: calc(14px * var(--fs-scale));
  cursor: pointer;
  outline: none;
  transition: color 0.15s, border-color 0.15s;
}
.term-edit:hover,
.term-edit:focus-visible {
  color: var(--accent);
  border-color: var(--accent);
}
.term-check {
  flex: none;
  color: var(--accent);
  font-size: calc(14px * var(--fs-scale));
}
.mono { font-family: Consolas, "Courier New", monospace; }
.svc-list { display: flex; flex-direction: column; gap: 10px; width: 100%; min-width: 0; }
/* 卡片要撑满整列，末尾的「添加服务商」按钮只按内容宽 */
.svc-list > .el-button { align-self: flex-start; }
.svc-card { background: var(--bg-elevated); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; }
.svc-card.is-bad { border-color: var(--danger); }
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
.svc-field { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.svc-field > span { font-size: calc(11px * var(--fs-scale)); color: var(--text-3); }
.svc-warn { color: var(--warning); }
.svc-models { margin-top: 10px; padding-top: 8px; border-top: 1px dashed var(--border); }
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
.model-cols { padding: 0 0 5px; border-bottom: 1px solid var(--border); font-size: calc(10.5px * var(--fs-scale)); letter-spacing: 0.4px; color: var(--text-3); }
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
.model-id { color: var(--text); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.model-alias { color: var(--text-2); font-size: calc(11.5px * var(--fs-scale)); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* 操作列四颗图标钮统一尺寸与间距，整组在列内居中；星星与其他按钮同规格 */
.model-ops { display: flex; align-items: center; justify-content: center; gap: 8px; min-width: 0; }
.model-op { width: 20px; height: 20px; margin: 0; padding: 0; font-size: calc(15px * var(--fs-scale)); color: var(--text-3); }
.model-op :deep(.el-icon) { font-size: calc(15px * var(--fs-scale)); }
.model-star.on { color: #e6a23c; }
/* hover 规则要压过 .model-op 的基础色，统一提亮；删除用警示色提示不可逆 */
.model-op:hover, .model-star:hover { color: var(--accent); }
.model-star.on, .model-star.on:hover { color: #e6a23c; }
.model-op.model-del:hover { color: var(--danger); }
.model-empty { font-size: calc(11.5px * var(--fs-scale)); color: var(--text-3); padding: 2px 0 4px; }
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
.model-round.is-ok:hover { background: rgba(103, 194, 58, 0.16); }
.model-round.is-no:hover { background: rgba(245, 108, 108, 0.16); }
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
  font-size: calc(10.5px * var(--fs-scale));
  letter-spacing: 0.4px;
  color: var(--text-3);
}
.pick-row.added { opacity: 0.55; }
.pick-row :deep(.el-checkbox) { margin-right: 0; }
.pick-cell { display: flex; align-items: center; gap: 8px; min-width: 0; }
.pick-id { color: var(--text); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pick-added { font-size: calc(10px * var(--fs-scale)); color: var(--text-3); flex: none; }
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
/* 需要横排的单选组：关闭行为、命令审批级别，窄窗口下也不折行 */
.el-radio-group.radio-row { display: flex; flex-direction: row; flex-wrap: nowrap; align-items: center; gap: 20px; }
.el-radio-group.radio-row .el-radio { margin-right: 0; white-space: nowrap; }
.mdlg-reason { display: flex; flex-direction: column; gap: 8px; }
.mdlg-reason-param { display: flex; align-items: center; gap: 10px; }
.mdlg-reason-param > span { flex: none; width: 72px; font-size: calc(12px * var(--fs-scale)); color: var(--text-2); }
.mdlg-reason-param .el-input { flex: 1; min-width: 0; }
.mdlg-tags { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; flex: 1; min-width: 0; }
.mdlg-tags .el-input { flex: 1; min-width: 150px; }
/* Element Plus 的 radio-group 是 inline-flex，竖排要在容器上改方向；radio 自带 32px 行高 */
.el-radio-group { display: inline-flex; flex-direction: column; align-items: flex-start; }
.el-radio-group .el-radio { margin-right: 0; }
.el-radio-group .el-radio .el-icon { color: var(--text-3); cursor: help; }
.el-radio-group .el-radio .el-icon:hover { color: var(--accent); }
.zoom-row .el-slider {
  flex: 1;
  min-width: 0;
}
.zoom-val {
  flex: none;
  width: 44px;
  text-align: right;
  font-size: calc(12px * var(--fs-scale));
  color: var(--text-2);
}
.about-hero {
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 22px 20px;
  text-align: center;
}
.about-logo {
  width: 52px;
  height: 52px;
  border-radius: 12px;
  background: var(--accent-soft);
  display: flex;
  align-items: center;
  justify-content: center;
  margin: 0 auto 14px;
}
.about-logo img {
  width: 30px;
  height: 30px;
}
.about-title {
  font-size: calc(18px * var(--fs-scale));
  font-weight: 600;
  letter-spacing: 0.3px;
  font-family: Consolas, "JetBrains Mono", monospace;
  color: var(--text);
}
.about-ver {
  font-size: calc(11px * var(--fs-scale));
  color: var(--text-3);
  margin-left: 6px;
  font-weight: 400;
}
.about-desc {
  margin-top: 8px;
  font-size: calc(12.5px * var(--fs-scale));
  color: var(--text-2);
  line-height: 1.6;
}
.about-card {
  background: var(--bg-panel);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 15px 18px;
  margin-top: 12px;
}
.about-card-title {
  font-size: calc(11px * var(--fs-scale));
  font-weight: 600;
  color: var(--text-3);
  text-transform: uppercase;
  letter-spacing: 1px;
  margin-bottom: 12px;
  display: flex;
  align-items: center;
  gap: 8px;
}
.about-card-title::before {
  content: '';
  width: 3px;
  height: 12px;
  background: var(--accent);
  border-radius: 2px;
}
.about-info {
  display: grid;
  grid-template-columns: 86px 1fr;
  gap: 7px 14px;
  font-size: calc(12px * var(--fs-scale));
}
.about-info dt {
  color: var(--text-3);
  text-align: right;
  white-space: nowrap;
}
.about-info dd {
  color: var(--text-2);
  display: flex;
  align-items: center;
  gap: 6px;
}
.about-badge {
  display: inline-block;
  font-size: calc(10.5px * var(--fs-scale));
  padding: 1.5px 6px;
  border-radius: 3px;
  background: var(--accent-soft);
  color: var(--accent);
  font-family: Consolas, monospace;
}
.about-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--accent);
  text-decoration: none;
  cursor: pointer;
}
.about-links {
  display: flex;
  align-items: center;
  gap: 14px;
  flex-wrap: wrap;
}
.menu-src {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.about-link:hover {
  text-decoration: underline;
}
.about-actions {
  display: flex;
  gap: 10px;
  justify-content: center;
  margin-top: 14px;
}
.brand {
  flex: 0 0 auto;
  width: 16px;
  height: 16px;
  object-fit: contain;
}
/* GitHub 原色为黑，深色主题反相为白以保证可见 */
.brand-github {
  filter: invert(1);
}
html.theme-light .brand-github {
  filter: none;
}
.about-footer {
  margin-top: 14px;
  text-align: center;
  font-size: calc(11px * var(--fs-scale));
  color: var(--text-3);
  line-height: 1.7;
}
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

<!-- 气泡框 teleport 到 body，scoped 样式打不到；确认框（popconfirm）关闭淡出改为即时消失 -->
<style>
.el-popper:has(.el-popconfirm).el-fade-in-linear-leave-active { transition-duration: 0s; }
</style>
