import {
  hasExactSummarySources, isSummaryChunkContextUsable,
  isSummarySourceStateCurrent, summaryChunkCoversMessage,
} from "./summary-integrity.js";

export const memoryDefaults = {
  memoryEconomy: false, memoryCompact: false, memoryRecent: false,
  memoryStats: false, memoryDedup: false, memoryTokens: false,
  memoryBudget: false, memoryAutoCompress: false,
  memoryThreshold: 4500, memoryCap: 5000, memoryKeep: 2,
};

export function normalizeMemory(settings) {
  for (const [key, fallback] of Object.entries(memoryDefaults)) {
    const value = settings[key];
    if (typeof fallback === "boolean") settings[key] = value === true;
    else settings[key] = Number.isSafeInteger(value) && value > 0
      ? Math.min(value, key === "memoryKeep" ? 100 : 1000000) : fallback;
  }
}

// Local estimate only. No tokenizer API or extra generation for accounting.
export function estimate(text) {
  const value = String(text || "");
  const ascii = value.match(/[\x00-\x7f]/g)?.length || 0;
  return Math.ceil(ascii / 4 + (value.length - ascii) / 2);
}

export function messageCost(message) {
  const n = Number(message?.extra?.token_count);
  return Number.isSafeInteger(n) && n > 0 ? n : Math.max(1, estimate(message?.mes));
}

// A budget is a target, never permission to discard unrepresented events.
export function compressionPlan(cards, settings, format) {
  const usable = cards.filter(isSummaryChunkContextUsable);
  const tokens = estimate(format(usable));
  const result = { tokens, count: usable.length, ids: [] };
  if (!settings.memoryBudget || tokens <= settings.memoryCap) return result;
  const protectedIds = new Set(usable.slice(-settings.memoryKeep).map(c => c.id));
  let run = [];
  let level;
  for (const c of cards) {
    if (!isSummaryChunkContextUsable(c) || c.pinned || c.memoryEdited || protectedIds.has(c.id)
        || !hasExactSummarySources(c)) {
      if (run.length >= 2) break;
      run = [];
      continue;
    }
    // Avoid repeatedly folding the oldest archive into each new batch.
    const current = c.memoryLevel || (c.type === "compressed" ? 1 : 0);
    if (level !== current) {
      if (run.length >= 2) break;
      run = [];
      level = current;
    }
    run.push(c.id);
    if (run.length === 4) break;
  }
  if (run.length >= 2) result.ids = run;
  return result;
}

// Match only a unique literal role/content pair in both inputs. In particular,
// identical short replies, transformed text, multimodal content and hidden
// rows cannot be taken as evidence that an original is present.
function uniquePositions(list, key) {
  const positions = new Map();
  list.forEach((value, i) => {
    const k = key(value);
    if (k) positions.set(k, positions.has(k) ? -1 : i);
  });
  return positions;
}

export function inspectPrompt(chat, prompt, cards, blockIndex) {
  const key = (role, text) => typeof text === "string" && text.trim()
    ? JSON.stringify([role, text]) : null;
  const sourceKey = m => m && key(m.is_user ? "user" : "assistant", m.mes);
  const originals = uniquePositions(chat, sourceKey);
  const final = uniquePositions(prompt, m => m && key(m.role, m.content));
  const positions = chat.map((m, id) => {
    const k = sourceKey(m);
    const index = final.get(k);
    return m && !m.is_system && originals.get(k) === id && index > blockIndex ? index : -1;
  });
  const reasons = [];
  const retained = cards.filter(card => {
    const keep = reason => {
      reasons.push(card.startMes + "–" + card.endMes + " · " + reason);
      return true;
    };
    if (card.pinned) return keep("закреплена");
    if (card.memoryEdited) return keep("изменена вручную");
    if (!hasExactSummarySources(card)) return keep("нет точной привязки");
    if (!isSummarySourceStateCurrent(card, chat)) return keep("исходники изменились");
    let previous = blockIndex;
    for (const { messageId } of card.sourceMessageStates) {
      const current = positions[messageId];
      if (!(current > previous)) {
        if (chat[messageId]?.is_system) return keep("скрыто №" + messageId);
        return keep(current >= 0 ? "изменён порядок" : "не подтверждено №" + messageId);
      }
      previous = current;
    }
    return false;
  });
  const uncertain = [];
  for (let id = chat.length - 1; id >= 0; id--) {
    if (!chat[id] || chat[id].is_system || positions[id] >= 0) continue;
    if (!retained.some(c => summaryChunkCoversMessage(c, id))) uncertain.push(id);
    if (uncertain.length === 3) break;
  }
  return { retained, uncertain, positions, reasons };
}
