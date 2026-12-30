import { economyPreview, budgetStatus, compressForBudget, paintMemoryStats } from "../memory-runtime.js";
import { memoryDefaults } from "../memory.js";
import { injectAllEntities, isSummaryMacroAvailable } from "../injection.js";
import { getSettings, saveSettings } from "../settings.js";
import { getContext } from "../../../../../extensions.js";
import { Popup } from "../../../../../popup.js";
import {
  formatChunkTitle,
  formatCompactSummaryRanges,
  getVisibleMessagesUntilNext,
  getOverlappingSummaryChunks,
  getPendingVisibleMessageCount,
  getUncoveredVisibleRangesBefore,
} from "../summary-chunks.js";
import { fmt, UI } from "../ui-text.js";
import { renderSummary } from "./summary-list.js";
import { showSummaryRebuildPopup } from "./summary-rebuild-popup.js";
import { showSummaryFillGapsPopup } from "./summary-fill-gaps-popup.js";
import { showSummaryImportBuiltinPopup } from "./summary-import-popup.js";
import {
  toastSummaryError,
  toastSummaryStart,
  toastSummarySuccess,
  toastSummaryWarning,
} from "./toasts.js";

function updateSummaryInjectionControls($settingsPanel) {
  // Native value остаётся читаемым и у сохранённого disabled-пункта.
  const position = $settingsPanel.find("#story_manager_summary_injection_position").prop("value");
  const available = isSummaryMacroAvailable();
  const useMacro = position === "preset_macro" && available;
  $settingsPanel.find('#story_manager_summary_injection_position option[value="preset_macro"]')
    .prop("disabled", !available);
  $settingsPanel.find(".story-summary-depth-field").toggle(position === "chat_depth");
  $settingsPanel.find(".story-summary-depth-hint").toggle(position === "chat_depth");
  $settingsPanel.find(".story-summary-role-field").toggle(!useMacro);
  $settingsPanel.find(".story-summary-macro-hint").toggle(useMacro);
  $settingsPanel.find(".story-summary-macro-unavailable").toggle(position === "preset_macro" && !available);
}

function updateSummaryAutoControls($settingsPanel) {
  const autoEnabled = $settingsPanel.find("#story_summary_auto_enabled").prop("checked");
  $settingsPanel.find(".story-summary-auto-interval").toggle(autoEnabled);
  $settingsPanel.find("#story_manager_summary_interval").prop("disabled", !autoEnabled);
}

/**
 * Подтянуть в уже нарисованную панель реальные настройки SillyTavern.
 * Это важно при ранней инициализации: сохранённые extension_settings могут
 * загрузиться на мгновение позже самого HTML расширения.
 */
export function refreshSummarySettingsUI($settingsPanel) {
  const settings = getSettings();
  $settingsPanel.find("[data-memory]").each(function () {
    const key = this.dataset.memory;
    if (this.type === "checkbox") this.checked = settings[key];
    else this.value = settings[key];
  });
  paintMemoryStats();

  $settingsPanel
    .find("#story_summary_enabled")
    .prop("checked", Boolean(settings.summaryEnabled));
  $settingsPanel
    .find("#story_summary_auto_enabled")
    .prop("checked", Boolean(settings.summaryAutoEnabled));
  $settingsPanel
    .find("#story_manager_summary_interval")
    .val(settings.summaryInterval);
  $settingsPanel
    .find("#story_manager_summary_injection_position")
    .val(settings.summaryInjectionPosition);
  $settingsPanel
    .find("#story_manager_summary_injection_depth")
    .val(settings.summaryInjectionDepth);
  $settingsPanel
    .find("#story_manager_summary_injection_role")
    .val(settings.summaryInjectionRole);

  updateSummaryAutoControls($settingsPanel);
  updateSummaryInjectionControls($settingsPanel);

  if (!settings.summaryAutoEnabled || settings.memoryEconomy) {
    import("../../app/summary-auto.js").then(({ stopAutomaticSummaryGeneration }) => {
      stopAutomaticSummaryGeneration();
    });
  }
}

function getSelectedSummaryChunkIds($settingsPanel) {
  return $settingsPanel
    .find("#story-summary-chunks-container .story-summary-chunk-select-checkbox:checked")
    .map(function () {
      return Number.parseInt(
        $(this).closest(".story-summary-chunk-item").attr("data-summary-chunk-id"),
        10,
      );
    })
    .get()
    .filter(Number.isInteger);
}

