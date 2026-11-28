# Skin AI: Vitiligo + Eczema

**Research question:** Can a convolutional neural network tell vitiligo and eczema apart from
conditions that look similar, and does it work equally well on light, medium, and dark skin?

> **Research tool only. Not a diagnosis. See a dermatologist.**

The model learns from public, already-labelled photos ([Fitzpatrick17k](https://github.com/mattgroh/fitzpatrick17k)).
No photos are collected from people. The headline result is not one accuracy number but
**accuracy split by skin tone** (Fitzpatrick I-II / III-IV / V-VI).

## Pipeline

| Stage | Command | Output |
|---|---|---|
| 1. Ready data in | `python -m skinai.prepare_data` | `data/splits.csv`, `results/data_counts.md` |
| 2. AI learns | `python -m skinai.train --version v1` | `checkpoints/v1.pt`, `results/v1_history.json` |
| 3. Fairness test | `python -m skinai.evaluate --version v1` | `results/v1/report.md` + charts |
| 4. Improve once | `python -m skinai.train --version v2 --balance --oversample-dark 2` | `checkpoints/v2.pt` |
| | `python -m skinai.evaluate --version v2` then `--compare v1 v2` | `results/compare_v1_vs_v2.md` |
| 5. Demo app out | copy `checkpoints/v2.pt` to `app/model.pt`, run `python app/app.py` | Gradio app |

The easiest way to run all of it is the Colab notebook: [`notebooks/skin_ai_colab.ipynb`](notebooks/skin_ai_colab.ipynb)
(Runtime → Change runtime type → T4 GPU).

## Model

- Pretrained **ResNet18** (or EfficientNet-B0 with `--model efficientnet_b0`). Only the last layer is replaced (transfer learning).
- 224×224 images, light augmentation on training images only (flips, small rotations, small brightness/contrast changes: no hue shifts, since skin colour is part of the signal).
- 12 epochs, batch size 32, Adam, learning rate 0.0001. The best epoch is picked on the **validation** set.
- Split: 70% train / 15% validation / 15% test, stratified by condition *and* skin-tone group. The test set is only used by `evaluate`.

## Classes (version 1)

All six exist in Fitzpatrick17k (counts are labelled rows before dead image links are dropped):

| condition | light (I-II) | medium (III-IV) | dark (V-VI) | unknown | total |
|---|---|---|---|---|---|
| vitiligo | 23 | 76 | 60 | 7 | 166 |
| eczema | 116 | 61 | 24 | 3 | 204 |
| psoriasis | 345 | 192 | 85 | 31 | 653 |
| allergic contact dermatitis | 259 | 137 | 24 | 10 | 430 |
| pityriasis rosea | 55 | 109 | 28 | 1 | 193 |
| lupus erythematosus | 154 | 158 | 89 | 9 | 410 |

Two things stand out before any training: **vitiligo has only 23 light-skin images**, and
**eczema and contact dermatitis have very few dark-skin images (24 each)**. Expect wide
confidence intervals in those cells, and say so in the write-up.

Change the class list in [`skinai/config.py`](skinai/config.py).

## Data gaps (read before the write-up)

The original plan named tinea versicolor, pityriasis alba, and healthy skin as classes, and
an eczema severity grade. **Fitzpatrick17k has none of these.** Version 1 uses look-alikes
that are in the dataset instead:

- **lupus erythematosus** as the vitiligo mimic (discoid lupus leaves pale or depigmented patches)
- **allergic contact dermatitis, psoriasis, pityriasis rosea** as the eczema mimics

For version 2 / the spring science fair, adding a second dataset would fill the gaps. Check
each one's licence and whether it has skin-tone labels before using it:

- **SCIN** (Google, crowd-sourced, includes Fitzpatrick labels and many eczema cases)
- **DDI** (Stanford Diverse Dermatology Images, built for skin-tone fairness; access by request)
- DermNet-derived collections for tinea versicolor and pityriasis alba (no skin-tone labels)

Eczema severity grading needs photos graded by doctors (e.g. EASI-scored datasets), which
are rarely public. Treat it as a separate, later model.

Some Fitzpatrick17k image links are dead. `prepare_data` drops those rows and reports how many,
so the counts the model actually trained on are in `results/data_counts.md`.

## What the model does not do

It does not diagnose, it does not know the cause, and it does not choose treatment. It sees one
photo and always picks its closest match from six classes, even for a photo of healthy skin
or something unrelated.

## Rules

- Do not collect photos from friends, family, or school. Public dataset photos only.
- Never claim the app diagnoses anything.
- Report weak results honestly, especially by skin tone. A gap is a finding, not a failure.

## Credits

Fitzpatrick17k: Groh et al., *Evaluating Deep Neural Networks Trained on Clinical Images in
Dermatology with the Fitzpatrick 17k Dataset*, CVPR Workshops 2021. Used under its research
terms. The images belong to their original sources.
