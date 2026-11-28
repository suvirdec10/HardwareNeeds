"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowRight, Sparkles, Gamepad2, Code2, Clapperboard, Server, GraduationCap, Cpu } from "lucide-react";

const QUICK_GOALS = [
  { id: "gaming", label: "Gaming", icon: Gamepad2 },
  { id: "ai-ml", label: "Local AI", icon: Cpu },
  { id: "video-editing", label: "Video editing", icon: Clapperboard },
  { id: "programming", label: "Coding", icon: Code2 },
  { id: "school", label: "School", icon: GraduationCap },
  { id: "home-server", label: "Home server", icon: Server },
];

const PLACEHOLDERS = [
  "1440p gaming for about $1,500…",
  "Edit 4K video in Resolve, $2k budget…",
  "Run local LLMs, around $2,500…",
  "Quiet Plex server under $800…",
];

/**
 * The hero's primary action: say what you're building in one line and jump
 * straight into the planner with it already interpreted — or tap a goal.
 */
export function HeroPrompt() {
  const router = useRouter();
  const [text, setText] = React.useState("");
  const [placeholder, setPlaceholder] = React.useState(0);

  React.useEffect(() => {
    if (text) return;
    const id = window.setInterval(() => setPlaceholder((p) => (p + 1) % PLACEHOLDERS.length), 3200);
    return () => window.clearInterval(id);
  }, [text]);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const q = text.trim();
    router.push(q ? `/plan?q=${encodeURIComponent(q)}` : "/plan");
  }

  return (
    <div className="mt-9 max-w-lg">
      <form onSubmit={submit} className="relative">
        <Sparkles className="pointer-events-none absolute left-4 top-1/2 z-10 h-4 w-4 -translate-y-1/2 text-accent" aria-hidden />
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          aria-label="What will you use it for?"
          placeholder={PLACEHOLDERS[placeholder]}
          className="h-14 w-full rounded-xl border border-border-strong bg-surface/90 pl-11 pr-[8.5rem] text-[15px] text-text shadow-[0_18px_40px_-24px_rgba(0,0,0,0.6)] backdrop-blur placeholder:text-text-faint focus:border-accent-border focus:shadow-[0_0_0_4px_var(--color-accent-dim)] focus:outline-none"
        />
        <button
          type="submit"
          className="absolute right-2 top-1/2 inline-flex -translate-y-1/2 items-center gap-1.5 rounded-lg bg-accent px-4 py-2.5 text-[13.5px] font-medium text-on-accent transition-colors hover:bg-accent-strong"
        >
          Plan it <ArrowRight className="h-3.5 w-3.5" />
        </button>
      </form>

      <div className="mt-4 flex flex-wrap gap-2">
        {QUICK_GOALS.map(({ id, label, icon: Icon }) => (
          <Link
            key={id}
            href={`/plan?goal=${id}`}
            className="inline-flex items-center gap-1.5 rounded-full border border-border bg-surface/70 px-3 py-1.5 text-[12.5px] text-text-muted backdrop-blur transition-colors hover:border-accent-border hover:text-text"
          >
            <Icon className="h-3.5 w-3.5" aria-hidden />
            {label}
          </Link>
        ))}
      </div>

      <p className="mt-6 text-[13px] text-text-faint">
        Just browsing?{" "}
        <Link href="/hardware" className="font-medium text-text-muted underline-offset-4 hover:text-text hover:underline">
          Explore the hardware catalog →
        </Link>
      </p>
    </div>
  );
}