async function handleSummaryIntervalChange(newInterval) {
  const settings = getSettings();
  const previousInterval = settings.summaryInterval;
  const chat = getContext()?.chat || [];
  const untilNext = getVisibleMessagesUntilNext(newInterval, chat);
  const pending = getPendingVisibleMessageCount(chat);

  // Новое значение должно стать рабочим до первого await: иначе запрос,
  // запущенный из подтверждения или соседнего события, успеет прочитать старый
  // интервал из настроек (например, 2 вместо только что введённых 30).
  settings.summaryInterval = newInterval;
  saveSettings();

  if (!settings.memoryTokens && untilNext <= 0 && pending > 0) {
    const shouldGenerate = confirm(
      fmt.summaryIntervalConfirmBody(pending, newInterval),
    );

    if (shouldGenerate) {
      try {
        const { runSummaryChunkGeneration } = await import("../summary-actions.js");
        toastSummaryStart(UI.buttons.summary.start);
        await runSummaryChunkGeneration({ forcePartial: true });
        toastSummarySuccess(UI.buttons.summary.success);
      } catch (err) {
        settings.summaryInterval = previousInterval;
        saveSettings();
        toastSummaryError(UI.buttons.summary.error, err);
        return false;
      }
    }
  }

  const { updateSummaryIndicators } = await import("../buttons.js");
  updateSummaryIndicators();
  return true;
}

async function confirmSummaryRangeCreation($settingsPanel) {
  const start = $settingsPanel.find("#story_summary_manual_start").val();
  const end = $settingsPanel.find("#story_summary_manual_end").val();
  const parsedStart = Number.parseInt(start, 10);
  const parsedEnd = Number.parseInt(end, 10);
  const overlaps = getOverlappingSummaryChunks(parsedStart, parsedEnd);

  if (overlaps.length > 0) {
    const overlapLabels = overlaps
      .map((chunk) => formatChunkTitle(chunk.startMes, chunk.endMes))
      .join(", ");
    if (!confirm(fmt.summaryRangeOverlapConfirm(overlapLabels))) {
      return null;
    }
  }

  const precedingGaps = getUncoveredVisibleRangesBefore(
    parsedStart,
    getContext()?.chat || [],
  );
  let allowPrecedingGap = false;
  if (precedingGaps.length > 0) {
    allowPrecedingGap = await Popup.show.confirm(
      "Непокрытая история",
      fmt.summaryPrecedingGapConfirm(
        formatCompactSummaryRanges(precedingGaps),
      ),
    );
    if (!allowPrecedingGap) {
      return null;
    }
  }

  return { start, end, allowPrecedingGap };
}

function setSummaryCreationMode($settingsPanel, mode) {
  const selectedMode = mode === "generate" ? "generate" : "manual";

  $settingsPanel.find("[data-summary-mode]").each(function () {
    const isActive = $(this).attr("data-summary-mode") === selectedMode;
    $(this)
      .toggleClass("story-summary-mode-option--active", isActive)
      .attr("aria-pressed", String(isActive));
  });

  $settingsPanel.find("[data-summary-mode-panel]").each(function () {
    const isActive = $(this).attr("data-summary-mode-panel") === selectedMode;
    $(this).toggleClass("story-manager-hidden", !isActive);
  });
}

function resetSummaryCreationForm($settingsPanel) {
  $settingsPanel
    .find("#story_summary_manual_start, #story_summary_manual_end, #story_summary_manual_text")
    .val("");
  $settingsPanel.find("#story_summary_manual_include_hidden").prop("checked", false);
  setSummaryCreationMode($settingsPanel, "manual");
  $settingsPanel.find(".story-summary-manual-range").prop("open", false);
}

