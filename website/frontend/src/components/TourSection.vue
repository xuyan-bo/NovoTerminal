<template>
  <section class="section section-alt" id="tour">
    <div class="wrap">
      <div class="sec-head rv">
        <div class="eyebrow">{{ $t('tour.eyebrow') }}</div>
        <h2>{{ $t('tour.title') }}</h2>
      </div>
      <div class="tour" ref="tour">
        <div class="tour-nav" ref="nav" role="tablist" :aria-label="$t('tour.eyebrow')">
          <button
            v-for="item in items"
            :key="item.id"
            class="tour-tab"
            :class="{ active: item.id === activeId }"
            type="button"
            role="tab"
            :aria-selected="item.id === activeId ? 'true' : 'false'"
            @click="select(item.id)"
          >
            <SiteIcon :name="item.icon" /><span>{{ $t('tour.items.' + item.id + '.nav') }}</span>
          </button>
        </div>
        <div class="tour-body">
          <div class="tour-points" ref="points" role="tablist">
            <button
              v-for="point in points"
              :key="point.id"
              class="tour-point"
              :class="{ active: point.id === activePointId }"
              type="button"
              role="tab"
              :aria-selected="point.id === activePointId ? 'true' : 'false'"
              @click="activePointId = point.id"
            >
              {{ point.label }}
            </button>
          </div>
          <p class="tour-description" ref="description">{{ currentPoint.description }}</p>
          <div v-if="shownSrc" class="tour-panel" ref="panel">
            <div class="media-frame">
              <img
                ref="shot"
                :src="shownSrc"
                :alt="$t('tour.shotAlt', { name: copy.nav })"
                loading="lazy"
                decoding="async"
                @load="applyTrim"
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<script>
import SiteIcon from '@/website/frontend/src/components/SiteIcon.vue';
import { TOUR_ITEMS, NO_TRIM } from '@/website/frontend/src/data/shots.js';

const SHOT_ASPECT = [1500, 920];
const TOUR_PANEL_PADDING = 10;
const SHOT_RADIUS = 10;

