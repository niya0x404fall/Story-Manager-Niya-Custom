import { summaryRequest, describeWindow } from "./economy.js";
import { getNextAutomaticSummaryPlan, memoryPlanOptions, areAutomaticSummaryPlansEqual } from "./summary-chunks.js";
import { beginSummaryBatchCancellation, endSummaryBatchCancellation } from "./summary-cancellation.js";
import { getContext } from "../../../../extensions.js";
import { getSettings } from "./settings.js";
import { getCombinedChunkText, getSortedSummaryChunks, archiveDepth } from "./summary-chunks.js";
import { compressionPlan, estimate, inspectPrompt } from "./memory.js";
import { getSummaryMessageFingerprint, isSummaryChunkContextUsable } from "./summary-integrity.js";
import { tryStartGeneration, finishGeneration, GENERATION_TYPE } from "./generation-state.js";

const windows = new WeakMap();

export function economyPreview() {
  const { chat, chatMetadata } = getContext() || {};
  const settings = getSettings();
  if (!settings.memoryEconomy || !chatMetadata || !Array.isArray(chat)) return null;
  const plan = getNextAutomaticSummaryPlan(settings.summaryInterval, chat, {
    ...memoryPlanOptions(settings), allowPartial: true,
  });
  if (!plan) return null;
  const entries = plan.sourceMessageIds.map(messageId => ({ messageId, message: chat[messageId] }));
  const request = summaryRequest(entries, plan, settings);
  const fingerprints = entries.map(e => getSummaryMessageFingerprint(e.message));
  const label = "№" + plan.start + "–" + plan.end + " (" + entries.length + " сообщ.). " +
    "Исходники ≈ " + request.sources + " ток. Вход с инструкциями ≈ " + request.input + " ток." +
    (request.words ? " Цель до " + request.words + " англ. слов." : "") +
    " " + describeWindow(windows.get(chatMetadata), chat, plan.sourceMessageIds);
  const valid = () => {
    if (getContext()?.chatMetadata !== chatMetadata || !getSettings().memoryEconomy) return false;
    const current = getContext().chat;
    const now = getNextAutomaticSummaryPlan(getSettings().summaryInterval, current, {
      ...memoryPlanOptions(getSettings()), allowPartial: true,
    });
    if (!areAutomaticSummaryPlansEqual(plan, now) || entries.some((e, i) => current[e.messageId] !== e.message || getSummaryMessageFingerprint(e.message) !== fingerprints[i])) return false;
    const next = summaryRequest(entries, now, getSettings());
    return next.prompt === request.prompt && next.systemPrompt === request.systemPrompt;
  };
  return { label, range: { start: plan.start, end: plan.end }, selectedMessages: entries,
    beforeSend: valid, shouldCommit: valid };
}

function paintQueue(settings) {
  const box = document.querySelector("#story-memory-queue");
  if (!box) return;
  box.hidden = !settings.memoryEconomy;
  if (box.hidden) return;
  const preview = economyPreview();
  box.querySelector("span").textContent = preview?.label || "Нет новых сообщений, кроме последней реплики.";
  box.querySelector("button").disabled = !preview;
}

export function macroIssue(chat, expected, mode) {
  if (mode !== "preset_macro") return "Выберите вставку через макрос в пресете.";
  const exact = chat.filter(m => typeof m?.content === "string" && m.content.trim() === expected);
  if (chat.filter(m => typeof m?.content === "string" && m.content.includes(expected)).length > 1) return "Повтор блока памяти. Проверьте число макросов.";
  if (exact.length && exact[0].role !== "system") return "У блока макроса должна быть роль System.";
  if (exact.length) return "";
  if (chat.some(m => typeof m?.content === "string" && m.content.includes(expected))) {
    return "Память объединена с другим текстом. Проверьте «Склеивать сообщения системы» и содержимое блока.";
  }
  return chat.some(m => typeof m?.content === "string" && m.content.includes("### Story Summary"))
    ? "Текст памяти изменён при сборке." : "Отдельный текст макроса не найден в запросе.";
}

const reports = new WeakMap();

export function budgetStatus() {
  return compressionPlan(getSortedSummaryChunks(), getSettings(), getCombinedChunkText);
}

export function paintMemoryStats() {
  if (typeof document === "undefined") return;
  paintQueue(getSettings());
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
  if (!settings.memoryEconomy && (!settings.summaryEnabled || !(settings.memoryStats || settings.memoryDedup))) return;
  const context = getContext();
  if (!context?.chatMetadata || !Array.isArray(context.chat)) return;
  if (settings.memoryEconomy) {
    const { positions } = inspectPrompt(context.chat, event.chat, [], -1);
    const snapshot = new Map();
    snapshot.last = context.chat.length - 1;
    positions.forEach((pos, id) => {
      if (pos >= 0) snapshot.set(id, getSummaryMessageFingerprint(context.chat[id]));
    });
    windows.set(context.chatMetadata, snapshot);
    paintMemoryStats();
  }
  if (!settings.summaryEnabled || !(settings.memoryStats || settings.memoryDedup)) return;
  const cards = getSortedSummaryChunks().filter(isSummaryChunkContextUsable);
  const expected = block(cards).trim();
  if (!expected) return;
  const issue = macroIssue(event.chat, expected, settings.summaryInjectionPosition);
  if (issue) {
    if (settings.memoryStats) {
      reports.set(context.chatMetadata, issue + " Оптимизация пропущена.");
      paintMemoryStats();
    }
    return;
  }
  const i = event.chat.findIndex(m => typeof m?.content === "string" && m.content.trim() === expected);
  const { retained, uncertain, reasons } = inspectPrompt(context.chat, event.chat, cards, i);
  const sent = settings.memoryDedup ? retained : cards;
  const next = block(sent);
  if (sent.length !== cards.length) {
    if (next) event.chat[i] = { ...event.chat[i], content: next };
    else event.chat.splice(i, 1);
  }
  if (settings.memoryStats) {
    const warning = uncertain.length ? " Не подтверждено покрытие №" + uncertain.join(", ") + "." : "";
    const details = settings.memoryDedup
      ? (reasons.length ? " Оставлены (до трёх последних): " + reasons.slice(-3).join(", ") + "." : "")
      : " Пропуск повторов выключен.";
    reports.set(context.chatMetadata, `Последняя проверка макроса: ≈ ${estimate(next)} ток., пропущено карточек с полными оригиналами: ${cards.length - sent.length}.${warning}${details}`);
    paintMemoryStats();
  }
}

// At most one extra request per successful automatic summary. Never run
// from prompt inspection, rendering, import, startup or settings changes.
export async function compressForBudget(automatic = false) {
  const settings = getSettings();
  if (!settings.memoryBudget || (automatic && (settings.memoryEconomy || !settings.memoryAutoCompress))) return null;
  const { ids } = budgetStatus();
  if (!ids.length) return null;
  const metadata = getContext()?.chatMetadata;
  const valid = () => {
    const now = getSettings();
    return metadata === getContext()?.chatMetadata && now.memoryBudget &&
      (!automatic || (!now.memoryEconomy && now.memoryAutoCompress && now.summaryAutoEnabled));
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
