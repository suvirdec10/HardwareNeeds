import type { HardwareProduct, PlanAnswers, Recommendation } from "@/lib/data/types";
import { getGoal } from "@/lib/data/goals";
import { pickByTier, products, productsByCategory } from "@/lib/data/products";
import { categories, getCategory } from "@/lib/data/categories";
import { linksFor, linkBetween } from "@/lib/data/compatibility";
import { generateRecommendations, SWAP_PREFIX } from "@/lib/data/recommend";
import { compareCallouts } from "@/lib/data/compare-insights";
import { interpretRequest, extractBudget } from "./goal-match";
import type { AiMessage, AssistantContext } from "./types";

/**
 * The deterministic answer source — no model call, ever. Every response is
 * built by pattern-matching the question and then reading real data
 * (products, specs, prices, scores, compatibility rules) already produced
 * by the recommendation/compatibility engines. This is what runs when no
 * live provider is configured, and it's also what silently backstops a
 * failed live call — see src/app/api/ai/assistant/route.ts.
 */

export interface DeterministicResult {
  message: string;
  updatedRecommendations?: Recommendation[];
  updatedAnswers?: PlanAnswers;
}

function findSpec(product: HardwareProduct | undefined, labelPart: string) {
  return product?.specs.find((s) => s.label.toLowerCase().includes(labelPart.toLowerCase()))?.value;
}

function firstNumber(value: string | undefined): number | undefined {
  const match = value?.match(/(\d+(?:,\d{3})*)/);
  return match ? Number(match[1].replace(/,/g, "")) : undefined;
}

