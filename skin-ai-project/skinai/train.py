"""Steps 4 and 6 of the plan: train a version of the model.

    python -m skinai.train --version v1
    python -m skinai.train --version v2 --balance            # fix: balance the classes
    python -m skinai.train --version v2 --oversample-dark    # fix: more dark-skin images per epoch
    python -m skinai.train --version v2 --model efficientnet_b0

The best epoch is chosen on the VALIDATION set. The test set is not touched here.
"""
import argparse
import json
import time

import pandas as pd
import torch
from torch import nn
from torch.utils.data import DataLoader, WeightedRandomSampler

from . import config
from .model import SkinDataset, build_model, eval_transform, train_transform


def make_sampler(train_df: pd.DataFrame, balance: bool, oversample_dark: float):
    """Optional fixes for version 2. Returns None (plain shuffling) if neither is set."""
    if not balance and oversample_dark <= 1:
        return None
    weights = pd.Series(1.0, index=train_df.index)
    if balance:  # every condition gets equal total weight
        weights /= train_df["label"].map(train_df["label"].value_counts())
    if oversample_dark > 1:
        weights[train_df["tone_group"] == "dark (V-VI)"] *= oversample_dark
    return WeightedRandomSampler(torch.tensor(weights.values, dtype=torch.double),
                                 num_samples=len(train_df), replacement=True)


def run_epoch(model, loader, device, criterion, optimizer=None):
    training = optimizer is not None
    model.train(training)
    total_loss, correct, n = 0.0, 0, 0
    with torch.set_grad_enabled(training):
        for images, labels, _ in loader:
            images, labels = images.to(device), labels.to(device)
            logits = model(images)
            loss = criterion(logits, labels)
            if training:
                optimizer.zero_grad()
                loss.backward()
                optimizer.step()
            total_loss += loss.item() * len(labels)
            correct += (logits.argmax(1) == labels).sum().item()
            n += len(labels)
    return total_loss / n, correct / n


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--version", default="v1")
    p.add_argument("--model", default=config.MODEL_NAME)
    p.add_argument("--epochs", type=int, default=config.EPOCHS)
    p.add_argument("--batch-size", type=int, default=config.BATCH_SIZE)
    p.add_argument("--lr", type=float, default=config.LEARNING_RATE)
    p.add_argument("--balance", action="store_true")
    p.add_argument("--oversample-dark", type=float, default=1.0, metavar="FACTOR")
    p.add_argument("--no-pretrained", action="store_true", help="for offline smoke tests only")
    p.add_argument("--workers", type=int, default=2)
    args = p.parse_args()

    torch.manual_seed(config.SEED)
    device = "cuda" if torch.cuda.is_available() else "cpu"
    print(f"Device: {device}")

    df = pd.read_csv(config.SPLIT_CSV)
    classes = [c for c in config.CLASSES if c in set(df["label"])]
    train_df, val_df = df[df["split"] == "train"], df[df["split"] == "val"]
    print(f"Train {len(train_df)}  Val {len(val_df)}  Classes {classes}")

    sampler = make_sampler(train_df.reset_index(drop=True), args.balance, args.oversample_dark)
    train_loader = DataLoader(SkinDataset(train_df, classes, train_transform),
                              batch_size=args.batch_size, shuffle=sampler is None,
                              sampler=sampler, num_workers=args.workers)
    val_loader = DataLoader(SkinDataset(val_df, classes, eval_transform),
                            batch_size=args.batch_size, num_workers=args.workers)

    model = build_model(args.model, len(classes), pretrained=not args.no_pretrained).to(device)
    criterion = nn.CrossEntropyLoss()
    optimizer = torch.optim.Adam(model.parameters(), lr=args.lr)

    config.CHECKPOINT_DIR.mkdir(exist_ok=True)
    out_path = config.CHECKPOINT_DIR / f"{args.version}.pt"
    best_acc, history = -1.0, []
    for epoch in range(1, args.epochs + 1):
        t = time.time()
        tr_loss, tr_acc = run_epoch(model, train_loader, device, criterion, optimizer)
        va_loss, va_acc = run_epoch(model, val_loader, device, criterion)
        history.append(dict(epoch=epoch, train_loss=tr_loss, train_acc=tr_acc,
                            val_loss=va_loss, val_acc=va_acc))
        flag = ""
        if va_acc > best_acc:
            best_acc, flag = va_acc, "  <- best, saved"
            torch.save({"state_dict": model.state_dict(), "classes": classes,
                        "model_name": args.model, "args": vars(args), "epoch": epoch}, out_path)
        print(f"epoch {epoch:2d}  train loss {tr_loss:.3f} acc {tr_acc:.3f}  "
              f"val loss {va_loss:.3f} acc {va_acc:.3f}  ({time.time() - t:.0f}s){flag}")

    config.RESULTS_DIR.mkdir(exist_ok=True)
    (config.RESULTS_DIR / f"{args.version}_history.json").write_text(
        json.dumps({"args": vars(args), "best_val_acc": best_acc, "history": history}, indent=2))
    print(f"Best validation accuracy {best_acc:.3f}. Saved {out_path}")


if __name__ == "__main__":
    main()
