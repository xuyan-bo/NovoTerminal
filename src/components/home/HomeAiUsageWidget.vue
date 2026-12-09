<template>
  <div class="hw-aiu">
    <template v-if="hasData">
      <div class="aiu-metrics">
        <div class="aiu-m">
          <b>{{ fmtTok(stat.tin + stat.tout) }}</b>
          <span class="m-lab">{{ $t('home.w.aiuTok') }}</span>
          <span class="m-sub">{{ $t('home.w.aiuIn') }} {{ fmtTok(stat.tin) }} · {{ $t('home.w.aiuOut') }} {{ fmtTok(stat.tout) }}</span>
        </div>
        <div class="aiu-m">
          <b>{{ stat.turns }}</b>
          <span class="m-lab">{{ $t('home.w.aiuTurns') }}</span>
          <span class="m-sub">{{ avgSecText }}</span>
        </div>
        <div class="aiu-m">
          <b>{{ stat.tools }}</b>
          <span class="m-lab">{{ $t('home.w.aiuTools') }}</span>
          <span class="m-sub">{{ perTurnText }}</span>
        </div>
        <div class="aiu-m">
          <b>{{ fmtTok(dailyAvg) }}</b>
          <span class="m-lab">{{ $t('home.w.aiuAvg') }}</span>
          <span class="m-sub">{{ rangeSub }}</span>
        </div>
      </div>
      <div class="aiu-chart">
        <div class="chart-head">
          <span class="aiu-sec">
            {{ $t('home.w.aiuTrend') }}
            <span class="lg"><i class="lg-in"></i>{{ $t('home.w.aiuIn') }}<i class="lg-out"></i>{{ $t('home.w.aiuOut') }}</span>
          </span>
          <span class="head-right">
            <span class="aiu-range">
              <button
                v-for="r in RANGES"
                :key="r.key"
                type="button"
                class="aiu-chip"
                :class="{ on: range === r.key }"
                @click="setRange(r.key)"
              >
                {{ $t(r.label) }}
              </button>
            </span>
          </span>
        </div>
        <div class="aiu-bars">
          <div v-for="d in trendDays" :key="d.d" class="aiu-col" :title="dayTitle(d)">
            <span class="bar-track">
              <i v-if="dayVal(d)" class="stack" :style="{ height: barH(d) + '%' }">
                <b class="seg-out" :style="{ flexGrow: dayIO(d).tout }"></b>
                <b class="seg-in" :style="{ flexGrow: dayIO(d).tin }"></b>
              </i>
            </span>
          </div>
        </div>
        <div class="aiu-axisrow">
          <span v-for="(d, i) in trendDays" :key="d.d" class="ax-col">
            <span v-if="showLab(i)" class="ax-lab">{{ d.d.slice(5) }}</span>
          </span>
        </div>
      </div>
      <div v-if="stat.models.length" class="aiu-foot">
        <div class="aiu-chips">
          <button
            v-for="f in modelFilters"
            :key="f.key"
            type="button"
            class="aiu-chip"
            :class="{ on: filter === f.key }"
            @click="setFilter(f.key)"
          >
            {{ f.name }}
          </button>
        </div>
      </div>
    </template>
    <div v-else class="empty-tip">{{ $t('home.w.aiEmpty') }}</div>
  </div>
</template>

<script>
import { api, unwrap } from '../../store';

const RANGES = [
  { key: '7', label: 'home.w.aiuD7', days: 7 },
  { key: '30', label: 'home.w.aiuD30', days: 30 },
  { key: 'all', label: 'home.w.aiuAll', days: 0 },
];
const ALL = '__all__';
const DAY = 86400000;
const TREND_CAP = 30;

