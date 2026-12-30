import { checkMemoryPrompt } from "../modules/memory-runtime.js";
import { maybeGenerateSummary } from "../app/summary-auto.js";
import { hasActiveChat } from "../app/runtime-context.js";

export function bindSummaryEvents(eventSource, eventTypes) {
  if (eventTypes.CHAT_COMPLETION_PROMPT_READY) {
    eventSource.on(eventTypes.CHAT_COMPLETION_PROMPT_READY, event => {
      try { checkMemoryPrompt(event); }
      catch (error) { console.warn("Story Manager: проверка памяти пропущена", error); }
    });
  }
  const checkAutomaticSummary = async (messageId) => {
    if (!hasActiveChat()) {
      return;
    }

    await maybeGenerateSummary(messageId);
  };

  eventSource.on(eventTypes.USER_MESSAGE_RENDERED, checkAutomaticSummary);
  eventSource.on(eventTypes.CHARACTER_MESSAGE_RENDERED, checkAutomaticSummary);
}
