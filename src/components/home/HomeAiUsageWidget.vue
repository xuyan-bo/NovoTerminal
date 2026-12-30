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
    </template>
    <div v-else class="empty-tip">{{ $t('home.w.aiEmpty') }}</div>
  </div>
</template>

<script>
import { api, unwrap } from '@/src/store';

const RANGES = [
  { key: '7', label: 'home.w.aiuD7', days: 7 },
  { key: '15', label: 'home.w.aiuD15', days: 15 },
  { key: '30', label: 'home.w.aiuD30', days: 30 },
];
function localDayBefore(date, days) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() - days);
}
const TREND_CAP = 30;

export default {
  name: 'HomeAiUsageWidget',
  props: {
    /** 首页隐藏时暂停用量统计轮询，回首页立即补一次（主进程要全量读会话文件，是最重的周期任务） */
    visible: { type: Boolean, default: true },
  },
  data() {
    return { RANGES, range: '7', raw: null, usageAsOf: null };
  },
  computed: {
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
    trendDays() {
      if (!this.raw) return [];
      const byDay = new Map(this.raw.days.map((d) => [d.d, d.models]));
      const r = RANGES.find((x) => x.key === this.range);
      const today = this.usageAsOf;
      const keys = [];
      for (let i = r.days - 1; i >= 0; i -= 1) {
        const d = localDayBefore(today, i);
        keys.push(d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'));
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
    /** 日均副行 */
    rangeSub() {
      const r = RANGES.find((x) => x.key === this.range);
      return this.$t('home.w.aiuByDays', { n: r.days });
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
  created() {
    this._loadId = 0;
    this._loadingRange = null;
    this._loadFailed = false;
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
      this._loadId += 1;
      this._loadingRange = null;
    },
    async load(key = this._loadingRange ?? this.range) {
      if (this._loadingRange === key) return;
      this._loadingRange = key;
      const loadId = ++this._loadId;
      const now = new Date();
      const range = RANGES.find((x) => x.key === key);
      const sinceMs = localDayBefore(now, range.days - 1).getTime();
      try {
        const r = unwrap(await api.homeAiUsage({ sinceMs }));
        if (loadId !== this._loadId) return;
        if (r?.ok === false) throw Object.assign(new Error(r.message), { code: r.code });
        this._loadFailed = false;
        this.range = key;
        this.usageAsOf = now;
        this.raw = r || null;
      } catch (error) {
        if (loadId !== this._loadId || this._loadFailed) return;
        this._loadFailed = true;
        api.logWrite?.({ level: 'warn', source: 'home', message: 'AI usage query failed', meta: { code: error.code } })?.catch(() => {});
      } finally {
        if (loadId === this._loadId) this._loadingRange = null;
      }
    },
    setRange(key) {
      if (key === (this._loadingRange ?? this.range)) return;
      return this.load(key);
    },
    /** 每列是否显示日期；末尾列始终显示 */
    showLab(i) {
      const n = this.trendDays.length;
      const step = this.axisStep;
      if (i === n - 1) return true;
      if (n - 1 - i < step) return false;
      return i % step === 0;
    },
    /** 某天的输入/输出 tokens：聚合全部模型（旧版未记录模型的轮次不在日粒度数据内） */
    dayIO(d) {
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
/* 卡片内边距由 HomeView 的 .card-body 统一给（与其它组件对齐），
   这里再加一层会让本卡片内容比相邻卡片多缩进 10px */
.hw-aiu {
  height: 100%;
  display: flex;
  flex-direction: column;
  gap: 10px;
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
  border: 1px solid color-mix(in srgb, var(--border) 65%, transparent);
  border-radius: var(--r-panel);
  padding: 8px 10px;
  min-width: 0;
}

.aiu-m b {
  display: block;
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  font-size: calc(17px * var(--fs-scale));
  font-weight: 600;
  color: var(--text);
  white-space: nowrap;
}

.m-lab {
  display: block;
  margin-top: 1px;
  font-size: calc(11px * var(--fs-scale));
  color: var(--text-3);
  white-space: nowrap;
}

.m-sub {
  display: block;
  margin-top: 2px;
  font-size: calc(11px * var(--fs-scale));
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
  font-size: calc(11px * var(--fs-scale));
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
  border: 1px solid color-mix(in srgb, var(--border) 65%, transparent);
  border-radius: var(--r-ctl);
  padding: 2px;
  flex: none;
}

.aiu-bars {
  flex: 1;
  min-height: 48px;
  display: flex;
  align-items: stretch;
  gap: 4px;
  border-bottom: 1px solid color-mix(in srgb, var(--border) 80%, transparent);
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

/* 横轴与柱区使用相同的列宽和间距，首尾日期向内对齐，避免窄列让文字溢出图表。 */
.aiu-axisrow {
  flex: none;
  height: 16px;
  display: flex;
  gap: 4px;
  font-size: calc(11px * var(--fs-scale));
  color: var(--text-3);
}

.ax-col {
  flex: 1;
  min-width: 0;
  display: flex;
  justify-content: center;
}

.ax-col:first-child {
  justify-content: flex-start;
}

.ax-col:last-child {
  justify-content: flex-end;
}

.ax-lab {
  white-space: nowrap;
}

.aiu-chip {
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-2);
  font-size: calc(11px * var(--fs-scale));
  padding: 2px 10px;
  border-radius: var(--r-ctl);
  cursor: pointer;
  white-space: nowrap;
  flex: none;
  transition: color var(--dur-1) var(--ease), background var(--dur-1) var(--ease),
    border-color var(--dur-1) var(--ease);
}

.aiu-chip.on {
  background: var(--bg-panel);
  color: var(--text);
  border-color: color-mix(in srgb, var(--border) 85%, transparent);
}

.empty-tip {
  display: flex;
  height: 100%;
  align-items: center;
  justify-content: center;
  color: var(--text-3);
  font-size: calc(12px * var(--fs-scale));
}

/* 窄长方形（三分之一屏）：指标 2×2 */
@container (max-width: 459px) {
  .aiu-metrics {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .aiu-m b {
    font-size: calc(19px * var(--fs-scale));
  }
  .lg {
    display: none;
  }
}

/* 矮长方形（全屏）：数字再大一点 */
@container (min-width: 780px) {
  .aiu-m b {
    font-size: calc(19px * var(--fs-scale));
  }
  .m-sub {
    font-size: calc(11px * var(--fs-scale));
  }
}
</style>
