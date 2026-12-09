# -*- coding: utf-8 -*-
"""
FSRS-5 差分基准生成器 —— 供 `scripts/verify-fsrs.mjs` 调用。

不重写算法：直接 import 真实的 `study.py`，调它的 `schedule()`，把每一步结果
序列化成 JSON 交给 Node 侧比对。这样基准永远是"生产代码本身"，而不是我抄的副本。

用法（由 verify-fsrs.mjs 自动调用，一般无需手跑）：
    python scripts/fsrs-ref.py --db <study.db> --out <ref.json> [--rounds 3]
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
import sys
from pathlib import Path

# 固定的时间基准：两侧必须完全一致，否则 elapsed 不同会污染对比。
BASE_TS = 1796784000.0   # 2026-12-09T00:00:00Z
ROUND_STRIDE_DAYS = 5.0  # 每轮推进 5 天，让 retrievability 落在有意义区间


def load_study_module(path: Path):
    """按文件路径加载 study.py，绕开包结构与 sys.path。"""
    spec = importlib.util.spec_from_file_location("study_under_test", path)
    if spec is None or spec.loader is None:
        raise SystemExit(f"无法加载 study.py: {path}")
    mod = importlib.util.module_from_spec(spec)
    sys.modules["study_under_test"] = mod
    spec.loader.exec_module(mod)
    return mod


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", required=True, help="study.db 路径")
    ap.add_argument("--out", required=True, help="输出 JSON 路径")
    ap.add_argument("--study-py", default=os.environ.get(
        "STUDY_PY", "D:/workbuddy/sutdy/tools/study/study.py"))
    ap.add_argument("--rounds", type=int, default=3)
    args = ap.parse_args()

    study = load_study_module(Path(args.study_py))

    import sqlite3
    conn = sqlite3.connect(args.db)
    conn.row_factory = sqlite3.Row
    cards = conn.execute(
        "SELECT id, s, d, state, reps, lapses, last FROM cards ORDER BY id"
    ).fetchall()
    conn.close()

    cases = []
    # 初始状态表：Node 侧按 id 取回同一份起点，避免两边各查一次库产生偏差。
    initial = {}
    for card in cards:
        base = {
            "s": card["s"] or 0.0,
            "d": card["d"] or 0.0,
            "state": card["state"] or 0,
            "reps": card["reps"] or 0,
            "lapses": card["lapses"] or 0,
            "last": card["last"] or 0.0,
        }
        initial[card["id"]] = base
        # 每条序列 = 固定评分跑 rounds 轮，逐轮把结果喂回下一轮。
        for grade in (1, 2, 3, 4):
            row = dict(base)
            steps = []
            for r in range(args.rounds):
                now = BASE_TS + r * ROUND_STRIDE_DAYS * study.DAY
                res = study.schedule(row, grade, now)
                steps.append({
                    "round": r,
                    "s": res["s"],
                    "d": res["d"],
                    "due": res["due"],
                    "state": res["state"],
                    "reps": res["reps"],
                    "lapses": res["lapses"],
                    "interval": res["interval"],
                })
                row = {
                    "s": res["s"], "d": res["d"], "state": res["state"],
                    "reps": res["reps"], "lapses": res["lapses"],
                    "last": res["last"],
                }
            cases.append({"id": card["id"], "grade": grade, "steps": steps})

    # 合成用例：真实 916 张卡的 s 全从 0 起步，3 轮内到不了高稳定度区间，
    # 因此 lapse 的 `min(interval, 1.0)` 上限永远走不到（retention=0.9 时
    # intervalDays(s) === s，只有 s > 1 才触发该分支）。这里补一批高 s / 低 r 的
    # 合成卡，把这条边界也纳入门禁，避免"门禁通过但漏检"。
    synthetic = []
    for s0 in (2.0, 5.0, 21.0, 100.0, 365.0, 3650.0, 36500.0):
        for d0 in (1.0, 3.0, 5.0, 7.1949, 10.0):
            # last 放得足够久远，让 r 落在 0.02~0.9 的不同区间
            for lag_days in (0.0, 1.0, 7.0, 30.0, 365.0):
                cid = f"__synthetic__/s{s0:g}_d{d0:g}_lag{lag_days:g}"
                base = {
                    "s": s0, "d": d0, "state": 2, "reps": 3, "lapses": 0,
                    "last": BASE_TS - lag_days * study.DAY,
                }
                initial[cid] = base
                for grade in (1, 2, 3, 4):
                    row = dict(base)
                    steps = []
                    for r in range(args.rounds):
                        now = BASE_TS + r * ROUND_STRIDE_DAYS * study.DAY
                        res = study.schedule(row, grade, now)
                        steps.append({
                            "round": r,
                            "s": res["s"], "d": res["d"], "due": res["due"],
                            "state": res["state"], "reps": res["reps"],
                            "lapses": res["lapses"], "interval": res["interval"],
                        })
                        row = {
                            "s": res["s"], "d": res["d"], "state": res["state"],
                            "reps": res["reps"], "lapses": res["lapses"],
                            "last": res["last"],
                        }
                    cases.append({"id": cid, "grade": grade, "steps": steps})
                    synthetic.append(cid)

    # 负 elapsed 边界：last 晚于 now 时 `retrievability` 里的 `max(0, elapsed)`
    # 才会起作用。正常数据永远不会出现，但公式里这一层保护不能省，
    # 因此单独造一批"时钟回拨"的卡把它纳入门禁。
    for lag_days in (-1.0, -30.0, -365.0):
        cid = f"__synthetic__/future_lag{lag_days:g}"
        base = {
            "s": 21.0, "d": 5.0, "state": 2, "reps": 3, "lapses": 0,
            "last": BASE_TS - lag_days * study.DAY,
        }
        initial[cid] = base
        for grade in (1, 2, 3, 4):
            row = dict(base)
            steps = []
            for r in range(args.rounds):
                now = BASE_TS + r * ROUND_STRIDE_DAYS * study.DAY
                res = study.schedule(row, grade, now)
                steps.append({
                    "round": r,
                    "s": res["s"], "d": res["d"], "due": res["due"],
                    "state": res["state"], "reps": res["reps"],
                    "lapses": res["lapses"], "interval": res["interval"],
                })
                row = {
                    "s": res["s"], "d": res["d"], "state": res["state"],
                    "reps": res["reps"], "lapses": res["lapses"],
                    "last": res["last"],
                }
            cases.append({"id": cid, "grade": grade, "steps": steps})
            synthetic.append(cid)

    payload = {
        "base_ts": BASE_TS,
        "round_stride_days": ROUND_STRIDE_DAYS,
        "weights": list(study.W),
        "decay": study.DECAY,
        "factor": study.FACTOR,
        "day": study.DAY,
        "retention": study.RETENTION,
        "card_count": len(cards),
        "synthetic_count": len(set(synthetic)),
        "cards": initial,
        "cases": cases,
    }
    Path(args.out).write_text(
        json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    print(f"[ref] cards={len(cards)} synthetic={len(set(synthetic))} "
          f"cases={len(cases)} "
          f"steps={sum(len(c['steps']) for c in cases)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
