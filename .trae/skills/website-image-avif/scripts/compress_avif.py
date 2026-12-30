#!/usr/bin/env python3
"""批量把 PNG/JPEG/GIF 素材转成视觉无损 AVIF，并给出前后体积与画质证据。

依赖：Python 3.9+ 与 Pillow（需编译进 libavif，Pillow 12 起默认带）。

用法：
  # 只测量，写到临时目录，不动源文件
  python compress_avif.py <src-dir> --out <tmp-dir>

  # 编码到源目录（生成同名 .avif，保留源文件）
  python compress_avif.py <src-dir> --apply

  # 编码后删除源文件（必须先备份源文件）
  python compress_avif.py <src-dir> --apply --replace
"""

import argparse
import glob
import io
import json
import math
import os
import sys

from PIL import Image, ImageChops, ImageStat

STILL_EXT = ('.png', '.jpg', '.jpeg')
ANIM_EXT = ('.gif', '.webp')


def psnr_and_error(a, b):
    """返回 (PSNR dB, 误差>8 的像素占比%)。"""
    diff = ImageChops.difference(a, b)
    mse = sum(ImageStat.Stat(diff.point(lambda x: x * x)).mean) / 3.0
    psnr = 99.0 if mse <= 1e-9 else 20 * math.log10(255.0) - 10 * math.log10(mse)
    hist = diff.convert('L').histogram()
    total = a.size[0] * a.size[1]
    return round(psnr, 2), round(sum(hist[9:]) / total * 100, 3)


def encode_still(path, dst, quality, subsampling, speed):
    im = Image.open(path)
    im.load()
    im.convert('RGB').save(dst, 'AVIF', quality=quality, speed=speed, subsampling=subsampling)
    size = im.size
    im.close()
    return {'frames': 1, 'duration_ms': 0, 'size': size}


def encode_anim(path, dst, quality, speed):
    src = Image.open(path)
    frames, durs = [], []
    for i in range(src.n_frames):
        src.seek(i)
        frames.append(src.convert('RGB'))
        durs.append(src.info.get('duration', 100))
    size = src.size
    src.close()
    frames[0].save(dst, 'AVIF', save_all=True, append_images=frames[1:], duration=durs,
                   loop=0, quality=quality, speed=speed)
    del frames
    return {'frames': len(durs), 'duration_ms': sum(durs), 'size': size}


def quality_of(path, dst, is_anim):
    """把编码结果解回来和源逐帧比对，返回最差帧的指标。"""
    src = Image.open(path)
    out = Image.open(dst)
    worst = (99.0, 0.0)
    if not is_anim:
        src.load()
        out.load()
        worst = psnr_and_error(src.convert('RGB'), out.convert('RGB'))
    else:
        n = min(src.n_frames, getattr(out, 'n_frames', 1))
        for i in range(n):
            src.seek(i)
            out.seek(i)
            cur = psnr_and_error(src.convert('RGB'), out.convert('RGB'))
            if cur[0] < worst[0]:
                worst = cur
    src.close()
    out.close()
    return {'psnr': worst[0], 'pct_err_gt8': worst[1]}


def collect(src_dir):
    files = []
    for ext in STILL_EXT + ANIM_EXT:
        files.extend(glob.glob(os.path.join(src_dir, '*' + ext)))
    return sorted(files)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('src_dir')
    ap.add_argument('--out', help='输出目录，默认与源同目录')
    ap.add_argument('--apply', action='store_true', help='真的写文件；不加则只测量')
    ap.add_argument('--replace', action='store_true', help='编码成功后删除源文件')
    ap.add_argument('--quality-still', type=int, default=70)
    ap.add_argument('--quality-anim', type=int, default=60)
    ap.add_argument('--subsampling', default='4:4:4', help='静图色度采样，UI 截图必须 4:4:4')
    ap.add_argument('--speed', type=int, default=4, help='0 最慢最好，10 最快')
    ap.add_argument('--report', help='把逐文件结果写成 JSON')
    args = ap.parse_args()

    files = collect(args.src_dir)
    if not files:
        sys.exit(f'no image files in {args.src_dir}')

    out_dir = args.out or args.src_dir
    if args.apply and out_dir != args.src_dir:
        os.makedirs(out_dir, exist_ok=True)
    elif not args.apply:
        os.makedirs(out_dir, exist_ok=True)

    rows = []
    for path in files:
        name = os.path.basename(path)
        base, ext = os.path.splitext(name)
        is_anim = ext.lower() in ANIM_EXT
        dst = os.path.join(out_dir, base + '.avif')
        try:
            info = (encode_anim(path, dst, args.quality_anim, args.speed) if is_anim
                    else encode_still(path, dst, args.quality_still, args.subsampling, args.speed))
            q = quality_of(path, dst, is_anim)
            back = Image.open(dst)
            ok = back.size == info['size'] and getattr(back, 'n_frames', 1) == info['frames']
            back.close()
            row = {'name': name, 'kind': 'anim' if is_anim else 'still', 'ok': ok,
                   'frames': info['frames'], 'duration_ms': info['duration_ms'],
                   'orig': os.path.getsize(path), 'new': os.path.getsize(dst), **q}
            rows.append(row)
            print(f"{name} {row['orig'] / 1024:.1f}KB -> {row['new'] / 1024:.1f}KB "
                  f"({100 * (1 - row['new'] / row['orig']):.0f}%) PSNR {q['psnr']}dB "
                  f"err>8 {q['pct_err_gt8']}% {'OK' if ok else 'FRAME/SIZE MISMATCH'}", flush=True)
            if not args.apply:
                os.remove(dst)
            elif args.replace and ok:
                os.remove(path)
        except Exception as e:  # 编码失败要显式失败，不静默跳过
            print(f'FAIL {name}: {type(e).__name__}: {e}', file=sys.stderr, flush=True)
            rows.append({'name': name, 'error': f'{type(e).__name__}: {e}'})

    good = [r for r in rows if 'orig' in r]
    o = sum(r['orig'] for r in good)
    n = sum(r['new'] for r in good)
    print(f"\nTOTAL {o / 1024:.1f}KB ({o / 1048576:.2f}MB) -> {n / 1024:.1f}KB "
          f"({n / 1048576:.2f}MB), save {100 * (1 - n / o):.1f}%")
    bad = [r['name'] for r in rows if r.get('error') or not r.get('ok')]
    if bad:
        print('problems:', bad, file=sys.stderr)
    if args.report:
        with open(args.report, 'w', encoding='utf-8') as f:
            json.dump(rows, f, ensure_ascii=False, indent=1)
        print('report:', args.report)


if __name__ == '__main__':
    main()
