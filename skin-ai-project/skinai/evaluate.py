"""Step 5 of the plan: the fairness lab. Runs once per model version on the held-out TEST set.

    python -m skinai.evaluate --version v1
    python -m skinai.evaluate --compare v1 v2      # side-by-side table for the write-up

Writes results/<version>/:
  report.md              every measure from the fairness-lab table, ready to paste
  metrics.json           the same numbers, machine-readable (used by --compare)
  confusion_matrix.png
  accuracy_by_tone.png   the headline chart
  examples_right.png / examples_wrong.png   10 each, with confidence scores
  predictions.csv        one row per test image, for your own digging
"""
import argparse
import json
import math

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
import torch
from PIL import Image
from sklearn.metrics import confusion_matrix, precision_recall_fscore_support
from torch.utils.data import DataLoader

from . import config
from .model import SkinDataset, eval_transform, load_checkpoint


def wilson(k: int, n: int, z: float = 1.96):
    """95% confidence interval for a proportion. Small groups get wide intervals, honestly."""
    if n == 0:
        return (float("nan"), float("nan"))
    p = k / n
    centre = (p + z * z / (2 * n)) / (1 + z * z / n)
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / (1 + z * z / n)
    return (max(0.0, centre - half), min(1.0, centre + half))


def pct(x):
    return "n/a" if x != x else f"{100 * x:.1f}%"


def predict(model, df, classes, device):
    loader = DataLoader(SkinDataset(df, classes, eval_transform), batch_size=64)
    probs = []
    with torch.no_grad():
        for images, _, _ in loader:
            probs.append(torch.softmax(model(images.to(device)), 1).cpu())
    probs = torch.cat(probs).numpy()
    out = df.reset_index(drop=True).copy()
    out["pred"] = [classes[i] for i in probs.argmax(1)]
    out["confidence"] = probs.max(1)
    for i, c in enumerate(classes):
        out[f"p_{c}"] = probs[:, i]
    out["correct"] = out["pred"] == out["label"]
    return out


def tone_accuracy(pred: pd.DataFrame, mask=None):
    rows = []
    d = pred if mask is None else pred[mask]
    for g in config.TONE_GROUPS:
        sub = d[d["tone_group"] == g]
        k, n = int(sub["correct"].sum()), len(sub)
        lo, hi = wilson(k, n)
        rows.append(dict(group=g, n=n, correct=k, acc=k / n if n else float("nan"), lo=lo, hi=hi))
    return rows


def top_confusions(pred, cls, k=3):
    """What `cls` is most often mistaken for, and what is most often mistaken for `cls`."""
    missed = pred[(pred["label"] == cls) & ~pred["correct"]]["pred"].value_counts().head(k)
    false = pred[(pred["pred"] == cls) & ~pred["correct"]]["label"].value_counts().head(k)
    return missed.to_dict(), false.to_dict()


def plot_confusion(cm, classes, path):
    norm = cm / cm.sum(1, keepdims=True).clip(min=1)
    fig, ax = plt.subplots(figsize=(7, 6))
    ax.imshow(norm, cmap="Blues", vmin=0, vmax=1)
    short = [c.replace("allergic contact dermatitis", "contact derm.")
              .replace("lupus erythematosus", "lupus") for c in classes]
    ax.set_xticks(range(len(classes)), short, rotation=40, ha="right")
    ax.set_yticks(range(len(classes)), short)
    for i in range(len(classes)):
        for j in range(len(classes)):
            ax.text(j, i, cm[i, j], ha="center", va="center",
                    color="white" if norm[i, j] > 0.5 else "black")
    ax.set_xlabel("predicted")
    ax.set_ylabel("true")
    ax.set_title("Confusion matrix (counts; colour = row %)")
    fig.tight_layout()
    fig.savefig(path, dpi=150)
    plt.close(fig)


