import { estimate, messageCost } from "./memory.js";
import { getSummaryMessageFingerprint, isSummaryChunkContextUsable } from "./summary-integrity.js";
import { formatSelectedSummaryMessages } from "./summary-sources.js";
import { formatChunkTitle, getCombinedChunkText, getSortedSummaryChunks } from "./summary-chunks.js";

// Build the preview and the actual request through the same path.
export function summaryRequest(entries, range, settings, eventStartDate) {
  const prior = getSortedSummaryChunks().filter(c =>
    c.endMes < range.start && isSummaryChunkContextUsable(c));
  const recent = settings.memoryRecent ? prior.slice(-1) : prior;
  const previous = getCombinedChunkText(recent);
  const sources = entries.reduce((n, e) => n + messageCost(e.message), 0);
  const words = settings.memoryCompact
    ? Math.max(45, Math.min(300, Math.ceil(sources / 30), entries.length * 18)) : 0;
  let systemPrompt = settings.summaryPrompt;
  if (words) {
    systemPrompt += "\n\nFor this batch override earlier length targets. Write at most " + words +
      " English words. Combine related events. Prioritize changed facts, unresolved commitments, consequences and who knows what. Omit repetitive gestures and scenery.";
  }
  let prompt = previous ? "### Existing Summary (continue from here):\n" + previous + "\n\n" : "";
  if (eventStartDate?.trim()) prompt += "Дата начала событий: " + eventStartDate.trim() + "\n\n";
  const formatted = formatSelectedSummaryMessages(entries);
  prompt += "### Messages " + formatChunkTitle(range.start, range.end) + " to Summarize:\n" + formatted;
  return {
    prompt, systemPrompt, responseLength: 2000, words, sources,
    input: sources + estimate(systemPrompt) + estimate(prompt.slice(0, prompt.length - formatted.length))
      + estimate(formatSelectedSummaryMessages(entries.map(({messageId,message}) =>
        ({messageId,message:{name:message.name,mes:""}})))),
  };
}

// Advisory only. No estimate may authorize a paid call or remove a card.
export function describeWindow(snapshot, chat, ids) {
  if (!snapshot) return "Ждём данные обычного запроса Chat Completion.";
  const first = ids[0];
  const matches = id => snapshot.has(id) && !chat[id]?.is_system && snapshot.get(id) === getSummaryMessageFingerprint(chat[id]);
  const missing = ids.find(id => id <= snapshot.last && !matches(id));
  if (missing !== undefined) return "Проверьте память: в последнем запросе не подтверждено №" + missing + ".";
  if (ids.at(-1) > snapshot.last) return "Есть новые сообщения после проверки.";
  let reserve = 0;
  for (let i = first - 1; i >= 0 && matches(i); i--) reserve += messageCost(chat[i]);
  return "Исходники найдены. Перед ними ≈ " + reserve + " ток. истории. " +
    (reserve < 1500 ? "Близко к началу окна, пора проверить." : "Пересказ можно отложить.");
}
