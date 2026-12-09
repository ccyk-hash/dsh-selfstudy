#!/usr/bin/env python
"""生成 M2.1 验收用的 slides 夹具：一份 PPTX，随后由 PowerPoint 导出 PDF。

为什么不直接手搓 PDF：计划要求的是「PPT 导出 PDF」，版式必须真的带标题占位符
和项目符号层级，否则 `slides` 角色的单元切分（每个 `slide_deck` 一段）测不出
真实形态。用 python-pptx 造出带标题/正文两级缩进的幻灯片，再交给 PowerPoint
导出，得到的 PDF 与老师发的课件同构。
"""
from pathlib import Path

from pptx import Presentation
from pptx.util import Inches, Pt

OUT = Path(__file__).resolve().parent / "slides-linear-algebra.pptx"

TOPICS = [
    ("线性代数 · 第1讲 矩阵与行列式", [
        ("矩阵的定义", 0),
        ("m×n 个数排成的矩形表", 1),
        ("记作 $A=(a_{ij})$", 1),
        ("行列式的几何意义", 0),
        ("二阶行列式 = 平行四边形有向面积", 1),
        ("$\\det A = a_{11}a_{22} - a_{12}a_{21}$", 1),
    ]),
    ("第2讲 矩阵的秩", [
        ("秩的定义", 0),
        ("非零子式的最高阶数", 1),
        ("$r(A) \\le \\min(m,n)$", 1),
        ("秩与线性相关性", 0),
        ("行向量组的极大无关组所含向量个数", 1),
    ]),
    ("第3讲 线性方程组", [
        ("齐次方程组 $Ax=0$", 0),
        ("总有零解；有非零解 $\\iff r(A)<n$", 1),
        ("非齐次方程组 $Ax=b$", 0),
        ("有解 $\\iff r(A)=r(A|b)$", 1),
        ("唯一解 $\\iff r(A)=r(A|b)=n$", 1),
    ]),
    ("第4讲 特征值与特征向量", [
        ("定义", 0),
        ("$A\\xi = \\lambda\\xi$，$\\xi \\ne 0$", 1),
        ("特征多项式", 0),
        ("$|\\lambda I - A| = 0$", 1),
        ("相似对角化", 0),
        ("n 个线性无关的特征向量 $\\iff$ 可对角化", 1),
    ]),
    ("第5讲 二次型", [
        ("标准形", 0),
        ("$f = x^{T}Ax$，$A$ 对称", 1),
        ("正定性", 0),
        ("顺序主子式全大于零", 1),
        ("惯性定理", 0),
        ("正负惯性指数在合同变换下不变", 1),
    ]),
]


def main() -> None:
    prs = Presentation()
    prs.slide_width = Inches(13.333)
    prs.slide_height = Inches(7.5)

    cover = prs.slides.add_slide(prs.slide_layouts[0])
    cover.shapes.title.text = "线性代数 期末冲刺"
    cover.placeholders[1].text = "第1–5讲 · 矩阵 / 秩 / 方程组 / 特征值 / 二次型"

    for title, bullets in TOPICS:
        slide = prs.slides.add_slide(prs.slide_layouts[1])
        slide.shapes.title.text = title
        body = slide.placeholders[1].text_frame
        body.text = bullets[0][0]
        for text, level in bullets[1:]:
            para = body.add_paragraph()
            para.text = text
            para.level = level

    prs.save(OUT)
    print(f"wrote {OUT} ({OUT.stat().st_size} bytes, {len(prs.slides.__iter__.__self__._sldIdLst)} slides)")


if __name__ == "__main__":
    main()