export default {
  name: 'TourSection',
  components: { SiteIcon },
  data() {
    return {
      items: TOUR_ITEMS,
      activeId: TOUR_ITEMS[0].id,
      activePointId: TOUR_ITEMS[0].points[0].id,
      shownSrc: '',
      swapToken: 0,
    };
  },
  computed: {
    activeItem() {
      return this.items.find((item) => item.id === this.activeId) || this.items[0];
    },
    copy() {
      return this.$t('tour.items.' + this.activeItem.id) || {};
    },
    points() {
      return this.activeItem.points.map((point) => ({ ...point, ...this.copy.points[point.id] }));
    },
    currentPoint() {
      return this.points.find((point) => point.id === this.activePointId) || this.points[0];
    },
    shotSrc() {
      return this.currentPoint.src || this.activeItem.src;
    },
    shotTrim() {
      return this.currentPoint.trim || this.activeItem.trim || NO_TRIM;
    },
  },
  watch: {
    shotSrc: {
      immediate: true,
      handler(src) {
        this.swapShot(src);
      },
    },
  },
  created() {
    this.observer = null;
    this.resizeObserver = null;
  },
  mounted() {
    this.layoutTour();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', this.handleResize);
    } else {
      this.resizeObserver = new ResizeObserver(this.handleResize);
      if (this.$refs.tour) this.resizeObserver.observe(this.$refs.tour);
    }
    if (typeof IntersectionObserver === 'undefined') {
      this.preloadShots();
      return;
    }
    this.observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      this.observer.disconnect();
      this.observer = null;
      this.preloadShots();
    }, { rootMargin: '200px' });
    this.observer.observe(this.$el);
  },
  beforeUnmount() {
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    } else {
      window.removeEventListener('resize', this.handleResize);
    }
    this.swapToken += 1;
  },
  methods: {
    select(id) {
      const item = this.items.find((entry) => entry.id === id);
      if (!item) return;
      this.activeId = item.id;
      this.activePointId = item.points[0].id;
    },
    // 尺寸变化既改布局也改图片的实际绘制尺寸，裁切量要跟着重算。
    handleResize() {
      this.layoutTour();
      this.applyTrim();
    },
    // 卡片宽高按 section 的固定高度一次算定，不随截图或文字变化，避免切换分组时抖动。
    layoutTour() {
      const { tour, nav, points, description, panel } = this.$refs;
      if (!tour || !nav || !panel) return;
      if (window.innerWidth <= 1000) {
        tour.style.height = '';
        panel.style.width = '';
        panel.style.height = '';
        return;
      }
      const wrap = tour.parentElement;
      const head = wrap ? wrap.querySelector('.sec-head') : null;
      if (!wrap) return;
      // 先清掉上一次写入的尺寸，保证每次测量的基准一致（否则会随上一次结果累积变化）。
      tour.style.height = '';
      panel.style.width = '';
      panel.style.height = '';
      const wrapStyle = getComputedStyle(wrap);
      const headStyle = head ? getComputedStyle(head) : null;
      const chrome = (points ? points.offsetHeight + 12 : 0) + (description ? description.offsetHeight + 12 : 0);
      // 以 wrap 的可视内容高度为准，避免 section 内边距、svh 取整带来的溢出差。
      const availHeight = wrap.clientHeight
        - parseFloat(wrapStyle.paddingTop) - parseFloat(wrapStyle.paddingBottom)
        - (head ? head.offsetHeight + (headStyle ? parseFloat(headStyle.marginBottom) || 0 : 0) : 0)
        - chrome;
      const availWidth = tour.clientWidth - nav.offsetWidth - 20;
      if (availWidth <= 0) return;
      const apply = (availHeight) => {
        if (availHeight <= 0) return;
        const mediaHeight = Math.min(
          availHeight - TOUR_PANEL_PADDING * 2,
          (availWidth - TOUR_PANEL_PADDING * 2) * SHOT_ASPECT[1] / SHOT_ASPECT[0]
        );
        if (mediaHeight <= 0) return;
        tour.style.height = Math.floor(availHeight + chrome) + 'px';
        panel.style.width = Math.round(mediaHeight * SHOT_ASPECT[0] / SHOT_ASPECT[1] + TOUR_PANEL_PADDING * 2) + 'px';
        panel.style.height = Math.round(mediaHeight + TOUR_PANEL_PADDING * 2) + 'px';
      };
      apply(availHeight);
      // 取整仍可能差 1~2px，按 wrap 实际溢出量回退一次，避免出现滚动条。
      const overflow = wrap.scrollHeight - wrap.clientHeight;
      if (overflow > 0) apply(availHeight - overflow);
    },
    // 逐图裁掉截图自带的窗口描边：按本图实测像素换算，并补偿 object-fit 留出的空白，
    // 保证裁切边界落在图片真实的干净内容上（只按元素框百分比裁会在留白侧失准）。
    applyTrim(naturalWidth, naturalHeight) {
      const img = this.$refs.shot;
      const width = naturalWidth || (img ? img.naturalWidth : 0);
      const height = naturalHeight || (img ? img.naturalHeight : 0);
      if (!img || !width || !height) return;
      const box = img.getBoundingClientRect();
      if (!box.width || !box.height) return;
      const scale = Math.min(box.width / width, box.height / height);
      const offsetX = (box.width - width * scale) / 2;
      const offsetY = (box.height - height * scale) / 2;
      const [top, right, bottom, left] = this.shotTrim;
      const px = (value) => `${value.toFixed(2)}px`;
      img.style.clipPath = `inset(${px(offsetY + top * scale)} ${px(offsetX + right * scale)} `
        + `${px(offsetY + bottom * scale)} ${px(offsetX + left * scale)} round ${SHOT_RADIUS}px)`;
    },
    // 新图解码完成前保留旧图，避免切换分组时出现空白闪烁。
    swapShot(src) {
      if (!src) {
        this.shownSrc = '';
        return;
      }
      if (src === this.shownSrc) return;
      // 首屏没有旧图可保留，直接挂上以免面板高度跳动。
      if (!this.shownSrc) {
        this.shownSrc = src;
        return;
      }
      const token = ++this.swapToken;
      const probe = new Image();
      // 先把裁切量按新图尺寸摆好、并等解码完成再换 src，否则新图会先露一圈描边再跳一下。
      const commit = () => {
        if (token !== this.swapToken) return;
        this.applyTrim(probe.naturalWidth, probe.naturalHeight);
        this.shownSrc = src;
      };
      probe.onload = () => {
        if (probe.decode) probe.decode().then(commit, commit);
        else commit();
      };
      probe.onerror = () => {
        if (!this.shownSrc) commit();
      };
      probe.src = src;
    },
    preloadShots() {
      const srcs = new Set();
      this.items.forEach((item) => {
        if (item.src) srcs.add(item.src);
        item.points.forEach((point) => {
          if (point.src) srcs.add(point.src);
        });
      });
      srcs.forEach((src) => {
        const img = new Image();
        img.decoding = 'async';
        img.fetchPriority = 'low';
        img.src = src;
        if (img.decode) img.decode().catch(() => {});
      });
    },
  },
};
</script>
