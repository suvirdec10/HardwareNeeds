"use client";

import * as React from "react";
import { Sparkles, ArrowRight, X, Wallet, Target, ListChecks } from "lucide-react";
import { getAiProvider, type WorkloadProfile } from "@/lib/ai";
import { getGoal } from "@/lib/data/goals";
import type { PlanAnswers } from "@/lib/data/types";
import { cn } from "@/lib/utils";

const EXAMPLES = [
  "$1,500 for programming, local AI and some gaming",
  "Valorant and Fortnite at 240Hz, around $1,200",
  "Edit 4K YouTube videos in DaVinci Resolve, 2k budget",
  "Quiet Plex server for the living room under $800",
  "Run 70B LLMs locally with Ollama",
];

/** Human label for a pre-filled answer, using the goal's own option labels. */
function describeAnswers(goalId: string, answers: PlanAnswers): string[] {
  const goal = getGoal(goalId);
  if (!goal) return [];
  const out: string[] = [];
  for (const q of goal.questions) {
    if (q.id === "budget") continue;
    const v = answers[q.id];
    if (v === undefined) continue;
    const values = Array.isArray(v) ? v : [String(v)];
    for (const value of values) {
      const label = q.options?.find((o) => o.value === value)?.label;
      if (label) out.push(label);
    }
  }
  return out;
}

