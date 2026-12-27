<template>
  <div class="hw-assets">
    <div class="stat-big">
      <span class="num">{{ assetCount }}</span>
      <span class="unit">{{ $t('home.assets') }} · {{ groups.length }} {{ $t('home.groups') }}</span>
    </div>
    <div class="stat-chips" ref="chipsEl">
      <span v-for="row in visibleTypes" :key="row.id" class="chip">
        <span class="type-dot" :style="{ background: row.color }"></span>
        <el-icon v-if="row.glyph" class="os-icon"><component :is="row.glyph" /></el-icon>
        <span v-else class="os-icon" :class="'os-' + row.id" v-html="iconSvg(row.id)"></span>
        {{ $t(row.nameKey) }} <b>{{ row.count }}</b>
      </span>
      <el-tooltip v-if="hiddenTypes.length" placement="top">
        <template #content>
          <div>
            <div v-for="row in hiddenTypes" :key="row.id" class="chip-more-row">
              <span class="type-dot" :style="{ background: row.color }"></span>
              {{ $t(row.nameKey) }} <b>{{ row.count }}</b>
            </div>
          </div>
        </template>
        <span class="chip chip-more">+{{ hiddenTypes.length }}</span>
      </el-tooltip>
    </div>
    <div class="stat-chips stat-chips-measure" ref="measureEl" aria-hidden="true">
      <span v-for="row in typeRows" :key="row.id" class="chip">
        <span class="type-dot" :style="{ background: row.color }"></span>
        <el-icon v-if="row.glyph" class="os-icon"><component :is="row.glyph" /></el-icon>
        <span v-else class="os-icon" :class="'os-' + row.id" v-html="iconSvg(row.id)"></span>
        {{ $t(row.nameKey) }} <b>{{ row.count }}</b>
      </span>
    </div>
    <div class="pie-wrap"><div ref="pieEl" class="os-pie-chart"></div></div>
  </div>
</template>

