"use client";

import * as React from "react";
import * as Slider from "@radix-ui/react-slider";
import { Check, Link2, Wallet } from "lucide-react";
import type { PlanAnswers } from "@/lib/data/types";
import { cn } from "@/lib/utils";

/** Compact, URL-safe encoding of a plan so a build can be shared or bookmarked. */
export function encodePlan(answers: PlanAnswers): string {
  const json = JSON.stringify(answers);
  const b64 = typeof window === "undefined" ? Buffer.from(json).toString("base64") : window.btoa(unescape(encodeURIComponent(json)));
  return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodePlan(value: string | null): PlanAnswers | null {
  if (!value) return null;
  try {
    const b64 = value.replace(/-/g, "+").replace(/_/g, "/");
    const json = decodeURIComponent(escape(window.atob(b64)));
    const parsed = JSON.parse(json);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    // Only keep values of the shapes PlanAnswers allows.
    const clean: PlanAnswers = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "number" && Number.isFinite(v)) clean[k] = v;
      else if (typeof v === "string" && v.length < 80) clean[k] = v;
      else if (Array.isArray(v) && v.every((x) => typeof x === "string")) clean[k] = v.slice(0, 10);
    }
    return clean;
  } catch {
    return null;
  }
}

export function BuildToolbar({
  budget,
  total,
  hasBudget,
  shareUrl,
  onBudgetCommit,
}: {
  budget: number;
  total: number;
  hasBudget: boolean;
  shareUrl: string;
  onBudgetCommit: (budget: number) => void;
}) {
  const [draft, setDraft] = React.useState(budget);
  const [copied, setCopied] = React.useState(false);
  // Follow outside budget changes (e.g. the AI assistant raised it) without an effect.
  const [lastBudget, setLastBudget] = React.useState(budget);
  if (budget !== lastBudget) {
    setLastBudget(budget);
    setDraft(budget);
  }

  async function share() {
    try {
      if (navigator.share && window.matchMedia("(pointer: coarse)").matches) {
        await navigator.share({ title: "My HardwareNeeds build", url: shareUrl });
        return;
      }
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // User cancelled the share sheet, or clipboard is blocked — nothing to do.
    }
  }

  const over = total - draft;

  return (
    <div className="sticky top-[4.25rem] z-30 mt-8 rounded-xl border border-border bg-canvas-raised/90 p-4 backdrop-blur-md sm:p-5">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center">
        {hasBudget && (
          <div className="flex flex-1 items-center gap-4">
            <Wallet className="h-4 w-4 shrink-0 text-accent" aria-hidden />
            <div className="flex-1">
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-[12px] text-text-faint">Budget</span>
                <span className="font-mono text-[13px] tabular-nums text-text">
                  ${draft.toLocaleString("en-US")}
                  <span className={cn("ml-2 text-[11.5px]", over > draft * 0.03 ? "text-warning" : "text-text-faint")}>
                    {over > 0 ? `$${over.toLocaleString("en-US")} over` : `$${Math.abs(over).toLocaleString("en-US")} left`}
                  </span>
                </span>
              </div>
              <Slider.Root
                className="relative mt-2 flex h-5 w-full touch-none select-none items-center"
                min={500}
                max={5000}
                step={100}
                value={[draft]}
                onValueChange={([v]) => setDraft(v)}
                onValueCommit={([v]) => onBudgetCommit(v)}
                aria-label="Budget"
              >
                <Slider.Track className="relative h-1 w-full grow rounded-full bg-surface-3">
                  <Slider.Range className="absolute h-full rounded-full bg-accent" />
                </Slider.Track>
                <Slider.Thumb className="block h-4 w-4 rounded-full border-2 border-accent bg-canvas shadow transition-transform hover:scale-110 focus:outline-none focus-visible:ring-4 focus-visible:ring-accent-dim" />
              </Slider.Root>
            </div>
          </div>
        )}
        <button
          type="button"
          onClick={share}
          className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-md border border-border-strong bg-surface px-3.5 py-2 text-[13px] font-medium text-text transition-colors hover:border-accent-border"
        >
          {copied ? <Check className="h-3.5 w-3.5 text-success" /> : <Link2 className="h-3.5 w-3.5" />}
          {copied ? "Link copied" : "Share build"}
        </button>
      </div>
    </div>
  );
}
