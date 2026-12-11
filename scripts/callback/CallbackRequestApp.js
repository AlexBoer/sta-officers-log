/**
 * Callback Request Application
 *
 * ApplicationV2 dialog that prompts players to confirm a callback,
 * select a log entry, and specify value/directive state.
 */

import { MODULE_ID } from "../core/constants.js";
import { t } from "../core/i18n.js";
import { getModuleSocket } from "../core/socket.js";
import { isCallbackTargetCompatibleWithValue } from "./callbackEligibility.js";
import { escapeHTML } from "../core/utils.js";

// Use the Handlebars mixin so the app is renderable (provides _renderHTML/_replaceHTML).
const Base = foundry.applications.api.HandlebarsApplicationMixin(
  foundry.applications.api.ApplicationV2,
);

export class CallbackRequestApp extends Base {
  constructor(data, options = {}) {
    super(options);
    this.data = data ?? {};
  }

  /**
   * Override close to handle cleanup when dialog is closed without clicking Yes/No
   */
  async close(options) {
    // Clear countdown interval
    if (this._countdownIntervalId) {
      clearInterval(this._countdownIntervalId);
      this._countdownIntervalId = null;
    }

    // Clear timeout
    if (this._timeoutId) {
      clearTimeout(this._timeoutId);
      this._timeoutId = null;
    }

    // If promise resolver still exists, resolve with "no" action (user closed dialog)
    if (this._resolveCallback) {
      this._resolveCallback({
        module: MODULE_ID,
        type: "callback:response",
        requestId: this.data.requestId,
        action: "no",
        targetUserId: this.data.targetUserId,
        actorUuid: this.data.actorUuid,
      });
      this._resolveCallback = null;
    }

    return super.close(options);
  }

  static DEFAULT_OPTIONS = {
    id: "sta-callbacks-request",
    window: {
      title: t("sta-officers-log.callback.title") ?? "Making a callback",
    },
    classes: ["sta-callbacks", "sta-officers-log", "callback-request"],
    position: { width: 560 },
    resizable: true,
  };

  static PARTS = {
    form: {
      template: `modules/${MODULE_ID}/templates/callback-request.hbs`,
    },
  };

  get title() {
    return (
      this.data?.title ??
      t("sta-officers-log.callback.title") ??
      "Making a callback"
    );
  }

  async _onFirstRender(context, options) {
    await super._onFirstRender(context, options);
    if (game.user.isGM) return;

    if (!game.users.some((user) => user.isGM && user.active)) {
      ui.notifications.warn(t("sta-officers-log.callback.promptNoGM"));
      return;
    }

    try {
      const socket = getModuleSocket();
      if (!socket) throw new Error("Module socket is unavailable");
      await socket.executeForAllGMs("notifyCallbackDecision", game.user.id);
    } catch (err) {
      console.error(`${MODULE_ID} | Failed to notify GMs of callback prompt`, err);
      ui.notifications.error(t("sta-officers-log.callback.promptNotifyError"));
    }
  }

  async _prepareContext(_options) {
    const dvs = this.data.defaultValueState ?? "positive";
    const dvi = this.data.defaultValueId
      ? String(this.data.defaultValueId)
      : "";

    // Find the display name for the selected value/directive
    let selectedValueName = "";
    if (dvi) {
      const values = this.data.values ?? [];
      const directives = this.data.directives ?? [];

      const valueItem = values.find((v) => String(v.id) === dvi);
      const directiveItem = directives.find((d) => String(d.id) === dvi);

      selectedValueName = valueItem?.name || directiveItem?.name || "";
    }

    const allLogs = this.data.logs ?? [];
    const logsForButtons = allLogs.slice(0, 3); // Show max 3 as buttons
    const hasMoreLogs = allLogs.length > 3;

    return {
      requestId: this.data.requestId,
      targetUserId: this.data.targetUserId,
      actorUuid: this.data.actorUuid,
      bodyHtml: this.data.bodyHtml,
      logs: allLogs,
      logsForButtons,
      hasMoreLogs,
      hasLogs: Boolean(this.data.hasLogs),
      selectedValueId: dvi,
      selectedValueName,
      selectedValueState: dvs,
    };
  }

  _renderInvokedValues(logId, rootEl) {
    const list = rootEl.querySelector('[data-hook="invokedList"]');
    if (!list) return;

    const log = (this.data.logs ?? []).find((l) => l.id === logId);
    const invoked = log?.invoked ?? [];

    if (!invoked.length) {
      const msg =
        t("sta-officers-log.callback.noInvokedValues") ??
        "No invoked values recorded in this log.";
      list.innerHTML = `<li><em>${escapeHTML(msg)}</em></li>`;
      return;
    }

    list.innerHTML = invoked
      .map(
        (v) =>
          `<li><strong>${escapeHTML(
            v.name,
          )}</strong> <span style="opacity:.8">(${escapeHTML(
            v.state,
          )})</span></li>`,
      )
      .join("");
  }

