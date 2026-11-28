import { goals, getGoal } from "@/lib/data/goals";
import type { PlanAnswers } from "@/lib/data/types";
import type { WorkloadProfile } from "./types";

/**
 * Local, instant interpretation of a free-text request — no network call,
 * no model. Used by the Plan quick-start box (it runs as you type) and by
 * the deterministic assistant to ground "what should I build for $X" style
 * questions in a real generated recommendation instead of general chat.
 *
 * It does three things:
 *  1. Scores every goal against weighted keyword signals (including game
 *     titles, software names and hardware jargon), so "Valorant at 240Hz"
 *     lands on Gaming even though the word "gaming" never appears.
 *  2. Pulls a budget out of almost any way people write one: "$1,500",
 *     "1500 dollars", "$1.5k", "2k budget", "under 1200", "around 900".
 *  3. Pre-fills planner answers it's confident about (resolution, refresh
 *     rate, model size, software…) so the questions that follow are already
 *     answered where possible.
 */

type Signal = [keyword: string | RegExp, weight: number];

const goalSignals: Record<string, Signal[]> = {
  gaming: [
    ["gaming", 10], ["gamer", 9], ["video games", 10], ["play games", 10], ["games", 6], ["esports", 9],
    [/\bfps\b/, 5], [/\b(valorant|cs2|csgo|counter.?strike|overwatch|fortnite|apex|league of legends|rocket league|warzone|call of duty|cod)\b/, 9],
    [/\b(cyberpunk|elden ring|starfield|baldur'?s gate|god of war|hogwarts|alan wake|red dead|gta|minecraft|roblox|flight sim|msfs|steam)\b/, 8],
    [/\b\d{3}\s?hz\b/, 4], ["high refresh", 4], ["ray tracing", 5],
  ],
  "ai-ml": [
    ["machine learning", 12], ["deep learning", 12], ["local llm", 12], ["llm", 10], ["local ai", 11], ["local model", 10],
    ["ai model", 10], ["fine-tun", 10], ["fine tun", 10], ["training models", 10], ["data science", 7], ["artificial intelligence", 10],
    ["inference", 8], ["cuda", 6], ["stable diffusion", 11], ["comfyui", 10], ["ollama", 11], ["llama", 9], ["pytorch", 9],
    ["tensorflow", 9], ["chatbot", 7], ["neural network", 10], [/\b\d{1,3}b (model|param)/, 8], [/\b(ai|ml)\b/, 7],
  ],
  "video-editing": [
    ["video editing", 12], ["edit video", 12], ["editing video", 12], ["video editor", 11], ["premiere", 10],
    ["davinci", 10], ["resolve", 6], ["final cut", 10], ["after effects", 9], ["footage", 7], ["color grading", 8], ["youtube editing", 10],
  ],
  "3d-rendering": [
    ["3d rendering", 12], ["3d render", 12], ["rendering", 6], ["blender", 11], ["cinema 4d", 11], ["c4d", 9], [/\bmaya\b/, 8],
    ["archviz", 10], ["3d model", 10], ["unreal engine", 7], ["v-ray", 9], ["octane", 8], ["redshift", 8],
  ],
  programming: [
    ["programming", 11], ["software development", 11], ["coding", 10], [/\bcode\b/, 5], ["developer", 9], ["dev work", 9],
    ["compiling", 8], ["compile", 6], ["docker", 6], ["web dev", 10], ["app development", 9], ["vscode", 8], ["computer science", 8],
  ],
  "home-server": [
    ["home server", 12], ["self-host", 11], ["self host", 11], ["homelab", 11], ["home lab", 11], ["plex", 10], ["jellyfin", 10],
    [/\bnas\b/, 9], ["proxmox", 11], ["truenas", 11], ["unraid", 11], ["media server", 11], ["backup server", 10], ["file server", 10],
  ],
  streaming: [
    [/\bstreaming\b(?! (service|netflix|movies))/, 9], ["stream on", 9], ["live stream", 11], ["livestream", 11], ["twitch", 11], [/\bobs\b/, 8], ["streamer", 10],
    ["kick.com", 9], ["capture card", 9],
  ],
  school: [
    ["school", 9], ["student", 9], ["homework", 10], ["college", 8], ["university", 8], [/\bclass(es)?\b/, 4], ["essays", 7],
    ["assignments", 6], ["online classes", 10], ["zoom", 4], ["google docs", 6],
  ],
  networking: [
    ["home network", 12], ["wifi", 9], ["wi-fi", 9], [/\bmesh\b/, 9], ["router", 10], ["dead zone", 10], ["internet is slow", 9],
    ["access point", 9], ["ethernet", 6], ["network switch", 9], ["coverage", 6],
  ],
  workstation: [
    ["workstation", 11], ["engineering", 7], [/\bcad\b/, 7], ["solidworks", 10], ["autocad", 10], ["simulation", 8], ["ansys", 10],
    ["matlab", 8], ["professional work", 6], [/\becc\b/, 7],
  ],
  "content-creation": [
    ["content creation", 12], ["content creator", 12], ["youtube", 7], ["youtuber", 10], ["podcast", 10], ["photo editing", 11],
    ["photoshop", 10], ["lightroom", 10], ["illustrator", 8], ["graphic design", 10], ["tiktok", 7], ["instagram", 5],
  ],
};

/** Down-weight a match framed as secondary/occasional rather than the main goal. */
const CASUAL_QUALIFIER = /\b(occasional|occasionally|sometimes|some|a bit of|a little|light|casual|maybe|bit of)\s+(\w+\s+)?$/i;

function signalWeight(text: string, [keyword, weight]: Signal): { weight: number; matched?: string } {
  let idx = -1;
  let matched: string | undefined;
  if (typeof keyword === "string") {
    idx = text.indexOf(keyword);
    matched = keyword;
  } else {
    const m = keyword.exec(text);
    if (m) {
      idx = m.index;
      matched = m[0];
    }
  }
  if (idx === -1) return { weight: 0 };
  const before = text.slice(Math.max(0, idx - 24), idx);
  return { weight: CASUAL_QUALIFIER.test(before) ? weight * 0.4 : weight, matched: matched?.trim() };
}

// ---------------------------------------------------------------------------
// Budget
// ---------------------------------------------------------------------------

function parseAmount(num: string, k?: string): number | undefined {
  const value = Number(num.replace(/,/g, "")) * (k ? 1000 : 1);
  return Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
}

/**
 * Pulls a dollar budget out of free text. Deliberately avoids things that
 * look like numbers but aren't money: "4K" resolution, "240Hz", "32GB",
 * "70B models", "850W".
 */
export function extractBudget(text: string): number | undefined {
  const t = text.toLowerCase();

  // "$1,500", "$ 1500", "$1.5k", "$2k"
  const dollar = t.match(/\$\s?(\d[\d,]*(?:\.\d+)?)\s?(k)?\b/);
  if (dollar) return parseAmount(dollar[1], dollar[2]);

  // "1500$", "1500 dollars", "1.5k usd", "2k bucks"
  const suffixed = t.match(/(\d[\d,]*(?:\.\d+)?)\s?(k)?\s?(?:\$|dollars?\b|usd\b|bucks\b)/);
  if (suffixed) return parseAmount(suffixed[1], suffixed[2]);

  // "budget of 1500", "budget is around 2k", "budget: 1200"
  const labelled = t.match(/budget\s*(?:is|of|:|=|around|about|near|~)?\s*(?:is\s+)?(?:around|about|roughly|~)?\s*(\d[\d,]*(?:\.\d+)?)\s?(k)?\b/);
  if (labelled) return parseAmount(labelled[1], labelled[2]);

  // "2k budget", "1500 budget"
  const before = t.match(/(\d[\d,]*(?:\.\d+)?)\s?(k)?\s+budget/);
  if (before) return parseAmount(before[1], before[2]);

  // "under 1200", "around 900", "up to 2.5k", "spend 1000" — only plausible PC budgets,
  // and never followed by a unit that means something else.
  const loose = t.match(
    /\b(?:under|below|around|about|roughly|approx(?:imately)?|up to|max(?:imum)?|less than|no more than|spend(?:ing)?|for|~)\s*(\d[\d,]*(?:\.\d+)?)\s?(k)?(?!\s?(?:hz|gb|tb|mb|w\b|p\b|fps|mbps|gbps|b\b|devices|people|users|hours|cores|threads|monitors|inch|"|%))/,
  );
  // A bare "4k"/"8k" with no $ is a resolution ("4k footage", "for 4k gaming"), not money.
  if (loose && !(loose[2] && /^[2-8]$/.test(loose[1]))) {
    const value = parseAmount(loose[1], loose[2]);
    if (value && value >= 250 && value <= 20000) return value;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Answer pre-fill
// ---------------------------------------------------------------------------

function prefillAnswers(goalId: string, t: string): PlanAnswers {
  const goal = getGoal(goalId);
  if (!goal) return {};
  const ids = new Set(goal.questions.map((q) => q.id));
  const a: PlanAnswers = {};
  const set = (id: string, value: string | string[]) => {
    if (ids.has(id)) a[id] = value;
  };

  // Resolution — "4k" here means a display, never money (budget parsing handles $/k separately).
  if (/\b(8k|6k|raw footage)\b/.test(t)) set("resolution", "8k");
  else if (/\b(4k|2160p|uhd)\b/.test(t)) set("resolution", "4k");
  else if (/\b(1440p?|2k monitor|qhd)\b/.test(t)) set("resolution", "1440p");
  else if (/\b1080p?\b|full ?hd/.test(t)) set("resolution", "1080p");

  // Refresh rate
  const hz = Number(t.match(/\b(\d{2,3})\s?hz\b/)?.[1]);
  if (hz >= 240 || /as high as possible|max(imum)? (fps|frames)|competitive/.test(t)) set("refreshRate", "max");
  else if (hz >= 120 || /high refresh/.test(t)) set("refreshRate", "high");
  else if (hz && hz <= 75) set("refreshRate", "standard");

  // Gaming library
  const games: string[] = [];
  if (/valorant|cs2|csgo|counter.?strike|overwatch|fortnite|apex|league|rocket league|esports|competitive|warzone/.test(t)) games.push("competitive");
  if (/\baaa\b|cyberpunk|elden ring|starfield|baldur|god of war|hogwarts|alan wake|red dead|story/.test(t)) games.push("aaa");
  if (/open.?world|gta|flight sim|msfs|simulation|city builder/.test(t)) games.push("open-world");
  if (/indie|minecraft|roblox|stardew|terraria/.test(t)) games.push("indie");
  if (games.length) set("games", games);

  // Performance preference
  if (/\b(cheap|cheapest|budget build|affordable|best value|bang for (the|my) buck|value)\b/.test(t)) set("performancePreference", "value");
  else if (/\b(high.?end|top of the line|best possible|no compromise|max(imum)? performance|money is no object|beast|flagship)\b/.test(t)) set("performancePreference", "performance");
  else if (/\bbalanced\b/.test(t)) set("performancePreference", "balanced");

  // Starting point
  if (/from scratch|brand new build|new build|first (pc|build)/.test(t)) set("existingHardware", "scratch");
  else if (/\bupgrade\b|my current (pc|build)|existing (pc|parts)/.test(t)) set("existingHardware", "upgrade");
  else if (/already have|i have a (monitor|case|keyboard)|reuse/.test(t)) set("existingHardware", "some");

  // AI & ML
  const aiUse: string[] = [];
  if (/llm|chatbot|inference|ollama|llama|stable diffusion|comfyui|image generation|run.*models?/.test(t)) aiUse.push("inference");
  if (/fine.?tun|train(ing)?\b/.test(t)) aiUse.push("finetuning");
  if (/data science|kaggle|pandas|experiment/.test(t)) aiUse.push("datascience");
  if (/learn(ing)? (ai|ml|machine learning)|beginner|course/.test(t)) aiUse.push("learning");
  if (aiUse.length) set("aiUse", aiUse);
  const params = Number(t.match(/\b(\d{1,3})\s?b\b(?!yte)/)?.[1]);
  if (params >= 65) set("modelSize", "large");
  else if (params >= 13) set("modelSize", "medium");
  else if (params > 0) set("modelSize", "small");

  // Creative software
  if (ids.has("software")) {
    if (goalId === "video-editing") {
      if (/final cut/.test(t)) set("software", "final-cut");
      else if (/premiere|resolve|davinci/.test(t)) set("software", "premiere");
    } else if (goalId === "3d-rendering") {
      if (/blender|cinema 4d|c4d/.test(t)) set("software", "blender");
      else if (/solidworks|fusion|cad\b/.test(t)) set("software", "cad");
      else if (/twinmotion|enscape|v-ray|archviz/.test(t)) set("software", "arch");
    }
  }
  if (/multi.?cam|vfx|heavy color|color grad/.test(t)) set("complexity", "heavy");

  // Programming
  const domain: string[] = [];
  if (/web|react|javascript|frontend|backend|full.?stack/.test(t)) domain.push("web");
  if (/data science|\bml\b|machine learning/.test(t)) domain.push("data");
  if (/c\+\+|rust|systems|compil|kernel|embedded/.test(t)) domain.push("systems");
  if (/android|ios|mobile|flutter|swift/.test(t)) domain.push("mobile");
  if (domain.length) set("domain", domain);
  if (/\bvms?\b|virtual machines|kubernetes|k8s|many containers/.test(t)) set("environments", "heavy");
  else if (/docker|containers/.test(t)) set("environments", "moderate");
  if (/(three|3|triple) (monitors|displays|screens)/.test(t)) set("displays", "three");
  else if (/(two|2|dual) (monitors|displays|screens)/.test(t)) set("displays", "two");

  // Home server
  const purpose: string[] = [];
  if (/plex|jellyfin|media/.test(t)) purpose.push("media");
  if (/backup|nas|file storage|photos/.test(t)) purpose.push("backup");
  if (/docker|self.?host|containers|home assistant/.test(t)) purpose.push("self-hosted");
  if (/proxmox|\bvms?\b|virtuali/.test(t)) purpose.push("virtualization");
  if (purpose.length) set("purpose", purpose);
  if (/quiet|silent|living room|bedroom/.test(t)) {
    set("noise", "living-space");
  }

  // Streaming
  if (/console|ps5|xbox|switch|capture card/.test(t)) set("streamType", "console");
  else if (/just chatting|irl|talking|art stream/.test(t)) set("streamType", "irl");
  else if (goalId === "streaming" && /game|gaming/.test(t)) set("streamType", "gameplay");

  // Networking
  if (/multi.?floor|two.?stor(y|ey)|upstairs|basement/.test(t)) set("coverage", "house");
  else if (/apartment|condo|flat\b/.test(t)) set("coverage", "apartment");
  if (/(gig|gigabit|1000 ?mbps|fiber)/.test(t)) set("internetSpeed", "300-1000");

  return a;
}

// ---------------------------------------------------------------------------

export function interpretRequest(text: string): WorkloadProfile {
  // Padded so word-boundary signals match at sentence edges too.
  const lower = ` ${text.toLowerCase().replace(/\s+/g, " ")} `;
  const budget = extractBudget(text);

  const scores = new Map<string, number>();
  const matchedKeywords: string[] = [];
  for (const [goalId, signals] of Object.entries(goalSignals)) {
    let score = 0;
    for (const signal of signals) {
      const { weight, matched } = signalWeight(lower, signal);
      if (weight > 0) {
        score += weight;
        if (matched) matchedKeywords.push(matched);
      }
    }
    if (score > 0) scores.set(goalId, score);
  }

  const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1]);
  const goalId = ranked[0]?.[0];
  const alternativeGoalIds = ranked.slice(1, 3).filter(([, s]) => s >= 5).map(([id]) => id);

  const goal = goalId ? getGoal(goalId) : undefined;
  const answers: PlanAnswers = goalId ? prefillAnswers(goalId, lower) : {};
  if (budget && goal?.questions.some((q) => q.id === "budget")) {
    answers.budget = Math.min(5000, Math.max(500, Math.round(budget / 100) * 100));
  }

  const parts: string[] = [];
  if (goal) {
    parts.push(`Sounds like a ${goal.label.toLowerCase()} build.`);
    const extras = alternativeGoalIds.map((id) => getGoal(id)?.label.toLowerCase()).filter(Boolean);
    if (extras.length) parts.push(`I'll keep ${extras.join(" and ")} in mind too.`);
  } else {
    parts.push("I couldn't confidently match this to one goal yet — try naming what you'll use it for (games, editing, AI, school…).");
  }
  if (budget) parts.push(`Budget: about $${budget.toLocaleString("en-US")}.`);

  return {
    goalId,
    alternativeGoalIds,
    budget,
    answers,
    workloadKeywords: Array.from(new Set(matchedKeywords)),
    raw: text,
    summary: parts.join(" "),
  };
}

/** Exposed for the Plan quick-start UI, which needs the full goal list to fall back on. */
export const knownGoalIds = goals.map((g) => g.id);