export function DescribeYourBuild({
  onMatched,
  initialText = "",
}: {
  onMatched: (goalId: string, initialAnswers: PlanAnswers) => void;
  /** Pre-filled from the homepage hero (/plan?q=…). */
  initialText?: string;
}) {
  const [text, setText] = React.useState(initialText.slice(0, 400));
  const [debounced, setDebounced] = React.useState(text.trim());
  const [overrideGoalId, setOverrideGoalId] = React.useState<string | null>(null);
  const inputRef = React.useRef<HTMLTextAreaElement>(null);

  // Interpret as the user types — it's local and instant, so there's no reason to make them press a button first.
  React.useEffect(() => {
    const id = window.setTimeout(() => setDebounced(text.trim()), 180);
    return () => window.clearTimeout(id);
  }, [text]);

  const profile = React.useMemo<WorkloadProfile | null>(
    () => (debounced.length >= 4 ? getAiProvider().interpretRequest(debounced) : null),
    [debounced],
  );
  // A new description resets any "Not quite? Plan for X" choice.
  const [lastDebounced, setLastDebounced] = React.useState(debounced);
  if (debounced !== lastDebounced) {
    setLastDebounced(debounced);
    setOverrideGoalId(null);
  }

  const activeGoalId = overrideGoalId ?? profile?.goalId;
  const activeGoal = activeGoalId ? getGoal(activeGoalId) : undefined;
  // Re-interpret answers against the chosen goal if the user switched to an alternative.
  const activeAnswers = React.useMemo<PlanAnswers>(() => {
    if (!profile || !activeGoalId) return {};
    if (activeGoalId === profile.goalId) return profile.answers;
    const reinterpreted = getAiProvider().interpretRequest(`${getGoal(activeGoalId)?.label ?? ""} ${profile.raw}`);
    return reinterpreted.goalId === activeGoalId ? reinterpreted.answers : profile.budget ? { budget: profile.budget } : {};
  }, [profile, activeGoalId]);

  const answerLabels = activeGoalId ? describeAnswers(activeGoalId, activeAnswers) : [];
  const otherGoals = profile
    ? [profile.goalId, ...profile.alternativeGoalIds].filter((id): id is string => !!id && id !== activeGoalId)
    : [];

  function go() {
    if (activeGoal) onMatched(activeGoal.id, activeAnswers);
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = text.trim();
    if (!trimmed) return;
    const p = profile?.raw === trimmed ? profile : getAiProvider().interpretRequest(trimmed);
    const goalId = overrideGoalId ?? p.goalId;
    if (goalId) onMatched(goalId, goalId === p.goalId ? p.answers : activeAnswers);
  }

  return (
    <div className="mx-auto max-w-2xl">
      <form onSubmit={handleSubmit}>
        <div className="group relative rounded-2xl border border-border-strong bg-surface transition-colors focus-within:border-accent-border focus-within:shadow-[0_0_0_4px_var(--color-accent-dim)]">
          <Sparkles className="pointer-events-none absolute left-4 top-[1.15rem] h-4 w-4 text-accent" aria-hidden />
          <textarea
            ref={inputRef}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
            rows={2}
            aria-label="Describe what you're trying to accomplish"
            placeholder="Describe what you'll use it for, and roughly what you want to spend…"
            className="block min-h-[5.5rem] w-full resize-none rounded-2xl bg-transparent py-4 pl-11 pr-4 text-[15px] leading-relaxed text-text placeholder:text-text-faint focus:outline-none"
          />
          <div className="flex items-center justify-between gap-3 border-t border-border-faint px-3 py-2.5">
            <span className="pl-1 text-[11.5px] text-text-faint">
              {profile ? "Understood as you type" : "Press Enter to continue"}
            </span>
            <div className="flex items-center gap-2">
              {text && (
                <button
                  type="button"
                  onClick={() => {
                    setText("");
                    setDebounced("");
                    inputRef.current?.focus();
                  }}
                  className="flex h-8 w-8 items-center justify-center rounded-md text-text-faint transition-colors hover:bg-surface-2 hover:text-text"
                  aria-label="Clear"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
              <button
                type="submit"
                disabled={!text.trim() || (!!profile && !activeGoal)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-[13px] font-medium text-on-accent transition-colors hover:bg-accent-strong disabled:cursor-not-allowed disabled:opacity-40"
              >
                Build my plan <ArrowRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </div>
      </form>

      {!profile && (
        <div className="mt-4 flex flex-wrap justify-center gap-2">
          {EXAMPLES.map((ex) => (
            <button
              key={ex}
              type="button"
              onClick={() => {
                setText(ex);
                inputRef.current?.focus();
              }}
              className="rounded-full border border-border bg-surface px-3 py-1.5 text-[12px] text-text-muted transition-colors hover:border-accent-border hover:text-text"
            >
              {ex}
            </button>
          ))}
        </div>
      )}

      {profile && (
        <div className="mt-4 animate-fade-up rounded-xl border border-border bg-canvas-raised p-5" aria-live="polite">
          <div className="flex flex-wrap gap-2">
            <Chip icon={Target} tone={activeGoal ? "accent" : "muted"}>
              {activeGoal ? activeGoal.label : "Goal not detected"}
            </Chip>
            {profile.budget ? (
              <Chip icon={Wallet}>${profile.budget.toLocaleString("en-US")}</Chip>
            ) : (
              <Chip icon={Wallet} tone="muted">No budget yet (we&apos;ll ask)</Chip>
            )}
            {answerLabels.slice(0, 4).map((l) => (
              <Chip key={l} icon={ListChecks}>{l}</Chip>
            ))}
          </div>

          <p className="mt-3 text-[13.5px] leading-relaxed text-text-muted">{profile.summary}</p>

          {otherGoals.length > 0 && (
            <div className="mt-3 flex flex-wrap items-center gap-2 text-[12px] text-text-faint">
              <span>Not quite?</span>
              {otherGoals.map((id) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setOverrideGoalId(id)}
                  className="rounded-full border border-border px-2.5 py-1 text-text-muted transition-colors hover:border-accent-border hover:text-text"
                >
                  Plan for {getGoal(id)?.label}
                </button>
              ))}
            </div>
          )}

          {activeGoal ? (
            <button
              type="button"
              onClick={go}
              className="mt-4 inline-flex items-center gap-1.5 rounded-md bg-accent px-4 py-2.5 text-[13px] font-medium text-on-accent transition-all hover:-translate-y-px hover:bg-accent-strong active:translate-y-0"
            >
              Start {activeGoal.label} plan
              {answerLabels.length + (activeAnswers.budget ? 1 : 0) > 0 && (
                <span className="text-on-accent/70">
                  · {answerLabels.length + (activeAnswers.budget ? 1 : 0)} answered
                </span>
              )}
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          ) : (
            <p className="mt-3 text-[12.5px] text-text-faint">Or pick the closest match below.</p>
          )}
        </div>
      )}
    </div>
  );
}

function Chip({
  icon: Icon,
  children,
  tone = "default",
}: {
  icon: React.ComponentType<{ className?: string }>;
  children: React.ReactNode;
  tone?: "default" | "accent" | "muted";
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px]",
        tone === "accent" && "border-accent-border bg-accent-dim text-accent-strong",
        tone === "default" && "border-border-strong bg-surface text-text",
        tone === "muted" && "border-border bg-surface text-text-faint",
      )}
    >
      <Icon className="h-3 w-3" />
      {children}
    </span>
  );
}
