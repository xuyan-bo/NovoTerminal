<template>
  <div class="ai-targets">
    <div class="tg-row">
      <div ref="chipWrap" class="tg-chips">
        <span
          v-for="t in scopeChips"
          :key="t.assetId"
          class="t-chip"
          :class="{ 'is-cur': t.cur }"
        >
          <span v-if="!t.noTag" class="tg-dot" :class="t.state" :title="$t('conn.' + t.state)"></span>
          <span class="tg-name mono" :title="t.name">{{ t.name }}</span>
          <span v-if="t.cur && !t.noTag" class="tg-cur">{{ $t('ai.targetsCurrent') }}</span>
          <span
            v-else-if="!t.noTag"
            class="tg-x"
            :title="$t('ai.targetsRemove')"
            @click="$emit('remove', t.assetId)"
          ><el-icon :size="10"><Close /></el-icon></span>
        </span>
        <el-tooltip
          v-if="chipOverflow > 0"
          placement="top"
          :content="scopeChips.map((t) => t.name).join('、')"
        >
          <span class="t-chip is-more mono">+{{ chipOverflow }}</span>
        </el-tooltip>
      </div>
    </div>
  </div>
</template>

<script>
export default {
  props: { workspace: Boolean, scopeChips: { type: Array, required: true } },
  emits: ['remove'],
  data() {
    return { chipOverflow: 0 };
  },
  watch: {
    scopeChips() {
      this.chipOverflow = 0;
      this.$nextTick(this.layoutChips);
    },
  },
  created() {
    this._chipRO = null;
  },
  mounted() {
    this.layoutChips();
    this.setupChipObserver();
  },
  beforeUnmount() {
    this._chipRO?.disconnect();
  },
  methods: {
    /** chips 最多几行：内嵌面板两行，工作台只留一行（超出收进 +N，不折行也不出滚动条）。 */
    layoutChips() {
      const wrap = this.$refs.chipWrap;
      if (!wrap) return;
      const chips = [...wrap.querySelectorAll('.t-chip:not(.is-more)')];
      chips.forEach((c) => { c.style.display = ''; });
      if (!chips.length) {
        this.chipOverflow = 0;
        return;
      }
      const maxRows = this.workspace ? 1 : 2;
      const top0 = chips[0].offsetTop;
      const rowH = chips[0].offsetHeight + 6;
      const over = (el) => el.offsetTop - top0 >= rowH * maxRows;
      let hidden = 0;
      for (const c of chips) {
        if (over(c)) {
          c.style.display = 'none';
          hidden += 1;
        }
      }
      // +N 徽标本身挤不进前两行时，把最后一枚可见 chip 也折进去给它腾位
      if (hidden) {
        const more = wrap.querySelector('.t-chip.is-more');
        if (more && over(more)) {
          const last = [...chips].reverse().find((c) => c.style.display !== 'none');
          if (last) {
            last.style.display = 'none';
            hidden += 1;
          }
        }
      }
      this.chipOverflow = hidden;
    },

    setupChipObserver() {
      if (this._chipRO) this._chipRO.disconnect();
      const wrap = this.$refs.chipWrap;
      if (!wrap || typeof ResizeObserver !== 'function') return;
      this._chipRO = new ResizeObserver(() => this.layoutChips());
      this._chipRO.observe(wrap);
    },
  },
};
</script>

<style scoped>
.mono { font-family: var(--font-mono); }
/* 资产范围条：chips 最多两行，超出折叠成 +N */
.ai-targets { flex: 0 0 auto; padding: 7px 9px 8px; background: var(--bg-panel); border-top: 1px solid var(--border); }
.tg-row { display: flex; align-items: center; gap: 8px; min-width: 0; }
.tg-chips { flex: 1; min-width: 0; display: flex; flex-wrap: wrap; gap: 6px; overflow: hidden; }
/* 工作台：范围条属于输入区，去掉底框、与输入卡同宽；chips 只占一行，不出现滚动条。
   上下各留 12px：上方那 12px 是刻意的缓冲——对话滚到一半时内容会被日志区裁掉，
   直接贴着 chips 会显得被切断 */
.is-workspace .ai-targets { padding: 12px 28px 6px; background: transparent; border-top: none; }
.is-workspace .ai-targets > .tg-row { max-width: 812px; margin: 0 auto; }
.t-chip {
  display: inline-flex; align-items: center; gap: 6px; height: 24px; padding: 0 9px;
  border-radius: var(--r-pill); background: var(--bg-panel); border: 1px solid var(--border);
  font-size: calc(11.5px * var(--fs-scale)); white-space: nowrap;
}
.t-chip.is-cur { border-color: color-mix(in srgb, var(--accent) 55%, var(--border)); }
.t-chip.is-more { border-style: dashed; color: var(--accent); cursor: default; }
.tg-dot { width: 5px; height: 5px; border-radius: 50%; flex: none; }
.tg-dot.ready { background: var(--success); }
.tg-dot.connecting { background: var(--warning); }
.tg-dot.error { background: var(--danger); }
.tg-name { color: var(--text); overflow: hidden; text-overflow: ellipsis; max-width: 140px; }
.tg-cur { font-size: calc(11px * var(--fs-scale)); color: var(--accent); }
.tg-x { display: inline-flex; align-items: center; color: var(--text-3); cursor: pointer; }
.tg-x:hover { color: var(--danger); }
</style>
