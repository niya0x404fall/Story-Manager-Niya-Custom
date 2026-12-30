import { beginSummaryBatchCancellation, endSummaryBatchCancellation } from "./summary-cancellation.js";
import { getContext } from "../../../../extensions.js";
import { getSettings } from "./settings.js";
import { getCombinedChunkText, getSortedSummaryChunks, archiveDepth } from "./summary-chunks.js";
import { compressionPlan, estimate, inspectPrompt } from "./memory.js";
import { isSummaryChunkContextUsable } from "./summary-integrity.js";
import { tryStartGeneration, finishGeneration, GENERATION_TYPE } from "./generation-state.js";

const reports = new WeakMap();

export function budgetStatus() {
  return compressionPlan(getSortedSummaryChunks(), getSettings(), getCombinedChunkText);
}

export function paintMemoryStats() {
  if (typeof document === "undefined") return;
  const panel = document.querySelector("#story-memory-stats");
  if (!panel) return;
  const settings = getSettings();
  panel.hidden = !settings.memoryStats;
  if (!settings.memoryStats) return;
  const { count, tokens, ids } = budgetStatus();
  const lines = [
    `Активных карточек: ${count}. Объём ≈ ${tokens} ток. Откатов: ${archiveDepth()}.`,
  ];
  if (settings.memoryBudget) {
    lines.push(`Цель: ${settings.memoryCap}. ` + (tokens <= settings.memoryCap
      ? "В пределах цели." : ids.length ? `Можно сжать карточек: ${ids.length}.`
        : "Цель превышена. Подходящей группы нет. Память сохранена."));
  }
  const last = reports.get(getContext()?.chatMetadata);
  if (last) lines.push(last);
  panel.textContent = lines.join(" ");
}

function block(cards) {
  const body = getCombinedChunkText(cards);
  return body ? "### Story Summary\n\n" + body + "\n\n" : "";
}

// CHAT_COMPLETION_PROMPT_READY runs after ST has selected actual history.
// Never use the previous generation's lastInContextMessageId as proof.
export function checkMemoryPrompt(event) {
  if (event?.dryRun !== false || !Array.isArray(event.chat)) return;
  const settings = getSettings();
  if (!settings.summaryEnabled || !(settings.memoryStats || settings.memoryDedup)) return;
  const context = getContext();
  if (!context?.chatMetadata || !Array.isArray(context.chat)) return;
  const cards = getSortedSummaryChunks().filter(isSummaryChunkContextUsable);
  const expected = block(cards).trim();
  if (!expected) return;
  const indexes = [];
  event.chat.forEach((m, i) => {
    if (m?.role === "system" && typeof m.content === "string" && m.content.trim() === expected) indexes.push(i);
  });
  // Only modify one dedicated System message. Merged prompts stay intact.
  if (indexes.length !== 1 || settings.summaryInjectionPosition !== "preset_macro") {
    if (settings.memoryStats) {
      reports.set(context.chatMetadata, "Отдельный блок макроса не подтверждён. Оптимизация пропущена.");
      paintMemoryStats();
    }
    return;
  }
  const i = indexes[0];
  const { retained, uncertain } = inspectPrompt(context.chat, event.chat, cards, i);
  const sent = settings.memoryDedup ? retained : cards;
  const next = block(sent);
  if (sent.length !== cards.length) {
    if (next) event.chat[i] = { ...event.chat[i], content: next };
    else event.chat.splice(i, 1);
  }
  if (settings.memoryStats) {
    const warning = uncertain.length ? " Не подтверждено покрытие №" + uncertain.join(", ") + "." : "";
    reports.set(context.chatMetadata, `Последняя проверка макроса: ≈ ${estimate(next)} ток., пропущено карточек с полными оригиналами: ${cards.length - sent.length}.${warning}`);
    paintMemoryStats();
  }
}

// At most one extra request per successful automatic summary. Never run
// from prompt inspection, rendering, import, startup or settings changes.
export async function compressForBudget(automatic = false) {
  const settings = getSettings();
  if (!settings.memoryBudget || (automatic && !settings.memoryAutoCompress)) return null;
  const { ids } = budgetStatus();
  if (!ids.length) return null;
  const metadata = getContext()?.chatMetadata;
  const valid = () => {
    const now = getSettings();
    return metadata === getContext()?.chatMetadata && now.memoryBudget &&
      (!automatic || (now.memoryAutoCompress && now.summaryAutoEnabled));
  };
  const token = tryStartGeneration({ type: GENERATION_TYPE.SUMMARY, owner: "memory.budget" });
  if (!token) return null;
  const signal = automatic ? beginSummaryBatchCancellation() : null;
  try {
    const { compressSummary } = await import("./generators/summary.js");
    if (!valid() || signal?.aborted) return null;
    return await compressSummary(ids, { budgetRun: true, shouldCommit: valid, signal });
  } catch (error) {
    if (signal?.aborted) return null;
    throw error;
  } finally {
    if (automatic) endSummaryBatchCancellation();
    finishGeneration(token);
  }
}
