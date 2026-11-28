"""Step 7 of the plan: the demo app. Upload a photo, see the top 3 conditions with confidence.

Run locally:      python app/app.py
Hugging Face:     upload this folder (app.py, requirements.txt, model.pt) as a Gradio Space.

model.pt is a checkpoint from training: copy checkpoints/v2.pt (or v1.pt) here as model.pt.
This file is self-contained on purpose so the Space needs nothing else from the repo.
"""
import os
from pathlib import Path

import gradio as gr
import torch
from torch import nn
from torchvision import models, transforms

DISCLAIMER = "Research tool only. Not a diagnosis. See a dermatologist."
MODEL_PATH = Path(__file__).with_name("model.pt")

preprocess = transforms.Compose([
    transforms.Resize(256),
    transforms.CenterCrop(224),
    transforms.ToTensor(),
    transforms.Normalize([0.485, 0.456, 0.406], [0.229, 0.224, 0.225]),
])


def load_model():
    ckpt = torch.load(MODEL_PATH, map_location="cpu", weights_only=False)
    classes = ckpt["classes"]
    if ckpt["model_name"] == "resnet18":
        model = models.resnet18(weights=None)
        model.fc = nn.Linear(model.fc.in_features, len(classes))
    else:
        model = models.efficientnet_b0(weights=None)
        model.classifier[1] = nn.Linear(model.classifier[1].in_features, len(classes))
    model.load_state_dict(ckpt["state_dict"])
    return model.eval(), classes


model, classes = load_model()


def predict(image):
    if image is None:
        return {}
    with torch.no_grad():
        probs = torch.softmax(model(preprocess(image.convert("RGB")).unsqueeze(0)), 1)[0]
    return {c.title(): float(p) for c, p in zip(classes, probs)}


ABOUT = f"""
**{DISCLAIMER}**

This model was trained on public, already-labelled photos (Fitzpatrick17k) to tell
vitiligo and eczema apart from conditions that look similar:
{", ".join(classes)}.

It only sees one photo. A dermatologist takes a history, examines the skin, and uses tools
such as a Wood's lamp. The model **cannot** say "healthy skin" or name any condition outside
this list; it will always pick its closest match, even for an unrelated photo.

Accuracy differs by skin tone. See the project's fairness results before trusting any output.
Uploaded photos are not stored.
"""

with gr.Blocks(title="Skin AI research demo") as demo:
    gr.Markdown(f"# Skin AI: vitiligo + eczema research demo\n\n### {DISCLAIMER}")
    with gr.Row():
        inp = gr.Image(type="pil", label="Skin photo")
        out = gr.Label(num_top_classes=3, label="Top 3 matches (model confidence)")
    gr.Button("Analyse", variant="primary").click(predict, inp, out)
    gr.Markdown(ABOUT)

if __name__ == "__main__":
    demo.launch(share=os.environ.get("GRADIO_SHARE") == "1")