def plot_tone(all_rows, vit_rows, path):
    fig, ax = plt.subplots(figsize=(7, 4))
    x = np.arange(len(config.TONE_GROUPS))
    for off, rows, label, color in [(-0.2, all_rows, "all conditions", "#0f766e"),
                                     (0.2, vit_rows, "vitiligo only (recall)", "#f59e0b")]:
        acc = np.array([r["acc"] for r in rows])
        err = np.array([[r["acc"] - r["lo"] for r in rows], [r["hi"] - r["acc"] for r in rows]])
        ax.bar(x + off, acc, 0.4, yerr=np.nan_to_num(err), capsize=4, label=label, color=color)
        for xi, r in zip(x + off, rows):
            top = r["hi"] if r["hi"] == r["hi"] else 0
            ax.text(xi, top + 0.02, f"n={r['n']}", ha="center", fontsize=8)
    ax.set_xticks(x, config.TONE_GROUPS)
    ax.set_ylim(0, 1.18)
    ax.set_yticks(np.linspace(0, 1, 6))
    ax.set_ylabel("accuracy")
    ax.set_title("Accuracy by skin tone (bars = 95% CI)")
    ax.legend(loc="upper center", ncol=2, frameon=False)
    fig.tight_layout()
    fig.savefig(path, dpi=150)
    plt.close(fig)


def plot_examples(pred, path, title):
    pred = pred.head(10)
    fig, axes = plt.subplots(2, 5, figsize=(15, 7))
    for ax in axes.flat:
        ax.axis("off")
    for ax, (_, r) in zip(axes.flat, pred.iterrows()):
        ax.imshow(Image.open(r["image_path"]).convert("RGB"))
        ax.set_title(f"true: {r['label']}\npred: {r['pred']} ({100 * r['confidence']:.0f}%)\n"
                     f"{r['tone_group']}", fontsize=8)
    fig.suptitle(title)
    fig.tight_layout()
    fig.savefig(path, dpi=110)
    plt.close(fig)


