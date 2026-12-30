#!/usr/bin/env python3
"""生成 A/B 对比预览页：同一位置上原地切换「原图 / 压缩图」，尺寸不变，便于闪烁对比。

用法：
  python make_preview.py <原图目录> <压缩图目录> <输出 html>

按 basename 去掉扩展名配对，所以 .png/.gif 与 .avif 能对上。预览页支持：
  - 原图 / 压缩图 全局切换
  - 实际展示宽度 / 1000px / 1:1 原始像素 三档显示宽度
"""

import glob
import json
import os
import sys

IMG_EXT = ('.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif')


def humansize(b):
    return f'{b / 1024:.1f} KB' if b < 1048576 else f'{b / 1048576:.2f} MB'


def main():
    if len(sys.argv) != 4:
        sys.exit(__doc__)
    src_dir, enc_dir, out_html = sys.argv[1], sys.argv[2], sys.argv[3]

    originals = {}
    for ext in IMG_EXT:
        for p in glob.glob(os.path.join(src_dir, '*' + ext)):
            originals.setdefault(os.path.splitext(os.path.basename(p))[0], p)
    encoded = {}
    for ext in IMG_EXT:
        for p in glob.glob(os.path.join(enc_dir, '*' + ext)):
            encoded.setdefault(os.path.splitext(os.path.basename(p))[0], p)

    pairs = []
    for stem in sorted(originals):
        if stem not in encoded:
            continue
        o, e = originals[stem], encoded[stem]
        pairs.append({'stem': stem, 'orig': os.path.basename(o), 'enc': os.path.basename(e),
                      'orig_path': os.path.relpath(o, os.path.dirname(os.path.abspath(out_html))).replace('\\', '/'),
                      'enc_path': os.path.relpath(e, os.path.dirname(os.path.abspath(out_html))).replace('\\', '/'),
                      'orig_bytes': os.path.getsize(o), 'enc_bytes': os.path.getsize(e)})
    if not pairs:
        sys.exit('no matched pairs')

    o_total = sum(p['orig_bytes'] for p in pairs)
    e_total = sum(p['enc_bytes'] for p in pairs)
    cards = []
    for p in pairs:
        save = 100 * (1 - p['enc_bytes'] / p['orig_bytes'])
        cards.append(f"""  <figure class="card">
    <figcaption><b>{p['orig']}</b>
      <span class="size">{humansize(p['orig_bytes'])} <i>→</i> <em>{humansize(p['enc_bytes'])}</em><span class="save">−{save:.0f}%</span></span>
    </figcaption>
    <div class="stage">
      <img class="orig" src="{p['orig_path']}" alt="{p['orig']}" loading="lazy" decoding="async">
      <img class="enc" src="{p['enc_path']}" alt="{p['enc']}" loading="lazy" decoding="async">
    </div>
  </figure>""")

    html = f"""<!doctype html>
<html lang="zh-CN" data-view="enc">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AVIF 压缩对比预览</title>
<style>
:root {{ --bg:#0f1419; --panel:#151c24; --line:#263241; --text:#e6edf5; --dim:#8b9bad; --accent:#5aa9ff; }}
* {{ box-sizing:border-box; }}
body {{ margin:0; background:var(--bg); color:var(--text); font:14px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif; }}
header {{ position:sticky; top:0; z-index:9; padding:14px 22px; background:rgba(15,20,25,.94); backdrop-filter:blur(10px); border-bottom:1px solid var(--line); }}
h1 {{ margin:0 0 6px; font-size:16px; }}
.sum {{ color:var(--dim); font-size:12.5px; }}
.sum b {{ color:var(--text); }}
.sum em {{ color:#67c23a; font-style:normal; }}
.bar {{ display:flex; gap:8px; flex-wrap:wrap; align-items:center; margin-top:10px; }}
.seg {{ display:inline-flex; border:1px solid var(--line); border-radius:8px; overflow:hidden; }}
.seg button {{ border:0; background:transparent; color:var(--dim); padding:5px 13px; font-size:12.5px; cursor:pointer; }}
.seg button.on {{ background:var(--accent); color:#06121f; font-weight:700; }}
.hint {{ color:var(--dim); font-size:12px; }}
main {{ padding:18px 22px 60px; }}
.card {{ margin:0 0 22px; border:1px solid var(--line); border-radius:12px; background:var(--panel); overflow:hidden; }}
figcaption {{ display:flex; gap:10px; flex-wrap:wrap; padding:10px 14px; border-bottom:1px solid var(--line); font-size:12.5px; }}
.size {{ margin-left:auto; color:var(--dim); font-variant-numeric:tabular-nums; }}
.size i {{ font-style:normal; }}
.size em {{ font-style:normal; color:var(--accent); }}
.save {{ color:#67c23a; margin-left:6px; }}
.stage {{ line-height:0; }}
.stage img {{ display:block; width:100%; height:auto; max-width:var(--shot-w,1000px); margin:0 auto; }}
[data-view="enc"] .stage .orig, [data-view="orig"] .stage .enc {{ display:none; }}
</style>
</head>
<body>
<header>
  <h1>AVIF 压缩对比</h1>
  <div class="sum">{len(pairs)} 个文件：<b>{humansize(o_total)}</b> → <b>{humansize(e_total)}</b>，省 <em>{100 * (1 - e_total / o_total):.1f}%</em></div>
  <div class="bar">
    <span class="seg" id="view"><button data-v="orig">原图</button><button data-v="enc" class="on">压缩图</button></span>
    <span class="seg" id="width">
      <button data-w="620">实际展示宽度</button><button data-w="1000" class="on">1000px</button><button data-w="1504">1:1 原始像素</button>
    </span>
    <span class="hint">原地切换、尺寸不变，同一时刻只有一张在解码。</span>
  </div>
</header>
<main>
{chr(10).join(cards)}
</main>
<script>
  const root = document.documentElement;
  document.getElementById('view').addEventListener('click', (e) => {{
    const b = e.target.closest('button'); if (!b) return;
    root.dataset.view = b.dataset.v;
    document.querySelectorAll('#view button').forEach((x) => x.classList.toggle('on', x === b));
  }});
  document.getElementById('width').addEventListener('click', (e) => {{
    const b = e.target.closest('button'); if (!b) return;
    root.style.setProperty('--shot-w', b.dataset.w + 'px');
    document.querySelectorAll('#width button').forEach((x) => x.classList.toggle('on', x === b));
  }});
</script>
</body>
</html>
"""
    with open(out_html, 'w', encoding='utf-8') as f:
        f.write(html)
    print(f'written {out_html} ({len(pairs)} pairs, {humansize(o_total)} -> {humansize(e_total)})')


if __name__ == '__main__':
    main()
