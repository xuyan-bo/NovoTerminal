---
name: website-image-avif
description: Compresses site screenshots and demo GIFs into visually lossless AVIF, reporting before/after sizes and quality metrics. Use when asked to shrink website image assets, GIFs or screenshots. Do not use for app icons or brand logos.
---

# 网站素材 AVIF 压缩

把站点的界面截图与演示动图重编码成 AVIF，在用户无感的前提下显著降低传输体积，并给出前后体积与画质证据。

## 何时用

- 官网、文档站的截图和演示动图体积过大，需要压缩但不降低观感
- 新增演示素材后统一压一遍，或做一次体积体检

不适用：应用内图标、系统图标、品牌 logo（按项目的图标规范走 SVG），以及必须保留 GIF 的场合。

## 编码参数（实测结论，不要随意调整）

| 内容类型 | 参数 | 原因 |
| --- | --- | --- |
| 界面截图（扁平 UI、细文字） | AVIF `q70`、`subsampling=4:4:4`、`speed=4` | 4:2:0 会把彩色小字串色，UI 截图必须 4:4:4 |
| 照片、含真实照片的桌面截图 | 同上 | 实测 PSNR ≈ 36 dB，肉眼看不出差别 |
| 屏幕录制动图 | AVIF `q60`，逐帧保留 `duration`、`loop=0` | 帧间预测对"大面积静止 + 小区域变化"极其有效 |

不要采用的三条弯路：

- **GIF 转有损 WebP**：屏录 GIF 本身已是调色板 + 帧间差分，有损 WebP 反而更大（实测 +29%）
- **PNG 调色板量化**：只能压到 256 色，照片会出现色带，且体积仍高于 AVIF
- **GIF 转无损 WebP**：只降 38%，AVIF 能降 83%

参考收益（官网 34 个素材）：19.01 MB → 3.35 MB，−82.4%；首屏图片 4.03 MB → 0.51 MB。

## 流程

1. **先备份**。把源素材复制到仓库外的独立目录（例如 `<repo>-screenshots-original/<date>/`）。工作区里未提交的素材不在 git 里，删掉就没了。
2. **试跑测量**：`python .trae/skills/website-image-avif/scripts/compress_avif.py <素材目录> --out <临时目录>`，只看数字，不动源文件。
3. **正式编码**：加 `--apply` 在源目录旁生成同名 `.avif`，源文件保留；确认全部 `verified=True` 后再用 `--replace`（或文件删除工具）删源文件。
4. **同步引用点**，见下一节。
5. **构建验证**：`npm run site:build`，核对 `dist/assets` 体积与页面实际渲染。

## 引用点同步（换扩展名最容易漏的地方）

- `website/frontend/src/data/shots.js`：`import.meta.glob` 的匹配式、`screenshots` 解构的键名、`SHOT_TRIM` 表的键名、tour 兜底拼接的 `${filename}.gif || ${filename}.png`
- `README.md`：`<img src="screenshots/xxx.png">` 的扩展名
- `AGENTS.md` 第 3 节模块引用示例里出现的素材路径
- 收尾 grep 确认无残留：`rg -n "\.png|\.gif" --glob '!screenshots/**'`

同名换格式会让 `SHOT_TRIM` 之类的按文件名索引的表全部失配，必须同步改名，不能只改 glob。

## 画质判定

- 静图：PSNR ≥ 36 dB，且误差 >8 的像素占比 < 2%
- 动图：逐帧比对取**最差帧**，UI 屏录一般 ≥ 36 dB
- 需要目视时生成 A/B 页：`python .trae/skills/website-image-avif/scripts/make_preview.py <原图目录> <压缩目录> <out.html>`，切到"实际展示宽度"再看，1:1 原始像素只用于查放大后的瑕疵
- 动图务必确认帧数与总时长不变，播放速度变了就是编码参数丢了 `duration`

## 环境

需要 Python 3.9+ 与 Pillow ≥ 12（自带 libavif）。先自检一次：

```bash
python -c "from PIL import Image; Image.new('RGB',(8,8)).save('t.avif','AVIF')"
```

没有 ffmpeg 时不要提 `<video>` 替代方案并当作已测结论——它通常还能更小，但必须另行实测。
