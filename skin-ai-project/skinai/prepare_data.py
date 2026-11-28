"""Step 2 of the plan: get the data.

    python -m skinai.prepare_data              # count table + split + download images
    python -m skinai.prepare_data --no-download  # count table + split only

What it does:
  1. Downloads the Fitzpatrick17k label file (one row per image, with a public image URL).
  2. Keeps only the classes in config.CLASSES.
  3. Writes results/data_counts.md: images per condition and per skin-tone group.
  4. Downloads each image (some source links are dead; those rows are dropped and counted).
  5. Splits 70/15/15, stratified by condition AND skin-tone group, so every split has
     the same mix. The test split is never used for training or model selection.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor

import pandas as pd
import requests
from sklearn.model_selection import train_test_split
from tqdm import tqdm

from . import config

HEADERS = {"User-Agent": "skin-ai-research-project/1.0"}


def load_labels() -> pd.DataFrame:
    config.DATA_DIR.mkdir(parents=True, exist_ok=True)
    if not config.CSV_PATH.exists():
        print("Downloading Fitzpatrick17k label file...")
        r = requests.get(config.FITZPATRICK_CSV_URL, timeout=60)
        r.raise_for_status()
        config.CSV_PATH.write_bytes(r.content)
    df = pd.read_csv(config.CSV_PATH)
    df = df[df["label"].isin(config.CLASSES)].copy()
    df["tone_group"] = df["fitzpatrick_scale"].apply(config.tone_group)
    df["image_path"] = df["md5hash"].apply(lambda h: str(config.IMAGE_DIR / f"{h}.jpg"))
    return df.reset_index(drop=True)


def count_table(df: pd.DataFrame) -> str:
    table = pd.crosstab(df["label"], df["tone_group"], margins=True, margins_name="total")
    cols = [c for c in config.TONE_GROUPS + ["unknown", "total"] if c in table.columns]
    table = table.reindex(index=config.CLASSES + ["total"], columns=cols, fill_value=0)
    lines = ["| condition | " + " | ".join(cols) + " |", "|---" * (len(cols) + 1) + "|"]
    for name, row in table.iterrows():
        lines.append(f"| {name} | " + " | ".join(str(int(v)) for v in row) + " |")
    return "\n".join(lines)


def _download(row) -> bool:
    path = config.IMAGE_DIR / f"{row.md5hash}.jpg"
    if path.exists() and path.stat().st_size > 0:
        return True
    try:
        r = requests.get(row.url, headers=HEADERS, timeout=30)
        if r.status_code != 200 or not r.headers.get("content-type", "").startswith("image"):
            return False
        path.write_bytes(r.content)
        return True
    except requests.RequestException:
        return False


def download_images(df: pd.DataFrame) -> pd.DataFrame:
    config.IMAGE_DIR.mkdir(parents=True, exist_ok=True)
    rows = list(df.itertuples())
    with ThreadPoolExecutor(max_workers=16) as pool:
        ok = list(tqdm(pool.map(_download, rows), total=len(rows), desc="images"))
    df = df[ok].reset_index(drop=True)
    print(f"Downloaded {sum(ok)} / {len(ok)} images ({len(ok) - sum(ok)} dead links dropped).")
    return df


def _merge_small(strata: pd.Series, labels: pd.Series, min_size: int) -> pd.Series:
    """Fold strata too small to split into the same condition's largest stratum."""
    strata = strata.copy()
    counts = strata.value_counts()
    small = strata.map(counts) < min_size
    for label in labels[small].unique():
        own = strata[(labels == label) & ~small]
        target = own.value_counts().idxmax() if len(own) else label
        strata[small & (labels == label)] = target
    return strata


def split(df: pd.DataFrame) -> pd.DataFrame:
    train_frac, val_frac, test_frac = config.SPLIT
    strata = _merge_small(df["label"] + "|" + df["tone_group"], df["label"], 3)
    train, rest = train_test_split(
        df, test_size=val_frac + test_frac, stratify=strata, random_state=config.SEED
    )
    rest_strata = _merge_small(strata.loc[rest.index], rest["label"], 2)
    val, test = train_test_split(
        rest, test_size=test_frac / (val_frac + test_frac), stratify=rest_strata,
        random_state=config.SEED,
    )
    train, val, test = train.assign(split="train"), val.assign(split="val"), test.assign(split="test")
    return pd.concat([train, val, test]).reset_index(drop=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--no-download", action="store_true", help="skip image download")
    args = parser.parse_args()

    df = load_labels()
    config.RESULTS_DIR.mkdir(exist_ok=True)
    report = ["# Data counts (Fitzpatrick17k, version 1 classes)", "",
              "## All labelled rows", "", count_table(df), ""]

    if not args.no_download:
        df = download_images(df)
        report += ["## Rows with a downloadable image (what the model actually sees)", "",
                   count_table(df), ""]

    df = split(df)
    df.to_csv(config.SPLIT_CSV, index=False)
    sizes = df["split"].value_counts()
    report += ["## Split sizes", "", "| split | images |", "|---|---|"]
    report += [f"| {s} | {sizes.get(s, 0)} |" for s in ("train", "val", "test")] + [""]
    (config.RESULTS_DIR / "data_counts.md").write_text("\n".join(report))
    print("\n".join(report))
    print(f"Wrote {config.SPLIT_CSV} and results/data_counts.md")


if __name__ == "__main__":
    main()
