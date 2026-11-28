"""Single place for every setting, so each experiment is easy to change and compare."""
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
IMAGE_DIR = DATA_DIR / "images"
CSV_PATH = DATA_DIR / "fitzpatrick17k.csv"
SPLIT_CSV = DATA_DIR / "splits.csv"
CHECKPOINT_DIR = ROOT / "checkpoints"
RESULTS_DIR = ROOT / "results"

FITZPATRICK_CSV_URL = (
    "https://raw.githubusercontent.com/mattgroh/fitzpatrick17k/main/fitzpatrick17k.csv"
)

# Version 1 classes. Every one of these labels exists in Fitzpatrick17k.
# Vitiligo is the class to get right. The others are look-alikes:
#   - lupus erythematosus: discoid lupus leaves pale / depigmented patches (a vitiligo mimic)
#   - eczema, allergic contact dermatitis, psoriasis, pityriasis rosea: the rashes eczema
#     is most often confused with.
# NOTE: Fitzpatrick17k has NO tinea versicolor, pityriasis alba, tinea, or healthy skin.
# Those need a second dataset (see README, "Data gaps").
CLASSES = [
    "vitiligo",
    "eczema",
    "psoriasis",
    "allergic contact dermatitis",
    "pityriasis rosea",
    "lupus erythematosus",
]

# Fitzpatrick skin type -> the three groups the fairness lab reports on.
def tone_group(fitzpatrick: int) -> str:
    if fitzpatrick in (1, 2):
        return "light (I-II)"
    if fitzpatrick in (3, 4):
        return "medium (III-IV)"
    if fitzpatrick in (5, 6):
        return "dark (V-VI)"
    return "unknown"

TONE_GROUPS = ["light (I-II)", "medium (III-IV)", "dark (V-VI)"]

# Split: 70% train / 15% validation / 15% test. Fixed seed so results are repeatable.
SPLIT = (0.70, 0.15, 0.15)
SEED = 42

# Training settings from the project plan.
MODEL_NAME = "resnet18"  # or "efficientnet_b0"
IMAGE_SIZE = 224
EPOCHS = 12
BATCH_SIZE = 32
LEARNING_RATE = 1e-4

DISCLAIMER = "Research tool only. Not a diagnosis. See a dermatologist."