export default {
  name: 'HomeAiUsageWidget',
  props: {
    /** 首页隐藏时暂停用量统计轮询，回首页立即补一次（主进程要全量读会话文件，是最重的周期任务） */
    visible: { type: Boolean, default: true },
  },
  data() {
    return { RANGES, range: '7', filter: ALL, raw: null };
  },
  computed: {
    sinceMs() {
      const r = RANGES.find((x) => x.key === this.range);
      return r && r.days ? Date.now() - r.days * DAY : 0;
    },
    /** 主进程已按当前窗口过滤完毕，这里只做展示聚合；「其他」= 旧版未记录模型的轮次 */
    stat() {
      const list = this.raw ? this.raw.models : [];
      const u = this.raw ? this.raw.unknown : { turns: 0, promptTokens: 0, completionTokens: 0, tools: 0, ms: 0 };
      const out = { turns: u.turns, tin: u.promptTokens, tout: u.completionTokens, tools: u.tools, ms: u.ms, models: list, unknown: u };
      for (const m of list) {
        out.turns += m.turns;
        out.tin += m.promptTokens;
        out.tout += m.completionTokens;
        out.tools += m.tools;
        out.ms += m.ms;
      }
      return out;
    },
    hasData() {
      return !!(this.raw && (this.stat.models.length || this.stat.unknown.turns));
    },
    modelFilters() {
      const rows = [{ key: ALL, name: this.$t('home.w.aiuAllModels') }];
      for (const m of this.stat.models) rows.push({ key: m.model, name: m.model });
      return rows;
    },
    trendDays() {
      if (!this.raw) return [];
      const byDay = new Map(this.raw.days.map((d) => [d.d, d.models]));
      const r = RANGES.find((x) => x.key === this.range);
      let keys;
      if (r.days) {
        const today = new Date();
        keys = [];
        for (let i = r.days - 1; i >= 0; i -= 1) {
          const d = new Date(today.getTime() - i * DAY);
          keys.push(d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'));
        }
      } else {
        keys = this.raw.days.map((d) => d.d);
      }
      return keys.slice(-TREND_CAP).map((d) => ({ d, models: byDay.get(d) || {} }));
    },
    trendMax() {
      return Math.max(...this.trendDays.map((d) => this.dayVal(d)), 1);
    },
    dailyAvg() {
      const n = this.trendDays.length;
      if (!n) return 0;
      return Math.round(this.trendDays.reduce((s, d) => s + this.dayVal(d), 0) / n);
    },
    avgSecText() {
      if (!this.stat.turns) return '—';
      return this.$t('home.w.aiuAvgSec', { n: Math.round(this.stat.ms / this.stat.turns / 1000) });
    },
    perTurnText() {
      if (!this.stat.turns) return '—';
      return this.$t('home.w.aiuPerTurn', { n: Math.round((this.stat.tools / this.stat.turns) * 10) / 10 });
    },
    /** 日均副行：全部范围不再报天数，直接写「按全部」 */
    rangeSub() {
      const r = RANGES.find((x) => x.key === this.range);
      return r && r.days ? this.$t('home.w.aiuByDays', { n: r.days }) : this.$t('home.w.aiuByAll');
    },
    /** 横轴日期固定可见：均匀抽稀到最多 7 个，末尾若与最后一个刻度太挤则替换之，保证末日可见 */
    axisStep() {
      const n = this.trendDays.length;
      return n <= 7 ? 1 : Math.ceil(n / 7);
    },
  },
  watch: {
    visible(v) {
      if (v) this.startTimer();
      else this.stopTimer();
    },
  },
  mounted() {
    if (this.visible) this.startTimer();
  },
  beforeUnmount() {
    this.stopTimer();
  },
  methods: {
    startTimer() {
      if (this._timer) return;
      this.load();
      this._timer = setInterval(this.load, 60000);
    },
    stopTimer() {
      clearInterval(this._timer);
      this._timer = null;
    },
    async load() {
      try {
        const r = unwrap(await api.homeAiUsage({ sinceMs: this.sinceMs }));
        this.raw = r && r.ok !== false ? r : null;
      } catch (_) {
        // 无桥接预览：保持空态
      }
    },
    setRange(key) {
      if (this.range === key) return;
      this.range = key;
      this.load();
    },
    setFilter(key) {
      this.filter = key;
    },
    /** 每列是否显示日期；末尾列始终显示 */
    showLab(i) {
      const n = this.trendDays.length;
      const step = this.axisStep;
      if (i === n - 1) return true;
      if (n - 1 - i < step) return false;
      return i % step === 0;
    },
    /** 当前筛选下某天的输入/输出 tokens；全部模型时把旧版未记录模型的轮次一并计入 */
    dayIO(d) {
      if (this.filter !== ALL) {
        const v = d.models[this.filter] || { tin: 0, tout: 0 };
        return { tin: v.tin, tout: v.tout };
      }
      let tin = 0;
      let tout = 0;
      for (const k in d.models) {
        tin += d.models[k].tin;
        tout += d.models[k].tout;
      }
      return { tin, tout };
    },
    dayVal(d) {
      const v = this.dayIO(d);
      return v.tin + v.tout;
    },
    barH(d) {
      const v = this.dayVal(d);
      return v ? Math.max(4, Math.round((v / this.trendMax) * 100)) : 0;
    },
    fmtTok(n) {
      if (!n) return '0';
      if (n >= 1000000) return (Math.round(n / 100000) / 10) + 'M';
      if (n >= 1000) return (Math.round(n / 100) / 10) + 'K';
      return String(n);
    },
    dayTitle(d) {
      const v = this.dayIO(d);
      return `${d.d} · ${this.$t('home.w.aiuIn')} ${this.fmtTok(v.tin)} · ${this.$t('home.w.aiuOut')} ${this.fmtTok(v.tout)}`;
    },
  },
};
</script>

<style scoped>
.hw-aiu {
  height: 100%;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 10px 12px 12px;
  overflow-y: auto;
  container-type: inline-size;
}

.hw-aiu::-webkit-scrollbar {
  width: 6px;
}
.hw-aiu::-webkit-scrollbar-thumb {
  background: var(--border);
  border-radius: 3px;
}
.hw-aiu::-webkit-scrollbar-thumb:hover {
  background: var(--text-3);
}

/* 指标卡：大数字在上，标签与副行在下 */
.aiu-metrics {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
  flex: none;
}

.aiu-m {
  background: var(--bg-app);
  border-radius: 8px;
  padding: 8px 10px;
  min-width: 0;
}

.aiu-m b {
  display: block;
  font-size: 17px;
  font-weight: 600;
  color: var(--text);
  white-space: nowrap;
}

.m-lab {
  display: block;
  margin-top: 1px;
  font-size: 10px;
  color: var(--text-3);
  white-space: nowrap;
}

.m-sub {
  display: block;
  margin-top: 2px;
  font-size: 10.5px;
  line-height: 1.35;
  color: var(--text-2);
  white-space: normal;
}

/* 图例：输入紫、输出蓝，与柱子分段一致 */
.lg {
  margin-left: 8px;
  white-space: nowrap;
}

.lg i {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 2px;
  margin: 0 4px 0 8px;
  vertical-align: -1px;
}

.lg .lg-in {
  background: var(--accent);
}

.lg .lg-out {
  background: var(--think);
}

/* 趋势图：吃掉卡片剩余高度，右上角标最大值 */
.aiu-chart {
  flex: 1;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.chart-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex: none;
  margin-bottom: 12px;
}

.aiu-sec {
  font-size: 11px;
  color: var(--text-3);
  white-space: nowrap;
}

.head-right {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.aiu-range {
  display: flex;
  gap: 2px;
  background: var(--bg-app);
  border-radius: 6px;
  padding: 2px;
  flex: none;
}

.aiu-bars {
  flex: 1;
  min-height: 48px;
  display: flex;
  align-items: stretch;
  gap: 4px;
  border-bottom: 1px solid var(--border);
}

.aiu-col {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.bar-track {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: flex-end;
}

.stack {
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  width: 80%;
  max-width: 30px;
  border-radius: 3px 3px 0 0;
  overflow: hidden;
}

/* 输入蓝在下、输出紫叠顶 */
.stack b {
  display: block;
  flex-basis: 0;
}

.seg-in {
  background: var(--accent);
}

.seg-out {
  background: var(--think);
}

/* 横轴与柱区同构：相同列数、相同 gap 的 flex 行，日期居中落在各自柱子正下方 */
.aiu-axisrow {
  flex: none;
  height: 16px;
  display: flex;
  gap: 4px;
  font-size: 9.5px;
  color: var(--text-3);
}

.ax-col {
  flex: 1;
  min-width: 0;
  display: flex;
  justify-content: center;
}

.ax-lab {
  white-space: nowrap;
}

/* 底部筛选行：左边选模型（可横向滚动），右边切口径 */
.aiu-foot {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.aiu-chips {
  display: flex;
  gap: 2px;
  background: var(--bg-app);
  border-radius: 6px;
  padding: 2px;
  max-width: 100%;
  overflow-x: auto;
}

.aiu-chips::-webkit-scrollbar {
  height: 4px;
}
.aiu-chips::-webkit-scrollbar-thumb {
  background: var(--border);
  border-radius: 2px;
}

.aiu-chip {
  border: none;
  background: transparent;
  color: var(--text-2);
  font-size: 11px;
  padding: 2px 10px;
  border-radius: 4px;
  cursor: pointer;
  white-space: nowrap;
  flex: none;
}

.aiu-chip.on {
  background: var(--bg-panel);
  color: var(--text);
  border: 1px solid var(--border);
}

.empty-tip {
  display: flex;
  height: 100%;
  align-items: center;
  justify-content: center;
  color: var(--text-3);
  font-size: 12px;
}

/* 窄长方形（三分之一屏）：指标 2×2 */
@container (max-width: 459px) {
  .aiu-metrics {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .aiu-m b {
    font-size: 19px;
  }
  .lg {
    display: none;
  }
}

/* 矮长方形（全屏）：数字再大一点 */
@container (min-width: 780px) {
  .aiu-m b {
    font-size: 19px;
  }
  .m-sub {
    font-size: 11px;
  }
}
</style>