  _attachPartListeners(partId, htmlElement, _options) {
    if (partId !== "form") return;

    // htmlElement is the root of the "form" part for ApplicationV2
    const root = htmlElement;
    if (!root) return;

    // Prevent duplicate bindings on the same DOM node
    if (root.dataset.staCallbacksBound === "1") return;
    root.dataset.staCallbacksBound = "1";

    const form = root.querySelector("form") ?? root;
    const noBtn = root.querySelector('[data-action="no"]');
    const allLogsSelect = root.querySelector('[data-hook="allLogsSelect"]');

    // Get all logs data
    const logs = this.data.logs ?? [];
    let selectedLogId = logs.length > 0 ? String(logs[0].id) : "";

    // Auto-select and show invoked values for the first log
    if (selectedLogId) {
      this._renderInvokedValues(selectedLogId, root);
    }

    // Handle log button clicks - immediately submit the callback
    const logButtons = root.querySelectorAll('[data-action="select-log"]');
    logButtons.forEach((btn, index) => {
      btn.addEventListener("click", (ev) => {
        ev.preventDefault();
        const logId = btn.dataset.logId;

        // Auto-confirm and submit the callback for this log
        this._sendResponse({
          action: "yes",
          logId,
        });
      });
    });

    // Handle "show all logs" button - replace buttons with dropdown
    const showAllBtn = root.querySelector('[data-action="show-all-logs"]');
    if (showAllBtn) {
      showAllBtn.addEventListener("click", (ev) => {
        ev.preventDefault();

        // Hide buttons and link
        const buttonsDiv = root.querySelector(".sta-callback-logs-buttons");
        const moreLogsDiv = root.querySelector(".sta-callback-more-logs");
        const selectorDiv = root.querySelector(
          ".sta-callback-all-logs-selector",
        );

        if (buttonsDiv) buttonsDiv.style.display = "none";
        if (moreLogsDiv) moreLogsDiv.style.display = "none";
        if (selectorDiv) selectorDiv.style.display = "block";

        // Show the select and focus it
        if (allLogsSelect) {
          allLogsSelect.value = selectedLogId || "";
          allLogsSelect.focus();
        }
      });
    }

    // Handle selection from the all-logs dropdown - enable confirm button
    if (allLogsSelect) {
      allLogsSelect.addEventListener("change", (ev) => {
        selectedLogId = String(ev.target.value);

        // Update invoked values for reference
        if (selectedLogId) {
          this._renderInvokedValues(selectedLogId, root);
        }

        // Enable/disable confirm button based on selection
        const confirmBtn = root.querySelector('[data-action="confirm-log"]');
        if (confirmBtn) {
          confirmBtn.disabled = !selectedLogId;
        }
      });
    }

    // Handle confirm button click
    const confirmBtn = root.querySelector('[data-action="confirm-log"]');
    if (confirmBtn) {
      confirmBtn.addEventListener("click", (ev) => {
        ev.preventDefault();

        if (selectedLogId) {
          this._sendResponse({
            action: "yes",
            logId: selectedLogId,
          });
        }
      });
    }

    // Handle the NO button (skip)
    noBtn?.addEventListener("click", (ev) => {
      ev.preventDefault();
      this._sendResponse({
        action: "no",
      });
    });

    // Start countdown timer display
    this._startCountdownTimer(root);
  }

  /**
   * Start a visible countdown timer in the dialog.
   * Updates every second showing mm:ss remaining.
   */
  _startCountdownTimer(root) {
    const timerEl = root.querySelector('[data-hook="countdownTimer"]');
    if (!timerEl) return;

    const totalMs = this.data.timeoutMs ?? 300_000;
    this._countdownStart = Date.now();
    this._countdownDuration = totalMs;

    const update = () => {
      const elapsed = Date.now() - this._countdownStart;
      const remaining = Math.max(0, this._countdownDuration - elapsed);
      const totalSec = Math.ceil(remaining / 1000);
      const min = Math.floor(totalSec / 60);
      const sec = totalSec % 60;
      timerEl.textContent = `${min}:${String(sec).padStart(2, "0")}`;

      // Add warning class when under 60 seconds
      if (totalSec <= 60) {
        timerEl.classList.add("sta-callback-timer--warning");
      }

      if (remaining <= 0 && this._countdownIntervalId) {
        clearInterval(this._countdownIntervalId);
        this._countdownIntervalId = null;
      }
    };

    update();
    this._countdownIntervalId = setInterval(update, 1000);
  }

  _sendResponse({ action, logId = null }) {
    // Clear countdown interval
    if (this._countdownIntervalId) {
      clearInterval(this._countdownIntervalId);
      this._countdownIntervalId = null;
    }

    // Clear timeout
    if (this._timeoutId) {
      clearTimeout(this._timeoutId);
      this._timeoutId = null;
    }

    const valueId = String(
      this.data.defaultValueId ? String(this.data.defaultValueId) : "",
    );
    const valueState = String(this.data.defaultValueState ?? "positive");

    if (action === "yes") {
      if (!valueId) {
        ui.notifications.warn(t("sta-officers-log.callback.warnNoValue"));
        return;
      }
      if (!logId) {
        ui.notifications.warn(t("sta-officers-log.callback.warnNoLog"));
        return;
      }

      if (this._resolveCallback) {
        this._resolveCallback({
          module: MODULE_ID,
          type: "callback:response",
          requestId: this.data.requestId,
          targetUserId: this.data.targetUserId,
          actorUuid: this.data.actorUuid,
          action: "yes",
          logId,
          valueId,
          valueState,
        });
        this._resolveCallback = null;
      }
    } else if (action === "no") {
      if (this._resolveCallback) {
        this._resolveCallback({
          module: MODULE_ID,
          type: "callback:response",
          requestId: this.data.requestId,
          action: "no",
          targetUserId: this.data.targetUserId,
          actorUuid: this.data.actorUuid,
        });
        this._resolveCallback = null;
      }
    }

    this.close();
  }
}