function pickCostliest<T extends { product: HardwareProduct }>(recs: T[]): T | undefined {
  return [...recs].sort((a, b) => b.product.priceUSD - a.product.priceUSD)[0];
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const money = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;
const totalOf = (recs: Recommendation[]) => recs.reduce((s, r) => s + r.product.priceUSD, 0);
const fullName = (p: HardwareProduct) => `${p.brand} ${p.name}`;

/** Ways people refer to a category in conversation, beyond its display name. */
const categoryAliases: Record<string, string[]> = {
  cpu: ["cpu", "processor", "chip", "ryzen", "intel core"],
  gpu: ["gpu", "graphics card", "graphics", "video card", "rtx", "radeon"],
  ram: ["ram", "memory", "ddr5", "ddr4"],
  storage: ["storage", "ssd", "drive", "nvme", "hard drive", "hdd"],
  motherboard: ["motherboard", "mobo", "board"],
  psu: ["psu", "power supply", "power"],
  cooler: ["cooler", "cooling", "aio", "fan"],
  case: ["case", "chassis", "tower"],
  monitor: ["monitor", "display", "screen"],
  router: ["router"],
  "access-point": ["access point"],
  "network-switch": ["switch"],
};

/** The category a question is about, checking longest aliases first so "power supply" beats "power". */
function categoryMentioned(q: string, allowed?: string[]): string | undefined {
  const entries = Object.entries(categoryAliases)
    .flatMap(([id, aliases]) => aliases.map((a) => [id, a] as const))
    .filter(([id]) => !allowed || allowed.includes(id))
    .sort((a, b) => b[1].length - a[1].length);
  for (const [id, alias] of entries) {
    if (new RegExp(`\\b${alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}s?\\b`, "i").test(q)) return id;
  }
  const byName = categories.find((c) => (!allowed || allowed.includes(c.id)) && q.includes(c.name.toLowerCase()));
  return byName?.id;
}

/** A catalog product named in the question ("rtx 4070", "7950x", "990 pro"). */
function productMentioned(q: string): HardwareProduct | undefined {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const nq = ` ${norm(q)} `;
  let best: { p: HardwareProduct; score: number } | undefined;
  for (const p of products) {
    const name = norm(p.name);
    // Match on the distinctive model tokens (anything with a digit, plus words like "super"/"pro").
    const tokens = name.split(" ").filter((t) => /\d/.test(t) || ["super", "pro", "ti", "xt", "max", "plus"].includes(t));
    if (tokens.length === 0) continue;
    // The model number ("7950x", "4070") is what people type; it must be present.
    const model = tokens.filter((t) => /\d/.test(t)).sort((a, b) => b.length - a.length)[0];
    if (!model || model.length < 3 || !nq.includes(` ${model} `)) continue;
    const score = tokens.filter((t) => nq.includes(` ${t} `)).length + (nq.includes(` ${norm(p.brand)} `) ? 0.5 : 0);
    if (!best || score > best.score) best = { p, score };
  }
  return best?.p;
}

/** Bulleted "what changed" list between two builds. */
function describeChanges(before: Recommendation[], after: Recommendation[]): string {
  const lines: string[] = [];
  for (const rec of after) {
    const prev = before.find((r) => r.categoryId === rec.categoryId);
    if (prev && prev.product.id !== rec.product.id) {
      const diff = rec.product.priceUSD - prev.product.priceUSD;
      lines.push(
        `• ${getCategory(rec.categoryId)?.name ?? rec.categoryId}: ${prev.product.name} → ${rec.product.name} (${diff >= 0 ? "+" : "−"}${money(Math.abs(diff))})`,
      );
    }
  }
  return lines.join("\n");
}

function buildBreakdown(recs: Recommendation[]): string {
  return recs.map((r) => `• ${getCategory(r.categoryId)?.name}: ${fullName(r.product)} — ${money(r.product.priceUSD)}`).join("\n");
}

const numberFromSpec = (p: HardwareProduct | undefined, label: string) => firstNumber(findSpec(p, label));

// ---------------------------------------------------------------------------
// Plan context
// ---------------------------------------------------------------------------

async function answerPlan(
  context: Extract<AssistantContext, { kind: "plan" }>,
  question: string,
): Promise<DeterministicResult> {
  const q = question.toLowerCase();
  const goal = getGoal(context.goalId);
  if (!goal) return { message: "I don't have an active build to work from — start a plan first." };
  const recs = context.recommendations;
  const currentTotal = totalOf(recs);
  const currentBudget = typeof context.answers.budget === "number" ? context.answers.budget : undefined;

  const withoutSwaps = (a: PlanAnswers): PlanAnswers =>
    Object.fromEntries(Object.entries(a).filter(([k]) => !k.startsWith(SWAP_PREFIX)));
  const rebuild = (updatedAnswers: PlanAnswers, lead: string): DeterministicResult => {
    const updated = generateRecommendations(context.goalId, updatedAnswers);
    const changes = describeChanges(recs, updated);
    const newTotal = totalOf(updated);
    const delta = newTotal - currentTotal;
    return {
      message: changes
        ? `${lead}\n\n${changes}\n\nNew estimated total: **${money(newTotal)}** (${delta >= 0 ? "+" : "−"}${money(Math.abs(delta))}).`
        : `${lead} The catalog's best fit didn't change, so your parts stay the same at **${money(newTotal)}**.`,
      updatedRecommendations: updated,
      updatedAnswers,
    };
  };

  const amount = extractBudget(question);

  // --- Saving money: "can I save $200", "cut 300", "make it cheaper" -------------------------
  const wantsSaving = /\b(save|saving|cheaper|less expensive|cut|trim|reduce (the )?(cost|price)|lower (the )?(price|cost)|too expensive|over budget)\b/.test(q);
  if (wantsSaving) {
    const cutBy = amount ?? firstNumber(q.match(/\b(save|cut|trim)\s+(\d[\d,]*)/)?.[2]);
    const target = cutBy ? currentTotal - cutBy : undefined;
    // First try re-running the engine at a lower budget / value preference.
    const attempt: PlanAnswers = {
      ...withoutSwaps(context.answers),
      budget: Math.max(500, target ?? Math.min(currentBudget ?? currentTotal, currentTotal) - 300),
    };
    const updated = generateRecommendations(context.goalId, attempt);
    const saved = currentTotal - totalOf(updated);
    if (saved > 0 && (!cutBy || saved >= cutBy * 0.5)) {
      const res = rebuild(attempt, cutBy ? `Here's a version that saves about ${money(saved)}${saved < cutBy ? ` (the closest the catalog gets to ${money(cutBy)})` : ""}:` : `Here's a leaner version that saves about ${money(saved)}:`);
      return res;
    }
    // Otherwise suggest the single biggest swap.
    const costliest = pickCostliest(recs);
    if (!costliest) return { message: "There's no build to trim yet — generate a recommendation first." };
    const category = getCategory(costliest.categoryId);
    const cheaper = productsByCategory(costliest.categoryId)
      .filter((p) => p.priceUSD < costliest.product.priceUSD)
      .sort((a, b) => b.priceUSD - a.priceUSD)[0];
    if (!cheaper) return { message: `This build is already at the most affordable options in the catalog for its biggest parts — the next step down would be dropping a component entirely.` };
    return {
      message: `The biggest lever is the ${category?.name ?? "most expensive part"}: swapping ${costliest.product.name} for ${fullName(cheaper)} saves about **${money(costliest.product.priceUSD - cheaper.priceUSD)}**. ${cheaper.summary}`,
    };
  }

  // --- Budget change: "what if my budget is 2k", "increase by $500", "I can spend 1800" -------
  const relativeUp = q.match(/\b(add|increase (it )?by|extra|another|more)\s*\$?\s?(\d[\d,]*)\s?(k)?/);
  if (relativeUp && /budget|spend|add|extra|increase/.test(q)) {
    const add = Number(relativeUp[3].replace(/,/g, "")) * (relativeUp[4] ? 1000 : 1);
    if (add > 0) {
      const base = currentBudget ?? currentTotal;
      return rebuild({ ...withoutSwaps(context.answers), budget: base + add }, `With ${money(add)} more (budget ${money(base + add)}), here's what changes:`);
    }
  }
  if (amount && /(budget|spend|afford|what if|how about|for \$|up to|max|increase|raise|bump|go up|have \$|got \$|can do)/.test(q)) {
    return rebuild({ ...withoutSwaps(context.answers), budget: amount }, `At a ${money(amount)} budget, here's the updated build:`);
  }

  // --- Why questions ----------------------------------------------------------------------
  if (/^(why|how come)\b/.test(q.trim()) || /why did you|why (this|that|the|is)|reason for/.test(q)) {
    const id = categoryMentioned(q, recs.map((r) => r.categoryId));
    const target = (id && recs.find((r) => r.categoryId === id)) || recs.find((r) => r.categoryId === "gpu") || recs[0];
    if (!target) return { message: "I don't have a recommendation to explain yet." };
    const category = getCategory(target.categoryId);
    const tradeoff = target.whyNotAlternative ? `\n\nWhy not ${target.alternative ? fullName(target.alternative) : "the alternative"}: ${target.whyNotAlternative}` : "";
    return { message: `**${category?.name ?? "This part"} — ${fullName(target.product)}**\n${target.reasoning.map((r) => `• ${r}`).join("\n")}${tradeoff}` };
  }

  // --- More VRAM / AI power -----------------------------------------------------------------
  if (/(more vram|more (video|graphics) memory|bigger models?|improve ai|more ai|ai performance|run larger)/.test(q)) {
    const gpuRec = recs.find((r) => r.categoryId === "gpu");
    if (!gpuRec) return { message: "This build doesn't include a GPU — that's the main lever for VRAM and AI performance." };
    const currentVram = numberFromSpec(gpuRec.product, "vram") ?? 0;
    const higher = productsByCategory("gpu")
      .filter((p) => (numberFromSpec(p, "vram") ?? 0) > currentVram)
      // Prefer cards tagged for this goal (no AMD card for a CUDA-based AI build), cheapest first.
      .sort((a, b) => Number(!!b.useCases?.includes(goal.id)) - Number(!!a.useCases?.includes(goal.id)) || a.priceUSD - b.priceUSD)[0];
    if (!higher) return { message: `${gpuRec.product.name} already has the most VRAM (${findSpec(gpuRec.product, "vram")}) of any desktop GPU in the catalog.` };
    const swaps: PlanAnswers = { [`${SWAP_PREFIX}gpu`]: higher.slug };
    const need = numberFromSpec(higher, "recommended psu");
    const psuRec = recs.find((r) => r.categoryId === "psu");
    if (need && psuRec && (numberFromSpec(psuRec.product, "wattage") ?? 0) < need) {
      const psu = productsByCategory("psu").sort((a, b) => a.priceUSD - b.priceUSD).find((p) => (numberFromSpec(p, "wattage") ?? 0) >= need);
      if (psu) swaps[`${SWAP_PREFIX}psu`] = psu.slug;
    }
    return rebuild({ ...context.answers, ...swaps }, `Swapped in ${fullName(higher)} — ${findSpec(gpuRec.product, "vram")} → **${findSpec(higher, "vram")}** of VRAM, the main ceiling for local model size and texture-heavy games:`);
  }

  // --- Brand swap -----------------------------------------------------------------------
  const brandMatch = q.match(/\b(amd|intel|nvidia|radeon|geforce|ryzen)\b/);
  if (brandMatch && /(instead|switch|change|swap|use|prefer|rather|go with|team)/.test(q)) {
    const raw = brandMatch[1];
    const brand = raw === "nvidia" || raw === "geforce" ? "NVIDIA" : raw === "intel" ? "Intel" : "AMD";
    const scope = categoryMentioned(q, ["cpu", "gpu"]) ?? (raw === "radeon" || raw === "geforce" ? "gpu" : raw === "ryzen" ? "cpu" : undefined);
    const candidates = recs.filter((r) => (scope ? r.categoryId === scope : ["cpu", "gpu"].includes(r.categoryId)) && r.product.brand !== brand);
    if (candidates.length === 0) {
      return { message: `Your ${scope ? getCategory(scope)?.name : "CPU and GPU"} ${scope ? "is" : "are"} already ${brand}.` };
    }
    const lines: string[] = [];
    const swaps: PlanAnswers = {};
    for (const target of candidates) {
      const options = productsByCategory(target.categoryId).filter((p) => p.brand === brand);
      const swap = options.sort((a, b) => Math.abs(a.priceUSD - target.product.priceUSD) - Math.abs(b.priceUSD - target.product.priceUSD))[0];
      const name = getCategory(target.categoryId)?.name;
      if (!swap) {
        lines.push(`• ${name}: there's no ${brand} option in the catalog yet.`);
        continue;
      }
      const diff = swap.priceUSD - target.product.priceUSD;
      swaps[`${SWAP_PREFIX}${target.categoryId}`] = swap.slug;
      let note = `• ${name}: **${fullName(swap)}** instead of ${target.product.name} (${diff >= 0 ? "+" : "−"}${money(Math.abs(diff))}). ${swap.summary}`;
      if (target.categoryId === "cpu") {
        const socket = findSpec(swap, "socket");
        const board = recs.find((r) => r.categoryId === "motherboard");
        if (socket && board && findSpec(board.product, "socket") !== socket) {
          const newBoard = productsByCategory("motherboard").find((m) => findSpec(m, "socket") === socket);
          if (newBoard) swaps[`${SWAP_PREFIX}motherboard`] = newBoard.slug;
          note += ` It uses ${socket}, so the motherboard changes too${newBoard ? ` — to ${fullName(newBoard)}` : ""}.`;
        }
      }
      if (target.categoryId === "gpu" && brand === "AMD") note += " AMD cards are great value for gaming; for CUDA-based AI tools, NVIDIA is still the safer pick.";
      lines.push(note);
    }
    if (Object.keys(swaps).length === 0) return { message: lines.join("\n") };
    const applied = rebuild({ ...context.answers, ...swaps }, `Switched to ${brand}:`);
    return { ...applied, message: `Switched to ${brand} — your build below is updated:\n\n${lines.join("\n")}\n\nNew estimated total: **${money(totalOf(applied.updatedRecommendations ?? recs))}**.` };
  }

  // --- Quieter ----------------------------------------------------------------------------
  if (/(quiet|silent|less noise|noise|loud)/.test(q)) {
    const cooler = recs.find((r) => r.categoryId === "cooler");
    const fans = productsByCategory("case-fans")[0];
    const bigger = cooler
      ? productsByCategory("cooler").filter((p) => p.priceUSD > cooler.product.priceUSD).sort((a, b) => a.priceUSD - b.priceUSD)[0]
      : undefined;
    const tips = [
      cooler ? `Your cooler (${cooler.product.name}) is rated at ${findSpec(cooler.product, "noise") ?? "an unlisted noise level"}.` : undefined,
      bigger ? `Stepping up to ${fullName(bigger)} (+${money(bigger.priceUSD - (cooler?.product.priceUSD ?? 0))}) lets the fans spin slower under the same load.` : undefined,
      fans ? `Swapping stock case fans for ${fullName(fans)} is one of the cheapest noise upgrades.` : undefined,
      "Set a gentler fan curve in the BIOS — most noise comes from fans ramping up on short spikes.",
    ].filter(Boolean);
    return { message: `For a quieter build:\n\n${tips.map((t) => `• ${t}`).join("\n")}` };
  }

  // --- More storage -------------------------------------------------------------------------
  if (/(more storage|bigger (ssd|drive)|more (space|capacity)|bigger storage|\d+\s?tb)/.test(q)) {
    const storageRec = recs.find((r) => r.categoryId === "storage");
    if (!storageRec) return { message: "This build doesn't include storage yet." };
    const cap = (p: HardwareProduct) => firstNumber(findSpec(p, "capacity")) ?? 0;
    const capTB = (p: HardwareProduct) => (/tb/i.test(findSpec(p, "capacity") ?? "") ? cap(p) * 1000 : cap(p));
    const bigger = productsByCategory("storage")
      .filter((p) => capTB(p) > capTB(storageRec.product))
      .sort((a, b) => a.priceUSD - b.priceUSD);
    if (bigger.length === 0) return { message: `${storageRec.product.name} (${findSpec(storageRec.product, "capacity")}) is already the largest drive in the catalog — add a second drive if you need more.` };
    return {
      message: `Options with more space than your ${findSpec(storageRec.product, "capacity")} ${storageRec.product.name}:\n\n${bigger
        .slice(0, 3)
        .map((p) => `• ${fullName(p)} — ${findSpec(p, "capacity")}, ${findSpec(p, "interface") ?? findSpec(p, "type") ?? ""} (${money(p.priceUSD)})`)
        .join("\n")}\n\nA fast NVMe for the OS plus a large hard drive for media is the most cost-effective combo.`,
    };
  }

  // --- Performance / value re-weighting -----------------------------------------------------
  if (/(more performance|faster|max(imum)? performance|best performance|more fps|higher fps|prioriti[sz]e (gaming|performance)|care more about (gaming|performance)|go all out|high.?end)/.test(q)) {
    return rebuild({ ...withoutSwaps(context.answers), performancePreference: "performance" }, "Shifted toward maximum performance:");
  }
  if (/(best value|value build|bang for|use less power|lower power|more efficient|efficien)/.test(q)) {
    return rebuild({ ...withoutSwaps(context.answers), performancePreference: "value" }, "Re-weighted toward value and efficiency:");
  }

  // --- Upgrade path / future proofing ---------------------------------------------------------
  if (/(upgrade path|future.?proof|last (me )?(long|years)|later on|upgrade (this|it) later|upgradeab|how long)/.test(q)) {
    const withNotes = recs.filter((r) => r.product.upgradeNote);
    if (withNotes.length === 0) return { message: "No specific upgrade notes are available for this build's parts yet." };
    return { message: `How this build can grow:\n\n${withNotes.map((r) => `• **${getCategory(r.categoryId)?.name}:** ${r.product.upgradeNote}`).join("\n")}` };
  }

  // --- Smaller case -----------------------------------------------------------------------
  if (/(smaller|compact|small form factor|\bsff\b|mini.?itx|tiny)/.test(q)) {
    const caseRec = recs.find((r) => r.categoryId === "case");
    const smallerCase = productsByCategory("case").find(
      (p) => p.id !== caseRec?.product.id && /mini-itx|micro-atx|compact/i.test(p.specs.map((s) => s.value).join(" ") + p.name),
    );
    if (smallerCase) return { message: `${fullName(smallerCase)} is a more compact option in the catalog — check its max GPU length (${findSpec(smallerCase, "gpu") ?? "see specs"}) and cooler height against this build before switching.` };
    return { message: "A smaller case is possible, but double-check GPU length and cooler height clearance before switching — the catalog doesn't have a confirmed smaller fit for this exact build yet." };
  }

  // --- Totals, breakdown, summary ------------------------------------------------------------
  if (/(how much|total|cost|price|breakdown|what('s| is) in|list (the )?parts|summari[sz]e|explain (this|the) build|walk me through|overview)/.test(q)) {
    const budgetNote = currentBudget
      ? currentTotal <= currentBudget
        ? ` That's ${money(currentBudget - currentTotal)} under your ${money(currentBudget)} budget.`
        : ` That's ${money(currentTotal - currentBudget)} over your ${money(currentBudget)} budget — ask me to "save ${money(currentTotal - currentBudget)}" to bring it in.`
      : "";
    return { message: `Your ${goal.label.toLowerCase()} build:\n\n${buildBreakdown(recs)}\n\nEstimated total: **${money(currentTotal)}**.${budgetNote}` };
  }

  // --- Alternatives for a specific part -------------------------------------------------------
  if (/(alternative|other option|something else|different|instead|swap|replace)/.test(q)) {
    const id = categoryMentioned(q, recs.map((r) => r.categoryId));
    const target = (id && recs.find((r) => r.categoryId === id)) || pickCostliest(recs);
    if (!target) return { message: "There's no build to find alternatives for yet." };
    const category = getCategory(target.categoryId);
    const alts = productsByCategory(target.categoryId).filter((p) => p.id !== target.product.id).slice(0, 3);
    if (alts.length === 0) return { message: `${category?.name ?? "That category"} only has one option in the catalog right now.` };
    return {
      message: `Alternatives to ${fullName(target.product)} (${money(target.product.priceUSD)}):\n\n${alts
        .map((p) => `• **${fullName(p)}** — ${money(p.priceUSD)}. ${p.summary}`)
        .join("\n")}`,
    };
  }

  // --- Is it compatible? ---------------------------------------------------------------------
  if (/(compatible|work together|fit together|bottleneck)/.test(q)) {
    const cpu = recs.find((r) => r.categoryId === "cpu")?.product;
    const board = recs.find((r) => r.categoryId === "motherboard")?.product;
    const gpu = recs.find((r) => r.categoryId === "gpu")?.product;
    const psu = recs.find((r) => r.categoryId === "psu")?.product;
    const checks: string[] = [];
    if (cpu && board) {
      const a = findSpec(cpu, "socket");
      const b = findSpec(board, "socket");
      if (a && b) checks.push(a === b ? `✓ CPU and motherboard both use ${a}.` : `✗ CPU socket (${a}) doesn't match the motherboard (${b}).`);
    }
    if (gpu && psu) {
      const need = numberFromSpec(gpu, "recommended psu");
      const have = numberFromSpec(psu, "wattage");
      if (need && have) checks.push(have >= need ? `✓ ${have} W PSU covers the GPU's ${need} W recommendation.` : `✗ ${have} W PSU is below the GPU's ${need} W recommendation.`);
    }
    if (/bottleneck/.test(q) && cpu && gpu) {
      checks.push(cpu.tier === gpu.tier ? `✓ CPU and GPU are in the same tier, so neither should hold the other back much.` : `• The ${tierOrderLabel(cpu.tier)} CPU with a ${tierOrderLabel(gpu.tier)} GPU is a deliberate trade-off for this workload — the reasoning under each card explains why.`);
    }
    return { message: checks.length ? `Compatibility check:\n\n${checks.join("\n")}` : "Every part in this build was checked against the others — open each card's reasoning, or the Compatibility page, for the specifics." };
  }

  // --- Concept questions still work inside a plan ------------------------------------------
  const concept = conceptGlossary.find((c) => c.pattern.test(q));
  if (concept) return { message: concept.answer };

  // --- A question naming one of the parts -------------------------------------------------
  const id = categoryMentioned(q, recs.map((r) => r.categoryId));
  if (id) {
    const rec = recs.find((r) => r.categoryId === id)!;
    return { message: `**${fullName(rec.product)}** (${money(rec.product.priceUSD)}) — ${rec.product.summary}\n\n${rec.reasoning.map((r) => `• ${r}`).join("\n")}` };
  }

  return {
    message: `I can change this build or explain it. Try:\n\n• "Can I save $200?"\n• "What if my budget is $2,000?"\n• "Why this GPU?"\n• "Can I use AMD instead?"\n• "Make it quieter"\n• "What's the total?"`,
  };
}

function tierOrderLabel(t: HardwareProduct["tier"]) {
  return t === "essential" ? "entry-level" : t === "balanced" ? "mid-range" : "high-end";
}

// ---------------------------------------------------------------------------
// Product context
// ---------------------------------------------------------------------------

const productExamplePrompts = ["Is this enough for gaming?", "Can this run a local LLM?", "What should I pair with this?", "Is there a cheaper alternative?"];

async function answerProduct(context: Extract<AssistantContext, { kind: "product" }>, question: string): Promise<DeterministicResult> {
  const q = question.toLowerCase();
  const product = context.product;
  const category = getCategory(product.categoryId);
  const categoryName = category?.name ?? "this category";

  if (/gaming/.test(q) && /(enough|good|ready|is this|can (it|this))/.test(q)) {
    const gamingReady = (product.useCases ?? []).includes("gaming");
    return { message: gamingReady ? `Yes — ${product.name} is catalogued as gaming-ready. ${product.summary}` : `${product.name} isn't tagged for gaming in the catalog. Check the ${categoryName} directory and filter by "Gaming" to see options that are.` };
  }

  if (/(local llm|run.*model|local ai|inference|large language model)/.test(q)) {
    const vram = findSpec(product, "vram");
    if (vram) {
      const num = Number(vram.match(/\d+/)?.[0]);
      const sizeGuess = num >= 20 ? "larger (30B+) models with quantization" : num >= 12 ? "mid-sized (7B-13B) models comfortably" : "smaller (7B and under) models, usually quantized";
      return { message: `${product.name} has ${vram} of VRAM, which generally supports ${sizeGuess}. VRAM is the main ceiling for local model size, more than any other spec.` };
    }
    return { message: `${product.name} doesn't have a VRAM spec on file, so it isn't the right part to judge local-AI capability by — that's mainly a GPU question.` };
  }

  if (/cheaper|less expensive|lower price|budget option|cheaper alternative/.test(q)) {
    const cheaper = productsByCategory(product.categoryId)
      .filter((p) => p.id !== product.id && p.priceUSD < product.priceUSD)
      .sort((a, b) => b.priceUSD - a.priceUSD)[0];
    if (!cheaper) return { message: `${product.name} is already the most affordable ${categoryName} option in the catalog.` };
    const savings = product.priceUSD - cheaper.priceUSD;
    return { message: `${cheaper.brand} ${cheaper.name} is about $${savings.toLocaleString("en-US")} cheaper — ${cheaper.summary}` };
  }

  if (/(will this work|current build|my (pc|computer|build|system))/.test(q)) {
    return { message: `I can't check that without knowing what else is in your build — open Plan or Compatibility and select the other part(s) so I can check real specs against ${product.name}.` };
  }

  if (/(how long|useful|last|future.?proof)/.test(q)) {
    return { message: product.upgradeNote ? `On longevity: ${product.upgradeNote}` : `HardwareNeeds doesn't have a verified longevity note for ${product.name} yet.` };
  }

  if (/pair|goes (well )?with|match(es)? with|what (should i|.* should i)/.test(q)) {
    const mentioned = categories.find((c) => c.id !== product.categoryId && q.includes(c.name.toLowerCase()));
    const links = linksFor(product.categoryId);
    const linkedId = links[0] ? (links[0].from === product.categoryId ? links[0].to : links[0].from) : undefined;
    const targetId = mentioned?.id ?? linkedId;
    const targetCategory = targetId ? getCategory(targetId) : undefined;
    const pick = targetId ? (pickByTier(targetId, product.tier) ?? productsByCategory(targetId)[0]) : undefined;
    if (pick && targetCategory) return { message: `${pick.brand} ${pick.name} is a solid ${targetCategory.name} match at a similar tier to ${product.name}. Check the Compatibility page for the specific requirement this pairing needs to satisfy.` };
    return { message: `There's no specific compatible pairing on file for ${categoryName} yet — the Compatibility page lists what it needs to work with.` };
  }

  if (/strength|good at|best (for|at)/.test(q)) {
    return { message: product.strengths.length > 0 ? `${product.name}'s real strengths: ${product.strengths.join("; ")}.` : `No specific strengths are noted for ${product.name} yet.` };
  }

  if (/limitation|weakness|downside|con(s)?\b|worse at/.test(q)) {
    return { message: product.considerations.length > 0 ? `Worth knowing: ${product.considerations.join("; ")}.` : `No specific limitations are noted for ${product.name} yet.` };
  }

  const spec = product.specs.find((s) => q.includes(s.label.toLowerCase()) || s.label.toLowerCase().split(/[\s/]+/).some((w) => w.length > 3 && q.includes(w)));
  if (spec) return { message: `${spec.label} on ${product.name}: ${spec.value}.` };

  if (/(price|cost|how much|worth)/.test(q)) {
    return { message: `${product.name} is estimated at about $${product.priceUSD.toLocaleString("en-US")} (street price, not live — check the retailer links for today's price). ${product.summary}` };
  }

  const concept = conceptGlossary.find((c) => c.pattern.test(q));
  if (concept) return { message: concept.answer };

  return { message: `I didn't catch a specific question there — try something like: "${productExamplePrompts[Math.floor(Math.random() * productExamplePrompts.length)]}"` };
}

// ---------------------------------------------------------------------------
// Compare context
// ---------------------------------------------------------------------------

async function answerCompare(context: Extract<AssistantContext, { kind: "compare" }>, question: string): Promise<DeterministicResult> {
  const q = question.toLowerCase();
  const { productA, productB, categoryId } = context;
  const callouts = compareCallouts(productA, productB, categoryId);
  const winnerName = (winner: "a" | "b") => (winner === "a" ? productA.name : productB.name);
  const find = (label: string) => callouts.find((c) => c.label.toLowerCase().includes(label));

  if (/power|watt|efficien/.test(q)) {
    const c = find("power draw");
    return { message: c ? `${winnerName(c.winner)} uses less power.` : `HardwareNeeds doesn't have a verified power-draw comparison for these two.` };
  }
  if (/upgrade/.test(q)) {
    const c = find("upgradeable");
    return { message: c ? `${winnerName(c.winner)} has the better upgrade path.` : `Neither has a clearly better upgrade path on file — check each product's Upgradeability note.` };
  }
  if (/gaming/.test(q)) {
    const c = find("gaming");
    return { message: c ? `${winnerName(c.winner)} is the one tagged for gaming.` : `Neither is specifically tagged for gaming over the other — compare the raw specs below.` };
  }
  if (/(ai|llm|local model)/.test(q)) {
    const c = find("ai") ?? find("vram");
    return { message: c ? `${winnerName(c.winner)} is the stronger pick for local AI work.` : `HardwareNeeds doesn't have enough on file to call this one for AI workloads — compare VRAM directly below.` };
  }
  if (/worth it|extra (cost|money)|more expensive/.test(q)) {
    const diff = Math.abs(productA.priceUSD - productB.priceUSD);
    const pricier = productA.priceUSD > productB.priceUSD ? productA : productB;
    const cheaper = pricier === productA ? productB : productA;
    const advantages = callouts.filter((c) => c.winner === (pricier === productA ? "a" : "b"));
    return {
      message: advantages.length > 0
        ? `${pricier.name} costs about $${diff.toLocaleString("en-US")} more than ${cheaper.name}, and gets you: ${advantages.map((a) => a.label.toLowerCase()).join(", ")}. Worth it depends on whether those matter for what you're doing.`
        : `${pricier.name} costs about $${diff.toLocaleString("en-US")} more than ${cheaper.name} without a clear catalog-backed advantage — the cheaper option looks like the better value here.`,
    };
  }
  if (/which (one )?(should i|to) buy|better( overall)?|recommend/.test(q)) {
    if (callouts.length === 0) return { message: "These two are close enough that the raw specs below are the real deciding factor — no standout winner on file." };
    const grouped = callouts.reduce<Record<"a" | "b", string[]>>((acc, c) => { acc[c.winner].push(c.label); return acc; }, { a: [], b: [] });
    const lines = (["a", "b"] as const)
      .filter((k) => grouped[k].length > 0)
      .map((k) => `${winnerName(k)}: ${grouped[k].join(", ")}`)
      .join(". ");
    return { message: `${lines}. Pick based on whichever of those matters more for what you're doing.` };
  }

  return { message: "Try asking which one is better for a specific use (gaming, AI, power, upgrade path), or whether the pricier option is worth it." };
}

// ---------------------------------------------------------------------------
// Compatibility context
// ---------------------------------------------------------------------------

function concreteCompatibilityCheck(context: Extract<AssistantContext, { kind: "compatibility" }>): string | undefined {
  const { productA, productB, categoryAId, categoryBId } = context;
  if (!productA || !productB) return undefined;
  const pair = new Set([categoryAId, categoryBId]);

  if (pair.has("cpu") && pair.has("motherboard")) {
    const cpu = categoryAId === "cpu" ? productA : productB;
    const mobo = categoryAId === "motherboard" ? productA : productB;
    const cpuSocket = findSpec(cpu, "socket");
    const moboSocket = findSpec(mobo, "socket");
    if (cpuSocket && moboSocket) {
      return cpuSocket === moboSocket
        ? `Yes — ${cpu.name} and ${mobo.name} both use the ${cpuSocket} socket, so they physically connect.`
        : `No — ${cpu.name} uses ${cpuSocket} while ${mobo.name} uses ${moboSocket}. Different sockets can't physically connect; you'd need a ${cpuSocket} motherboard instead.`;
    }
  }

  if (pair.has("gpu") && pair.has("psu")) {
    const gpu = categoryAId === "gpu" ? productA : productB;
    const psu = categoryAId === "psu" ? productA : productB;
    const rec = firstNumber(findSpec(gpu, "recommended psu"));
    const have = firstNumber(findSpec(psu, "wattage"));
    if (rec && have) {
      return have >= rec
        ? `Yes — ${gpu.name} recommends at least ${rec} W, and ${psu.name} provides ${have} W, so there's headroom.`
        : `Not comfortably — ${gpu.name} recommends at least ${rec} W, but ${psu.name} only provides ${have} W. A higher-wattage PSU would be safer.`;
    }
  }

  if (pair.has("motherboard") && (pair.has("ram") || pair.has("cpu"))) {
    const mobo = categoryAId === "motherboard" ? productA : productB;
    const other = mobo === productA ? productB : productA;
    const moboType = findSpec(mobo, "memory type") ?? findSpec(mobo, "ram type");
    const otherType = findSpec(other, "memory type") ?? findSpec(other, "type");
    if (moboType && otherType && (moboType.includes("DDR") || otherType.includes("DDR"))) {
      const match = moboType.split(/[\s,]/)[0] === otherType.split(/[\s,]/)[0];
      if (moboType !== otherType) {
        return match
          ? `Likely yes — both list ${moboType.split(/[\s,]/)[0]}, though double-check the exact speed supported.`
          : `Check carefully — ${mobo.name} lists "${moboType}" while ${other.name} lists "${otherType}"; a mismatch here means it won't run at rated speed, if it works at all.`;
      }
    }
  }

  return undefined;
}

async function answerCompatibility(context: Extract<AssistantContext, { kind: "compatibility" }>, question: string): Promise<DeterministicResult> {
  const categoryA = getCategory(context.categoryAId);
  const categoryB = getCategory(context.categoryBId);
  const link = linkBetween(context.categoryAId, context.categoryBId);
  const q = question.toLowerCase();

  const concrete = concreteCompatibilityCheck(context);
  if (concrete) return { message: concrete };

  if (!link) {
    return { message: `HardwareNeeds doesn't have a specific compatibility rule on file between ${categoryA?.name ?? context.categoryAId} and ${categoryB?.name ?? context.categoryBId}.` };
  }

  if (/(alternative|instead|what should i use|compatible option)/.test(q)) {
    return { message: `The rule to satisfy is: ${link.label} — ${link.detail} Browse ${categoryB?.name ?? "the other category"} and filter to options matching that requirement.` };
  }

  const kindNote = link.kind === "critical" ? "a hard requirement — get it wrong and the parts won't work together at all" : link.kind === "physical" ? "a physical fit requirement — both parts work, but only if they fit" : "not a hard blocker, but a mismatch here means you're not getting full value";
  return { message: `${categoryA?.name ?? "This"} and ${categoryB?.name ?? "that"} are linked by: "${link.label}" (${kindNote}). ${link.detail}` };
}

// ---------------------------------------------------------------------------
// General context
// ---------------------------------------------------------------------------

const conceptGlossary: { pattern: RegExp; answer: string }[] = [
  { pattern: /pcie/i, answer: "**PCIe** is the high-speed connection GPUs, NVMe SSDs, and other add-in cards use to talk to the rest of the system. Each generation (4.0, 5.0) roughly doubles bandwidth, and slots are backward-compatible — a PCIe 4.0 card works in a 5.0 slot, just at 4.0 speed. For gaming GPUs today, 4.0 vs 5.0 makes almost no real difference." },
  { pattern: /\bvram\b/i, answer: "**VRAM** is memory built into the graphics card, separate from system RAM. It holds textures and frame buffers in games — and the model itself for local AI. Rough guide: 8 GB is fine for 1080p, 12–16 GB for 1440p/4K, and for local LLMs, VRAM decides how big a model you can run (about 8 GB for 7B, 16–24 GB for 13–34B)." },
  { pattern: /\btdp\b|wattage|power draw/i, answer: "**TDP** (Thermal Design Power) is roughly how much heat a part produces under sustained load, in watts. It's a good guide for cooler and PSU sizing, though real draw can briefly spike above it." },
  { pattern: /\bsocket\b/i, answer: "A **CPU socket** is the physical connector on the motherboard that a CPU family fits. AMD (AM5) and Intel (LGA1700, LGA1851) use different sockets, and they change every few generations — the most common compatibility mistake in a first build." },
  { pattern: /\bnvme\b|\bssd\b|\bm\.?2\b/i, answer: "An **SSD** has no moving parts and is dramatically faster than a hard drive. **NVMe** SSDs plug into an **M.2** slot on the motherboard and run over PCIe — 5–10× faster than older SATA SSDs. For most people a 1–2 TB NVMe drive is the right boot drive; add a hard drive if you need cheap bulk storage." },
  { pattern: /\bddr\d?\b|ram speed|memory speed|how much ram|\bram\b/i, answer: "**RAM** is your system's short-term working memory. 16 GB is fine for gaming and schoolwork, 32 GB is the sweet spot for creators and developers, and 64 GB+ is for heavy editing, VMs, or big datasets. DDR4 and DDR5 aren't interchangeable — the motherboard decides which you use. For DDR5, 6000 MT/s is a good target." },
  { pattern: /\bcpu\b|processor|cores?\b|threads?\b/i, answer: "The **CPU** runs your programs and the OS. More cores help with rendering, compiling, and multitasking; higher clock speeds and cache help games. For gaming, a modern 6–8 core chip is plenty; for 3D rendering or heavy compiling, 12–16 cores pays off." },
  { pattern: /\bgpu\b|graphics card/i, answer: "The **GPU** draws everything you see and does the heavy lifting in games, video effects, 3D rendering, and AI. It's usually the most important (and most expensive) part of a gaming or AI build. NVIDIA leads in AI/CUDA support and ray tracing; AMD often gives more VRAM per dollar for gaming." },
  { pattern: /\bpsu\b|power supply|80.?plus/i, answer: "The **PSU** (power supply) converts wall power for every component. Size it at roughly 1.5× your CPU + GPU draw for headroom. The **80 Plus** rating (Bronze → Gold → Platinum) is efficiency — Gold is the sweet spot. Never cheap out here: a bad PSU can take other parts with it." },
  { pattern: /motherboard|chipset|\bmobo\b/i, answer: "The **motherboard** connects everything. It decides which CPU socket, RAM type (DDR4/DDR5), number of M.2 slots, and ports you get. The chipset (B650, X670, B760, Z790…) mainly changes how many fast lanes/ports you have and whether overclocking is supported." },
  { pattern: /bottleneck/i, answer: "A **bottleneck** is when one part holds the others back — e.g. a slow CPU limiting a fast GPU in high-FPS games. Some imbalance is normal and fine; it's only worth fixing when it costs you real performance in what *you* do. At 1440p and 4K, the GPU is almost always the limit." },
  { pattern: /ray.?tracing|dlss|fsr|upscal/i, answer: "**Ray tracing** simulates realistic light and reflections but is very demanding. **DLSS** (NVIDIA) and **FSR** (AMD) render at a lower resolution and upscale with AI/algorithms, recovering most of the lost FPS. DLSS generally looks better; FSR works on any GPU." },
  { pattern: /refresh rate|\bhz\b|144hz|240hz/i, answer: "**Refresh rate** (Hz) is how many times per second your monitor updates. 60 Hz is fine for desktop work; 144–165 Hz feels dramatically smoother in games; 240 Hz+ matters mainly for competitive shooters — and only if your GPU can actually hit those frame rates." },
  { pattern: /aio|liquid cool|air cool|cooler/i, answer: "**Air coolers** are cheap, quiet, and nearly maintenance-free. **AIO liquid coolers** move heat to a radiator, which helps with hot high-end CPUs and looks clean, but cost more. For most 65–125 W CPUs a good tower air cooler is all you need." },
  { pattern: /prebuilt|pre-built|build (it )?myself|build vs buy/i, answer: "**Building** usually gets you better parts for the money, a cleaner upgrade path, and no bloatware — and it's easier than it looks. **Prebuilts** make sense when you want a single warranty, or when GPU bundles make them cheaper. Either way, check the PSU and motherboard brands in a prebuilt — that's where they cut corners." },
  { pattern: /\bnpu\b|ai accelerator/i, answer: "An **NPU** is a small, efficient AI chip built into newer laptops and CPUs for things like background blur and on-device assistants. It's not a replacement for a GPU when running large local models." },
];

const generalHelp =
  "I can help with:\n\n• Builds — \"What gaming PC should I build for $1,300?\"\n• Buying advice — \"Which SSD should I buy?\"\n• Specific parts — \"Tell me about the RTX 4070 Super\"\n• Comparisons — \"RTX 4060 vs RTX 4070 Super\"\n• Concepts — \"Explain PCIe like I'm a beginner\"";

async function answerGeneral(question: string): Promise<DeterministicResult> {
  const q = question.toLowerCase().trim();

  if (/^(hi|hey|hello|yo|sup|hiya|good (morning|afternoon|evening))\b[!. ]*$/.test(q)) {
    return { message: `Hey! ${generalHelp}` };
  }
  if (/^(thanks|thank you|thx|ty|cool|ok|okay|nice|great)\b/.test(q)) {
    return { message: "Anytime — ask me anything else about your build." };
  }
  if (/(what can you do|help me|how do(es)? (this|you) work)/.test(q)) {
    return { message: generalHelp };
  }

  // Upgrade advice → the dedicated Upgrade Mode.
  if (/(upgrade first|what (should|do) i upgrade|upgrade my (pc|computer|build)|worth upgrading)/.test(q)) {
    return {
      message:
        "It depends on what feels slow:\n\n• **Games stutter or low FPS** → GPU first (or RAM if you have under 16 GB)\n• **Slow boot / loading** → move to an NVMe SSD — the cheapest big upgrade\n• **Lag with lots of tabs/apps** → more RAM (32 GB)\n• **Slow renders / compiles** → CPU (check your motherboard socket first)\n\nOpen **Upgrade Mode** from the menu to get a recommendation based on your actual parts.",
    };
  }

  // Comparing two named products: "4060 vs 4070 super".
  if (/\bvs\.?\b|versus|compare|or the|better[:,]? the/.test(q)) {
    const parts = q.split(/\bvs\.?\b|versus|\bor\b|compare|,|\band\b/).map((s) => productMentioned(s)).filter((p): p is HardwareProduct => !!p);
    const unique = parts.filter((p, i) => parts.findIndex((x) => x.id === p.id) === i);
    if (unique.length >= 2 && unique[0].categoryId === unique[1].categoryId) {
      const [a, b] = unique;
      const callouts = compareCallouts(a, b, a.categoryId);
      const lines = callouts.slice(0, 5).map((c) => `• ${c.label}: **${c.winner === "a" ? a.name : b.name}**`);
      const diff = Math.abs(a.priceUSD - b.priceUSD);
      return {
        message: `**${fullName(a)}** (${money(a.priceUSD)}) vs **${fullName(b)}** (${money(b.priceUSD)}) — ${money(diff)} apart.\n\n${lines.join("\n") || "They're close on paper — the spec sheets on the Compare page show the details."}\n\nOpen **Compare** to see every spec side by side.`,
      };
    }
  }

  // A specific product: "tell me about the rtx 4070 super", "is the 7950x good".
  const named = productMentioned(q);
  if (named) {
    const keySpecs = named.specs.slice(0, 4).map((s) => `${s.label}: ${s.value}`).join(" · ");
    return {
      message: `**${fullName(named)}** — ${money(named.priceUSD)}\n${named.summary}\n\n${keySpecs}\n\n**Good:** ${named.strengths.slice(0, 2).join("; ")}\n**Watch out:** ${named.considerations.slice(0, 2).join("; ")}`,
    };
  }

  // Concepts: "what is PCIe", "explain VRAM". Only if it's clearly a "what is" style question,
  // so "which SSD should I buy" falls through to buying advice below.
  const concept = conceptGlossary.find((c) => c.pattern.test(q));
  if (concept && /(explain|what is|what are|what does|what's|whats|how does|how do|meaning|mean\b|difference|do i need|how much|is it worth|should i (get|care))/.test(q)) {
    return { message: concept.answer };
  }

  // Full build requests — "gaming pc for $1300", "build for video editing".
  const profile = interpretRequest(question);
  const asksForBuild = /(build|pc|computer|rig|setup|system|desktop|machine|recommend|suggest|need)/.test(q) || profile.budget;
  if (profile.goalId && asksForBuild) {
    const goal = getGoal(profile.goalId);
    if (goal) {
      const answers: PlanAnswers = { ...profile.answers };
      if (profile.budget) answers.budget = profile.budget;
      const recs = generateRecommendations(profile.goalId, answers);
      if (recs.length > 0) {
        const total = totalOf(recs);
        return {
          message: `For **${goal.label.toLowerCase()}**${profile.budget ? ` around ${money(profile.budget)}` : ""}, here's a solid starting point:\n\n${buildBreakdown(recs)}\n\nEstimated total: **${money(total)}**.${profile.budget && total > profile.budget * 1.1 ? ` That's a bit over — ask me to trim it, or open Plan to fine-tune.` : ""}\n\nOpen **Plan** for the reasoning behind each part and to adjust it.`,
        };
      }
    }
  }

  // Buying advice for a single category — "which SSD should I buy", "best monitor".
  const categoryId = categoryMentioned(q);
  if (categoryId && /(which|what|best|recommend|should i (buy|get)|good|suggest|pick|cheap|budget|need)/.test(q)) {
    const items = productsByCategory(categoryId);
    const category = getCategory(categoryId);
    if (items.length > 0) {
      const budget = profile.budget;
      const sorted = [...items].sort((a, b) => a.priceUSD - b.priceUSD);
      const withinBudget = budget ? sorted.filter((p) => p.priceUSD <= budget) : sorted;
      const list = (withinBudget.length ? withinBudget : sorted).slice(0, 4);
      const label = (p: HardwareProduct) => (p.tier === "essential" ? "Budget pick" : p.tier === "balanced" ? "Best for most people" : "High-end");
      return {
        message: `${category?.name ?? "Options"} from the HardwareNeeds catalog${budget ? ` under ${money(budget)}` : ""}:\n\n${list
          .map((p) => `• **${label(p)}: ${fullName(p)}** — ${money(p.priceUSD)}. ${p.summary}`)
          .join("\n")}\n\nTell me what you'll use it for and I'll narrow it down.`,
      };
    }
  }

  if (concept) return { message: concept.answer };

  if (profile.goalId) {
    const goal = getGoal(profile.goalId);
    return { message: `Sounds like you're into ${goal?.label.toLowerCase()}. Want a build? Try "${goal?.label} PC for $1,500", or open **Plan** for a guided recommendation.` };
  }

  return { message: `I'm not sure I followed that. ${generalHelp}` };
}

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Post-build suggestions (Plan results "AI Suggestions" section)
// ---------------------------------------------------------------------------

/**
 * Practical, grounded next-step suggestions for a completed build — every
 * sentence is derived from real score data, specs, or catalog alternatives
 * already computed by the recommendation engine. Never filler: a build with
 * nothing notable to flag simply returns fewer suggestions.
 */
export function suggestImprovements(context: Extract<AssistantContext, { kind: "plan" }>): string[] {
  const { recommendations, goalId } = context;
  const suggestions: string[] = [];

  for (const rec of recommendations) {
    if (suggestions.length >= 5) break;
    const category = getCategory(rec.categoryId);
    const categoryName = category?.name ?? rec.categoryId;
    const score = rec.score;
    if (!score) continue;

    if (typeof score.budgetFit === "number" && score.budgetFit < 70) {
      const cheaper = productsByCategory(rec.categoryId)
        .filter((p) => p.priceUSD < rec.product.priceUSD)
        .sort((a, b) => b.priceUSD - a.priceUSD)[0];
      if (cheaper) {
        const savings = rec.product.priceUSD - cheaper.priceUSD;
        suggestions.push(`You could save about $${savings.toLocaleString("en-US")} by choosing ${cheaper.brand} ${cheaper.name} instead of ${rec.product.name}, without a major drop in ${categoryName} performance for this workload.`);
        continue;
      }
    }

    if (typeof score.efficiency === "number" && score.efficiency < 50) {
      suggestions.push(`${rec.product.name} draws more power than most ${categoryName} alternatives in the catalog — worth checking if a lower-power option would suit you better if efficiency matters.`);
      continue;
    }

    if (typeof score.upgradeability === "number" && score.upgradeability < 45 && rec.product.upgradeNote) {
      suggestions.push(`${categoryName}: ${rec.product.upgradeNote}`);
      continue;
    }
  }

  // RAM headroom for non-pure-gaming workloads (mirrors the worked example in the product brief).
  const ramRec = recommendations.find((r) => r.categoryId === "ram");
  if (ramRec && suggestions.length < 5 && goalId !== "gaming") {
    const capacity = firstNumber(findSpec(ramRec.product, "capacity"));
    if (capacity && capacity <= 16) {
      const bigger = productsByCategory("ram")
        .filter((p) => p.priceUSD > ramRec.product.priceUSD)
        .sort((a, b) => a.priceUSD - b.priceUSD)[0];
      if (bigger) {
        const biggerCapacity = findSpec(bigger, "capacity") ?? "more";
        suggestions.push(`Your build is solid as configured, but increasing RAM from ${capacity} GB to ${biggerCapacity} (${bigger.brand} ${bigger.name}, +$${(bigger.priceUSD - ramRec.product.priceUSD).toLocaleString("en-US")}) would make it more comfortable for multitasking and heavier workloads.`);
      }
    }
  }

  // PSU headroom above what the GPU actually needs.
  const gpuRec = recommendations.find((r) => r.categoryId === "gpu");
  const psuRec = recommendations.find((r) => r.categoryId === "psu");
  if (gpuRec && psuRec && suggestions.length < 5) {
    const recPsu = firstNumber(findSpec(gpuRec.product, "recommended psu"));
    const haveWattage = firstNumber(findSpec(psuRec.product, "wattage"));
    if (recPsu && haveWattage && haveWattage - recPsu >= 150) {
      suggestions.push(`${psuRec.product.name} gives you real headroom above what ${gpuRec.product.name} needs — enough to support a future GPU upgrade without replacing the power supply.`);
    }
  }

  // AI/ML workload specifically benefiting from more VRAM even if the current pick is fine for gaming.
  if (gpuRec && goalId === "ai-ml" && suggestions.length < 5) {
    const vram = firstNumber(findSpec(gpuRec.product, "vram"));
    if (vram && vram < 16) {
      const moreVram = productsByCategory("gpu")
        .filter((p) => (firstNumber(findSpec(p, "vram")) ?? 0) > vram)
        .sort((a, b) => a.priceUSD - b.priceUSD)[0];
      if (moreVram) {
        suggestions.push(`${gpuRec.product.name} is capable, but your local AI workload would benefit more from additional VRAM — ${moreVram.brand} ${moreVram.name} offers ${findSpec(moreVram, "vram")} for about $${(moreVram.priceUSD - gpuRec.product.priceUSD).toLocaleString("en-US")} more.`);
      }
    }
  }

  return suggestions.slice(0, 5);
}

export async function answerDeterministic(
  context: AssistantContext,
  question: string,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _history: AiMessage[],
): Promise<DeterministicResult> {
  switch (context.kind) {
    case "plan":
      return answerPlan(context, question);
    case "product":
      return answerProduct(context, question);
    case "compare":
      return answerCompare(context, question);
    case "compatibility":
      return answerCompatibility(context, question);
    case "general":
    default:
      return answerGeneral(question);
  }
}