export function initSummaryUI($settingsPanel) {
  const s = UI.settings.summary;
  $settingsPanel.find("[data-memory]").on("change", async function () {
    const key = this.dataset.memory;
    if (!Object.hasOwn(memoryDefaults, key)) return;
    if (!this.checkValidity() || (this.type === "number" && !this.value)) {
      this.value = getSettings()[key];
      return;
    }
    if (key === "memoryEconomy" && !this.checked && getSettings().summaryAutoEnabled &&
        !confirm("Автосаммари включено. Возобновить фоновые запросы при новых сообщениях?")) {
      this.checked = true;
      return;
    }
    getSettings()[key] = this.type === "checkbox" ? this.checked : Number(this.value);
    saveSettings();
    paintMemoryStats();
    const { updateSummaryIndicators } = await import("../buttons.js");
    updateSummaryIndicators();
  });
  $settingsPanel.find("#story-memory-send").on("click", async function () {
    const preview = economyPreview();
    if (!preview || !confirm(preview.label + "\nСоздать одну карточку? Запрос к модели может быть платным.")) return;
    this.disabled = true;
    try {
      const { runSummaryChunkGeneration } = await import("../summary-actions.js");
      if (!preview.beforeSend()) return toastSummaryWarning("Очередь изменилась. Проверьте диапазон.");
      const result = await runSummaryChunkGeneration({ ...preview, cancellable: true });
      if (result === null) toastSummaryWarning("Карточка не сохранена. Проверьте очередь.");
      else toastSummarySuccess("Карточка создана.");
    } catch (error) {
      toastSummaryError(UI.summary.autoError, error);
    } finally {
      paintMemoryStats();
    }
  });
  $settingsPanel.find("#story-memory-compress").on("click", async function () {
    const { ids } = budgetStatus();
    if (!ids.length) return toastSummaryWarning("Включите бюджет. Нужны превышение цели и минимум две подходящие старые карточки подряд.");
    if (!confirm("Сжать старые карточки (" + ids.length + " шт.) одним запросом? Оригиналы останутся в архиве.")) return;
    this.disabled = true;
    try {
      if (await compressForBudget()) {
        injectAllEntities();
        await renderSummary();
        toastSummarySuccess(UI.summary.compressSuccess);
      } else toastSummaryWarning("Сжатие не запущено. Проверьте очередь и бюджет.");
    } catch (error) {
      toastSummaryError(UI.summary.compressError, error);
    } finally {
      this.disabled = false;
    }
  });

  $settingsPanel
    .find("#story_summary_enabled")
    .on("change", function () {
      getSettings().summaryEnabled = $(this).prop("checked");
      saveSettings();
      injectAllEntities();
    });

  $settingsPanel
    .find("#story_summary_auto_enabled")
    .on("change", function () {
      const enabled = $(this).prop("checked");
      getSettings().summaryAutoEnabled = enabled;
      saveSettings();
      updateSummaryAutoControls($settingsPanel);
      if (!enabled) {
        import("../../app/summary-auto.js").then(({ stopAutomaticSummaryGeneration }) => {
          stopAutomaticSummaryGeneration();
        });
      }
      import("../buttons.js").then(({ updateSummaryIndicators }) => {
        updateSummaryIndicators();
      });
    });

  $settingsPanel
    .find("#story_manager_summary_injection_position")
    .on("change", function () {
      getSettings().summaryInjectionPosition = $(this).val();
      saveSettings();
      updateSummaryInjectionControls($settingsPanel);
      injectAllEntities();
    });

  $settingsPanel
    .find("#story_manager_summary_injection_depth")
    .on("change", function () {
      const depth = Math.min(10000, Math.max(0, Number.parseInt($(this).val(), 10) || 0));
      $(this).val(depth);
      getSettings().summaryInjectionDepth = depth;
      saveSettings();
      injectAllEntities();
    });

  $settingsPanel
    .find("#story_manager_summary_injection_role")
    .on("change", function () {
      getSettings().summaryInjectionRole = $(this).val();
      saveSettings();
      injectAllEntities();
    });

  refreshSummarySettingsUI($settingsPanel);

  const chatLength = getContext()?.chat?.length || 0;
  $settingsPanel
    .find("#story_summary_manual_start, #story_summary_manual_end")
    .attr("max", Math.max(0, chatLength - 1));

  $settingsPanel.find("[data-summary-mode]").on("click", function () {
    setSummaryCreationMode($settingsPanel, $(this).attr("data-summary-mode"));
  });

  $settingsPanel.find("#story-summary-manual-save-btn").on("click", async function () {
    const $btn = $(this);
    const text = String($settingsPanel.find("#story_summary_manual_text").val() || "").trim();
    if (!text) {
      toastSummaryError(UI.summary.manualSaveError, new Error("Вставьте или напишите текст саммари."));
      return;
    }
    const confirmed = await confirmSummaryRangeCreation($settingsPanel);
    if (!confirmed) return;

    const sourceMode = $settingsPanel
      .find("#story_summary_manual_include_hidden")
      .prop("checked")
      ? "all"
      : "visible";
    $btn.prop("disabled", true).text(s.manualSaving);
    try {
      const { saveManualSummaryText } = await import("../summary-actions.js");
      await saveManualSummaryText(confirmed.start, confirmed.end, text, {
        allowPrecedingGap: confirmed.allowPrecedingGap,
        sourceMode,
      });
      resetSummaryCreationForm($settingsPanel);
      toastSummarySuccess(UI.summary.manualSaveSuccess);
    } catch (err) {
      toastSummaryError(UI.summary.manualSaveError, err);
    } finally {
      $btn.prop("disabled", false).text(s.manualSave);
    }
  });

  $settingsPanel.find("#story-summary-manual-create-btn").on("click", async function () {
    const $btn = $(this);
    const confirmed = await confirmSummaryRangeCreation($settingsPanel);
    if (!confirmed) return;

    $btn.prop("disabled", true).text(s.manualInProgress);
    try {
      const { runManualSummaryRange } = await import("../summary-actions.js");
      toastSummaryStart(UI.summary.manualStart);
      await runManualSummaryRange(confirmed.start, confirmed.end, {
        allowPrecedingGap: confirmed.allowPrecedingGap,
      });
      resetSummaryCreationForm($settingsPanel);
      toastSummarySuccess(UI.summary.manualSuccess);
    } catch (err) {
      toastSummaryError(UI.summary.manualError, err);
    } finally {
      $btn.prop("disabled", false).text(s.manualCreate);
    }
  });

  $settingsPanel
    .find("#story-summary-chunks-container")
    .on("change.storyManagerCompressionSelection", ".story-summary-chunk-select-checkbox", function () {
      $(this)
        .closest(".story-summary-chunk-item")
        .toggleClass("story-summary-selected-for-compression", $(this).prop("checked"));
    });

  $settingsPanel
    .find("#story_manager_summary_interval")
    .on("change", async function () {
      const previousInterval = getSettings().summaryInterval;
      const newInterval = Math.max(1, parseInt($(this).val(), 10) || 10);
      $(this).val(newInterval);

      const applied = await handleSummaryIntervalChange(newInterval);
      if (!applied) {
        $(this).val(previousInterval);
      }
    });

  $settingsPanel.find("#story-summary-compress-btn").on("click", async function () {
    const $btn = $(this);
    const selectedIds = getSelectedSummaryChunkIds($settingsPanel);

    if (selectedIds.length === 0) {
      toastSummaryWarning(UI.summary.nothingToCompress);
      return;
    }

    $btn.prop("disabled", true).text(s.compressInProgress);
    try {
      toastSummaryStart(UI.summary.compressStart);
      const { compressSummary } = await import("../generators/summary.js");
      await compressSummary(selectedIds);
      await renderSummary();
      injectAllEntities();
      toastSummarySuccess(UI.summary.compressSuccess);
    } catch (err) {
      toastSummaryError(UI.summary.compressError, err);
    } finally {
      $btn.prop("disabled", false).text(s.compress);
    }
  });

  $settingsPanel.find("#story-summary-rollback-btn").on("click", async function () {
    const $btn = $(this);

    if (!confirm(UI.summary.rollbackConfirm)) {
      return;
    }

    $btn.prop("disabled", true);
    try {
      const { rollbackCompression } = await import("../generators/summary.js");
      rollbackCompression();
      await renderSummary();
      injectAllEntities();
      toastSummarySuccess(UI.summary.rollbackSuccess);
    } catch (err) {
      toastSummaryError(UI.common.error, err);
    } finally {
      $btn.prop("disabled", false);
    }
  });

  $settingsPanel.find("#story-summary-rebuild-btn").on("click", () => {
    showSummaryRebuildPopup();
  });

  $settingsPanel.find("#story-summary-fill-gaps-btn").on("click", () => {
    showSummaryFillGapsPopup();
  });

  $settingsPanel.find("#story-summary-import-builtin-btn").on("click", async function () {
    try {
      const { hasBuiltinSummarizeText } = await import("../summary-actions.js");

      if (!hasBuiltinSummarizeText()) {
        toastSummaryWarning(UI.summary.builtinNotFound);
        return;
      }

      showSummaryImportBuiltinPopup();
    } catch (err) {
      toastSummaryError(UI.common.error, err);
    }
  });
}
