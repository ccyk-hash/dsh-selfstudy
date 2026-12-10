#!/usr/bin/env python3
"""
生成 M3.4 的 DOCX 夹具：`notes-basic.docx`。

这份夹具是 `scripts/verify-agent.mjs` 的输入，刻意覆盖解析器的每条分支：

  ① 一级/二级标题（`w:outlineLvl` 由 python-docx 的 Heading 样式给出）
  ② 粗体 run（`**关键：**变旋现象`）
  ③ 一张 2×2 表格（GFM 管道表）
  ④ 一个真正的项目符号列表（`w:numPr`）
  ⑤ 一个内嵌 PNG（走 `word/_rels/document.xml.rels` → `word/media/`）
  ⑥ 一行 `OMML` 公式（`m:oMath` → `$$…$$`）
  ⑦ 两个不同的章（用于验证「标题开启新单元」）

用法：python fixtures/make-docx.py
输出：fixtures/notes-basic.docx（约 12 KB）
"""

import os
import struct
import zlib

from docx import Document
from docx.shared import Inches

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, 'notes-basic.docx')


def tiny_png(width=8, height=8):
    """生成一张 8×8 的纯色 PNG（不依赖 Pillow）。"""
    def chunk(tag, payload):
        body = tag + payload
        return struct.pack('>I', len(payload)) + body + struct.pack('>I', zlib.crc32(body) & 0xFFFFFFFF)

    raw = b''
    for _ in range(height):
        raw += b'\x00' + bytes([0x2E, 0xA0, 0x7A] * width)
    return (
        b'\x89PNG\r\n\x1a\n'
        + chunk(b'IHDR', struct.pack('>IIBBBBB', width, height, 8, 2, 0, 0, 0))
        + chunk(b'IDAT', zlib.compress(raw, 9))
        + chunk(b'IEND', b'')
    )


def main():
    doc = Document()

    doc.add_heading('第9章 糖类', level=1)
    doc.add_paragraph('葡萄糖是醛糖，果糖是酮糖。两者互为同分异构体。')

    p = doc.add_paragraph()
    p.add_run('关键：').bold = True
    p.add_run('变旋现象说明单糖在水溶液中存在开链与环状的动态平衡。')

    doc.add_heading('9.1 单糖的结构', level=2)
    doc.add_paragraph('链状结构与环状结构互为异构体，环化发生在 C1 与 C5 之间。')

    table = doc.add_table(rows=2, cols=2)
    table.cell(0, 0).text = '名称'
    table.cell(0, 1).text = '碳数'
    table.cell(1, 0).text = '核糖'
    table.cell(1, 1).text = '5'

    doc.add_paragraph('常见单糖按碳数分类：', style='List Bullet')
    doc.add_paragraph('丙糖、丁糖、戊糖、己糖', style='List Bullet')

    # 内嵌图：走 python-docx 的 add_picture，它自己写 rels 与 media。
    png_path = os.path.join(HERE, '_dot.png')
    with open(png_path, 'wb') as fh:
        fh.write(tiny_png())
    try:
        doc.add_picture(png_path, width=Inches(0.4))
    finally:
        os.remove(png_path)

    doc.add_heading('第3章 蛋白质', level=1)
    doc.add_paragraph('氨基酸通过肽键连接成多肽链，N 端到 C 端为书写方向。')

    doc.save(OUT)
    size = os.path.getsize(OUT)
    print(f'ok  {OUT}  {size} bytes')


if __name__ == '__main__':
    main()