<script>
import * as echarts from 'echarts/core';
import { PieChart } from 'echarts/charts';
import { TooltipComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import { store } from '@/src/store';
import { ASSET_ICONS, assetIcon, assetIconGlyph } from '@/src/constants';
import { t } from '@/src/i18n';

echarts.use([PieChart, TooltipComponent, CanvasRenderer]);

const TYPE_COLORS = {
  win: '#3b82f6',
  mac: '#909399',
  linux: '#34d399',
  router: '#f59e0b',
  nas: '#a78bfa',
  firewall: '#f43f5e',
  generic: '#64748b',
};
const TYPE_COLOR_CYCLE = ['#38bdf8', '#c084fc', '#2dd4bf', '#fb923c', '#e879f9', '#818cf8', '#facc15'];
const CHIP_MAX_ROWS = 2;

function typeColor(id, index) {
  if (Object.prototype.hasOwnProperty.call(TYPE_COLORS, id)) return TYPE_COLORS[id];
  return TYPE_COLOR_CYCLE[index % TYPE_COLOR_CYCLE.length];
}

export default {
  name: 'HomeAssetsWidget',
  data() {
    return { chipLimit: null };
  },
  computed: {
    groups() {
      return store.snapshot.groups || [];
    },
    localeTick() {
      return store.localeTick;
    },
    themeTick() {
      return store.themeTick;
    },
    assetCount() {
      return this.groups.reduce((s, g) => s + g.nodes.length, 0);
    },
    iconStats() {
      const counts = {};
      ASSET_ICONS.forEach((ic) => {
        counts[ic.id] = 0;
      });
      this.groups.forEach((g) =>
        g.nodes.forEach((n) => {
          if (counts[n.icon] != null) counts[n.icon]++;
        })
      );
      return counts;
    },
    typeRows() {
      return ASSET_ICONS.map((ic, i) => ({
        id: ic.id,
        nameKey: ic.nameKey,
        glyph: assetIconGlyph(ic.id),
        count: this.iconStats[ic.id],
        color: typeColor(ic.id, i),
      }));
    },
    visibleTypes() {
      return this.chipLimit === null ? this.typeRows : this.typeRows.slice(0, this.chipLimit);
    },
    hiddenTypes() {
      return this.chipLimit === null ? [] : this.typeRows.slice(this.chipLimit);
    },
    pieSignature() {
      return [this.assetCount, Object.values(this.iconStats).join(','), this.localeTick, this.themeTick].join('|');
    },
  },
  watch: {
    pieSignature() {
      this.renderPie();
      this.$nextTick(this.measureChips);
    },
  },
  mounted() {
    this.$nextTick(() => {
      this.initPie();
      this.measureChips();
    });
    window.addEventListener('resize', this.resizePie);
    if (window.ResizeObserver) {
      this._chipsRO = new ResizeObserver(() => this.measureChips());
      this._chipsRO.observe(this.$refs.chipsEl);
    }
  },
  beforeUnmount() {
    window.removeEventListener('resize', this.resizePie);
    if (this._chipsRO) {
      try {
        this._chipsRO.disconnect();
      } catch (_) {}
      this._chipsRO = null;
    }
    if (this._pieRO) {
      try {
        this._pieRO.disconnect();
      } catch (_) {}
      this._pieRO = null;
    }
    if (this._pie) {
      try {
        this._pie.dispose();
      } catch (_) {}
      this._pie = null;
    }
  },
  methods: {
    iconSvg(icon) {
      return assetIcon(icon);
    },
    themeTokens() {
      // 图表颜色直接从当前生效的 CSS 变量读，预设/主题色/深浅切换都自动跟随，不再写死两套值
      const cs = getComputedStyle(document.documentElement);
      const read = (name, fallback) => (cs.getPropertyValue(name) || '').trim() || fallback;
      return {
        text: read('--text', '#e8eef6'),
        text3: read('--text-3', '#67748a'),
        track: read('--bg-hover', 'rgba(148, 163, 184, 0.18)'),
        panel: read('--bg-elevated-solid', '#1b222b'),
        border: read('--border', '#262d36'),
        mono: '"Cascadia Mono", "Cascadia Code", Consolas, ui-monospace, monospace',
      };
    },
    initPie() {
      const el = this.$refs.pieEl;
      if (!el) return;
      if (this._pie) {
        try {
          this._pie.dispose();
        } catch (_) {}
      }
      this.fitPieSquare();
      this._pie = echarts.init(el);
      this.renderPie();
      if (window.ResizeObserver) {
        try {
          if (this._pieRO) this._pieRO.disconnect();
        } catch (_) {}
        this._pieRO = new ResizeObserver(() => this.resizePie());
        this._pieRO.observe(el.parentElement || el);
      }
    },
    fitPieSquare() {
      const el = this.$refs.pieEl;
      if (!el) return 168;
      const host = el.parentElement || el;
      const size = Math.max(96, Math.min(200, Math.min(host.clientWidth || 200, host.clientHeight || 200)));
      el.style.width = `${size}px`;
      el.style.height = `${size}px`;
      return size;
    },
    measureChips() {
      const el = this.$refs.measureEl;
      if (!el || !el.children.length) return;
      const chips = [...el.children];
      const rows = [...new Set(chips.map((c) => c.offsetTop))].sort((a, b) => a - b);
      if (rows.length <= CHIP_MAX_ROWS) {
        this.chipLimit = chips.length;
        return;
      }
      const fitted = chips.filter((c) => c.offsetTop <= rows[CHIP_MAX_ROWS - 1]).length;
      this.chipLimit = Math.max(1, fitted - 1);
    },
    renderPie() {
      this.$nextTick(() => {
        if (!this._pie) {
          this.initPie();
          return;
        }
        const th = this.themeTokens();
        const assetsLabel = t('home.assets');
        const total = this.assetCount;
        const raw = this.typeRows.map((row) => ({
          name: t(row.nameKey),
          value: row.count || NaN,
          itemStyle: { color: row.color },
        }));
        const pieData = total ? raw : [{ name: '—', value: 1, itemStyle: { color: th.track } }, ...raw];
        const size = this.fitPieSquare();
        this._pie.resize({ width: size, height: size });
        this._pie.setOption(
          {
            backgroundColor: 'transparent',
            tooltip: {
              trigger: 'item',
              backgroundColor: th.panel,
              borderColor: th.border,
              textStyle: { color: th.text, fontSize: 12 },
              formatter(p) {
                if (!total) return '—';
                return `${p.name}<br/>${p.value} · ${p.percent}%`;
              },
            },
            series: [
              {
                type: 'pie',
                radius: ['62%', '74%'],
                center: ['50%', '50%'],
                minAngle: 6,
                avoidLabelOverlap: true,
                label: {
                  show: true,
                  position: 'center',
                  formatter: `{a|${total}}\n{b|${assetsLabel}}`,
                  rich: {
                    a: {
                      fontSize: 20,
                      fontWeight: 700,
                      color: th.text,
                      fontFamily: th.mono,
                      lineHeight: 24,
                    },
                    b: { fontSize: 11, color: th.text3, lineHeight: 15 },
                  },
                },
                labelLine: { show: false },
                emphasis: {
                  scale: true,
                  scaleSize: 3,
                  itemStyle: { shadowBlur: 8, shadowColor: 'rgba(0,0,0,0.25)' },
                },
                data: pieData,
              },
            ],
          },
          true
        );
        this._pie.resize({ width: size, height: size });
      });
    },
    resizePie() {
      const size = this.fitPieSquare();
      if (this._pie) this._pie.resize({ width: size, height: size });
    },
  },
};
</script>

<style scoped>
.hw-assets {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

.stat-big {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin-bottom: 12px;
  flex: 0 0 auto;
}

.stat-big .num {
  font-size: calc(30px * var(--fs-scale));
  font-weight: 700;
  color: var(--text);
  font-family: var(--font-mono);
  line-height: 1.1;
  font-variant-numeric: tabular-nums;
}

.stat-big .unit {
  font-size: calc(12px * var(--fs-scale));
  color: var(--text-3);
  padding-bottom: 4px;
}

.stat-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 10px;
  flex: 0 0 auto;
  margin-bottom: 10px;
}

.stat-chips-measure {
  position: absolute;
  visibility: hidden;
  pointer-events: none;
  height: 0;
  overflow: hidden;
  margin-bottom: 0;
}

.chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  border: none;
  background: var(--bg-elevated);
  border-radius: var(--r-pill);
  font-size: calc(11px * var(--fs-scale));
  color: var(--text-2);
  white-space: nowrap;
}

.chip-more-row b,
.chip b {
  color: var(--text);
  font-variant-numeric: tabular-nums;
  font-family: var(--font-mono);
}

.chip-more {
  cursor: default;
}

.chip-more-row {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: calc(11px * var(--fs-scale));
  padding: 2px 0;
  color: var(--text-2);
  white-space: nowrap;
}

.type-dot {
  width: 6px;
  height: 6px;
  border-radius: 1px;
  flex-shrink: 0;
}

.os-icon {
  display: inline-flex;
  width: 13px;
  height: 13px;
  flex-shrink: 0;
  color: var(--text-2);
}

.os-icon :deep(svg) {
  width: 100%;
  height: 100%;
  fill: currentColor;
}

.pie-wrap {
  flex: 1;
  min-height: 96px;
  display: flex;
  align-items: center;
  justify-content: center;
  margin-top: 6px;
  width: 100%;
  overflow: hidden;
  padding: 4px 0 2px;
}

.os-pie-chart {
  width: 168px;
  height: 168px;
  max-width: 100%;
  flex: 0 0 auto;
}
</style>
