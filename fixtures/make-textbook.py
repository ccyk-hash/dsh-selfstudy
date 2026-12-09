#!/usr/bin/env python
"""生成 M2.1 验收用的 textbook 夹具：40 页、**纯图片、无文字层**的扫描版 PDF。

为什么不直接写文字版 PDF：计划要求「≥40 页扫描版 PDF」，而扫描版的判定依据是
`pdftotext`/pdfjs 抽不出字。所以每一页都必须先把内容画成位图（PIL），再整页贴进
PDF（reportlab `drawImage`），这样任何抽取器看到的都是 0 字 —— 和真扫描件同构。

页内容刻意包含验收要检的四类形态：
  · `第X章 / X.Y` 标题      → 章节重排
  · `定理 N-M: … $f(x)$ …`  → 公式保真（无 `^{\\wedge}` 残留）
  · 一张带 caption 的表格   → 表格不被截断
  · 一段多行正文            → 原子块不撕裂

用法：
    python fixtures/make-textbook.py            # 40 页，默认
    python fixtures/make-textbook.py --pages 12 # 少量页做快速回归

依赖：reportlab、Pillow（都在 mineru 的 venv 里，见 docs/ENV-NOTES.md）。
输出：fixtures/textbook-scan-40p.pdf（被 .gitignore 排除，需本地生成）
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont
from reportlab.lib.pagesizes import A4
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen import canvas

HERE = Path(__file__).resolve().parent
OUT = HERE / "textbook-scan-40p.pdf"

# A4 @ 150 dpi —— 够 MinerU 认出文字块，又不至于让夹具大到几十 MB。
DPI = 150
PAGE_W, PAGE_H = A4
IMG_W, IMG_H = int(PAGE_W / 72 * DPI), int(PAGE_H / 72 * DPI)


def load_font(size: int, bold: bool = False) -> ImageFont.FreeTypeFont:
    """找一个能画中文的字体；找不到就退回 PIL 默认（英文仍可读）。"""
    candidates = [
        ("C:/Windows/Fonts/msyhbd.ttc" if bold else "C:/Windows/Fonts/msyh.ttc"),
        ("C:/Windows/Fonts/simhei.ttf" if bold else "C:/Windows/Fonts/simsun.ttc"),
    ]
    for path in candidates:
        if Path(path).exists():
            try:
                return ImageFont.truetype(path, size)
            except OSError:
                continue
    return ImageFont.load_default()


def draw_page(page_no: int, total: int) -> Image.Image:
    """把一页的版式画成位图。page_no 从 1 开始。"""
    img = Image.new("RGB", (IMG_W, IMG_H), "white")
    d = ImageDraw.Draw(img)

    f_h1 = load_font(44, bold=True)
    f_h2 = load_font(30, bold=True)
    f_body = load_font(22)
    f_small = load_font(18)

    margin = int(IMG_W * 0.10)
    y = int(IMG_H * 0.08)

    # 章节标题：每页推进一章，让小节号也跟着动，章节重排才有区分度。
    d.text((margin, y), f"第{page_no}章 微积分专题 {page_no}.1 小节标题", font=f_h1, fill="black")
    y += 70

    # 定理块：连续若干条，含行内公式，专门用来查 `^{\\wedge}` 残留与公式截断。
    for k in range(14):
        text = (
            f"定理 0-{k}: 设函数 $f(x)$ 在区间 $[a, b]$ 上连续，在 $(a, b)$ 内可导，"
            f"则存在 $\\xi \\in (a, b)$ 使得 $f'(\\xi) = (f(b) - f(a))/(b - a)$，此为拉格朗日中值定理的推论 {k}。"
        )
        # 手写折行：PIL 不会自动 wrap，按字数粗暴切，保证不溢出右边界。
        line, lines = "", []
        for ch in text:
            if d.textlength(line + ch, font=f_body) > IMG_W - 2 * margin:
                lines.append(line)
                line = ch
            else:
                line += ch
        lines.append(line)
        for ln in lines:
            d.text((margin, y), ln, font=f_body, fill="black")
            y += 34
        y += 10

    # 表格 + caption：验收会数 caption 与行数，确认没被切成两半。
    if y < IMG_H - 300:
        y += 16
        d.text((margin, y), f"表 {page_no}-1 常见导数公式", font=f_h2, fill="black")
        y += 44
        cols = ["函数", "导数", "定义域"]
        col_x = [margin, margin + 300, margin + 620]
        rows = [
            ("$x^n$", "$n x^{n-1}$", "$x > 0$"),
            ("$e^x$", "$e^x$", "$\\mathbb{R}$"),
            ("$\\ln x$", "$1/x$", "$x > 0$"),
            ("$\\sin x$", "$\\cos x$", "$\\mathbb{R}$"),
            ("$\\cos x$", "$-\\sin x$", "$\\mathbb{R}$"),
        ]
        for i, c in enumerate(cols):
            d.text((col_x[i], y), c, font=f_small, fill="black")
        y += 30
        d.line((margin, y, IMG_W - margin, y), fill="black", width=2)
        y += 12
        for r in rows:
            for i, c in enumerate(r):
                d.text((col_x[i], y), c, font=f_small, fill="black")
            y += 32

    # 页脚页码（扫描件常见），不影响文字层判定。
    d.text((IMG_W // 2 - 20, IMG_H - 60), f"{page_no} / {total}", font=f_small, fill="black")
    return img


def main() -> None:
    # Windows 控制台默认 GBK，输出中文与 ✔ 会炸；统一转 UTF-8。
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except (AttributeError, OSError):
        pass

    ap = argparse.ArgumentParser()
    ap.add_argument("--pages", type=int, default=40, help="页数，默认 40")
    ap.add_argument("--out", default=str(OUT))
    args = ap.parse_args()

    out = Path(args.out)
    c = canvas.Canvas(str(out), pagesize=A4)
    c.setTitle("微积分专题（扫描版）")
    c.setAuthor("fixtures/make-textbook.py")

    for p in range(1, args.pages + 1):
        img = draw_page(p, args.pages)
        # 整页贴图：PDF 里只有一张 JPEG，没有任何文字对象 → 扫描版。
        c.drawImage(ImageReader(img), 0, 0, width=PAGE_W, height=PAGE_H)
        c.showPage()
        if p % 10 == 0:
            print(f"  · 已生成 {p}/{args.pages} 页")

    c.save()
    size_mb = out.stat().st_size / 1024 / 1024
    print(f"✔ {out}  {args.pages} 页  {size_mb:.1f} MB")


if __name__ == "__main__":
    main()