def evaluate(version: str):
    device = "cuda" if torch.cuda.is_available() else "cpu"
    model, classes = load_checkpoint(config.CHECKPOINT_DIR / f"{version}.pt", device)
    df = pd.read_csv(config.SPLIT_CSV)
    test = df[(df["split"] == "test") & df["label"].isin(classes)]
    pred = predict(model, test, classes, device)

    out = config.RESULTS_DIR / version
    out.mkdir(parents=True, exist_ok=True)
    pred.to_csv(out / "predictions.csv", index=False)

    overall = pred["correct"].mean()
    lo, hi = wilson(int(pred["correct"].sum()), len(pred))
    prec, rec, f1, support = precision_recall_fscore_support(
        pred["label"], pred["pred"], labels=classes, zero_division=0)
    per_class = {c: dict(precision=float(prec[i]), recall=float(rec[i]), f1=float(f1[i]),
                         n=int(support[i])) for i, c in enumerate(classes)}
    cm = confusion_matrix(pred["label"], pred["pred"], labels=classes)
    tone_all = tone_accuracy(pred)
    tone_vit = tone_accuracy(pred, pred["label"] == "vitiligo")
    tone_ecz = tone_accuracy(pred, pred["label"] == "eczema")

    plot_confusion(cm, classes, out / "confusion_matrix.png")
    plot_tone(tone_all, tone_vit, out / "accuracy_by_tone.png")
    plot_examples(pred[pred["correct"]].sort_values("confidence", ascending=False),
                  out / "examples_right.png", f"{version}: 10 correct (most confident)")
    plot_examples(pred[~pred["correct"]].sort_values("confidence", ascending=False),
                  out / "examples_wrong.png", f"{version}: 10 wrong (most confident mistakes)")

    metrics = dict(version=version, n_test=len(pred), overall_acc=float(overall),
                   overall_ci=[lo, hi], per_class=per_class, confusion_matrix=cm.tolist(),
                   classes=classes, tone_all=tone_all, tone_vitiligo=tone_vit,
                   tone_eczema=tone_ecz)
    (out / "metrics.json").write_text(json.dumps(metrics, indent=2))

    def tone_lines(rows):
        return [f"| {r['group']} | {r['n']} | {pct(r['acc'])} | {pct(r['lo'])} - {pct(r['hi'])} |"
                for r in rows]

    lines = [f"# Fairness lab: {version}", "",
             f"Test set: {len(pred)} images the model never trained on. {config.DISCLAIMER}", "",
             "## Overall accuracy", "",
             f"**{pct(overall)}** (95% CI {pct(lo)} - {pct(hi)})", "",
             "## Accuracy by skin tone (headline result)", "",
             "| skin tone | test images | accuracy | 95% CI |", "|---|---|---|---|",
             *tone_lines(tone_all), "",
             "Vitiligo only (of real vitiligo photos in each group, how many were caught):", "",
             "| skin tone | vitiligo images | recall | 95% CI |", "|---|---|---|---|",
             *tone_lines(tone_vit), "",
             "Eczema only:", "",
             "| skin tone | eczema images | recall | 95% CI |", "|---|---|---|---|",
             *tone_lines(tone_ecz), "",
             "![accuracy by tone](accuracy_by_tone.png)", "",
             "## Per condition", "",
             "Recall: of 100 real photos of this condition, how many were caught. "
             "Precision: of 100 photos the model called this condition, how many really were.", "",
             "| condition | test images | recall | precision | F1 |", "|---|---|---|---|---|"]
    lines += [f"| {c} | {m['n']} | {pct(m['recall'])} | {pct(m['precision'])} | {m['f1']:.2f} |"
              for c, m in per_class.items()]
    lines += ["", "## Top confusions", ""]
    for c in ("vitiligo", "eczema"):
        if c in classes:
            missed, false = top_confusions(pred, c)
            fmt = lambda d: ", ".join(f"{k} ({v})" for k, v in d.items()) or "none"
            lines += [f"- **{c}** photos were mistaken for: {fmt(missed)}",
                      f"- photos wrongly called **{c}** were really: {fmt(false)}"]
    lines += ["", "![confusion matrix](confusion_matrix.png)", "",
              "## Examples", "", "![right](examples_right.png)", "", "![wrong](examples_wrong.png)",
              "", "## Notes", "",
              "- Groups with few test images have wide confidence intervals. A gap between two "
              "groups only means something if their intervals do not overlap much.",
              "- If accuracy is lower on dark skin, say so plainly and give likely reasons "
              "(e.g. fewer dark-skin training images: see data_counts.md). That is a finding, "
              "not a failure."]
    (out / "report.md").write_text("\n".join(lines))
    print("\n".join(lines[:40]))
    print(f"\nFull report: {out / 'report.md'}")


def compare(versions):
    ms = [json.loads((config.RESULTS_DIR / v / "metrics.json").read_text()) for v in versions]
    lines = ["# Version comparison (same test set)", "",
             "| measure | " + " | ".join(versions) + " |", "|---" * (len(versions) + 1) + "|",
             "| overall accuracy | " + " | ".join(pct(m["overall_acc"]) for m in ms) + " |"]
    for i, g in enumerate(config.TONE_GROUPS):
        lines.append(f"| accuracy, {g} | " + " | ".join(pct(m["tone_all"][i]["acc"]) for m in ms) + " |")
    for i, g in enumerate(config.TONE_GROUPS):
        lines.append(f"| vitiligo recall, {g} | "
                     + " | ".join(pct(m["tone_vitiligo"][i]["acc"]) for m in ms) + " |")
    for c in ms[0]["classes"]:
        lines.append(f"| {c} recall | "
                     + " | ".join(pct(m["per_class"].get(c, {}).get("recall", float("nan")))
                                  for m in ms) + " |")
    text = "\n".join(lines)
    (config.RESULTS_DIR / f"compare_{'_vs_'.join(versions)}.md").write_text(text)
    print(text)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--version", default="v1")
    p.add_argument("--compare", nargs="+", metavar="VERSION")
    args = p.parse_args()
    if args.compare:
        compare(args.compare)
    else:
        evaluate(args.version)


if __name__ == "__main__":
    main()
