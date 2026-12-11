import { sendCallbackPromptToUser, spendDetermination } from "./gmFlow.js";
import { MODULE_ID } from "../core/constants.js";
import {
  AUTO_CALLBACK_ON_DETERMINATION_ROLL_SETTING,
  getCurrentMissionLogIdForUser,
  hasActiveMission,
  hasUsedCallbackThisMission,
} from "../missions/mission.js";
import { escapeHTML } from "../core/utils.js";
import { t } from "../core/i18n.js";
import {
  directiveIconPath,
  getDirectiveTextForValueId,
  isDirectiveValueId,
} from "../directives/directives.js";
import { getValueIconPathForValueId } from "../values/values.js";

export async function postCallbackChoice({
  actor,
  targetUser,
  missionLogId,
  missionTitle,
  valueId,
  valueState,
  action,
  logId,
  eligibleMissionNames = [],
}) {
  const currentLog = missionLogId ? actor.items.get(missionLogId) : null;
  const isDirective = isDirectiveValueId(valueId);
  const valueItem = isDirective ? null : actor.items.get(valueId);
  const valueName = isDirective
    ? getDirectiveTextForValueId(currentLog, valueId)
    : valueItem?.name;
  const valueImage = isDirective
    ? directiveIconPath()
    : valueItem?.img || getValueIconPathForValueId(actor, valueId);
  const chosenLog = logId ? actor.items.get(logId) : null;
  const text = (value) =>
    escapeHTML(value || t("sta-officers-log.callback.chatUnknown"));
  const isSkipped = action !== "yes";
  const heading = isSkipped
    ? action === "timeout"
      ? "sta-officers-log.callback.chatTimeout"
      : "sta-officers-log.callback.chatSkipped"
    : "sta-officers-log.callback.chatChosen";
  const title = isSkipped
    ? escapeHTML(t(heading))
    : escapeHTML(t(heading)).replace("{player}", () => text(targetUser.name));
  const usage = text(t(`sta-officers-log.callback.chatUsage.${valueState}`));
  const content = `
    <div class="sta-officers-log sta-officers-callback-card sta-utils-chat-card sta-utils-chat-card--blue">
      <h3><i class="fa-solid fa-link" aria-hidden="true"></i> ${title}</h3>
      ${isSkipped ? `
        <p>${text(targetUser.name)} - ${text(actor.name)}</p>
        <div class="sta-callback-chat-value">
          ${valueImage ? `<img src="${escapeHTML(valueImage)}" alt="">` : ""}
          <p><strong>${text(valueName)}</strong> (${text(t(`sta-officers-log.callback.usage.${valueState}`))})</p>
        </div>
        <p>${escapeHTML(t("sta-officers-log.callback.chatEligibleMissions"))}</p>
        <ul>${eligibleMissionNames.map((name) => `<li>${text(name)}</li>`).join("")}</ul>
        <button type="button" class="sta-callback-reprompt sta-utils-babble-refresh">${escapeHTML(t("sta-officers-log.callback.chatReprompt"))}</button>
      ` : `
        <p class="sta-callback-chat-missions"><strong>${text(missionTitle)} &gt; ${text(chosenLog?.name)}</strong></p>
        <div class="sta-callback-chat-value">
          ${valueImage ? `<img src="${escapeHTML(valueImage)}" alt="">` : ""}
          <p><strong>${text(valueName)}</strong> ${usage}</p>
        </div>
      `}
    </div>`;
  const gmIds = game.users.filter((user) => user.isGM).map((user) => user.id);
  if (!gmIds.length) throw new Error("No GM users available for callback whisper");
  await ChatMessage.create({
    content,
    whisper: gmIds,
    flags: {
      [MODULE_ID]: {
        callbackChoice: isSkipped
          ? {
              targetUserId: targetUser.id,
              actorUuid: actor.uuid,
              missionLogId: missionLogId ?? null,
              missionTitle,
              valueId,
              valueState,
            }
          : { action: "yes" },
      },
    },
  });
}

// Hook to detect when a Determination roll is made in chat and prompt the user to use a callback.
export function installCreateChatMessageHook() {
  Hooks.on("renderChatMessageHTML", (message, html) => {
    if (!game.user.isGM) return;
    const data = message.getFlag(MODULE_ID, "callbackChoice");
    const button = html.querySelector(".sta-callback-reprompt");
    if (!data?.actorUuid || !button || button.dataset.staWired === "1") return;
    button.dataset.staWired = "1";
    button.addEventListener("click", async () => {
      button.disabled = true;
      try {
        const user = game.users.get(data.targetUserId);
        const actor = await fromUuid(data.actorUuid);
        const missionMatches =
          hasActiveMission() &&
          game.settings.get(MODULE_ID, "missionTitle") === data.missionTitle &&
          getCurrentMissionLogIdForUser(data.targetUserId) === data.missionLogId;
        if (
          !user?.active ||
          !actor ||
          actor.type !== "character" ||
          !actor.testUserPermission(user, "OWNER") ||
          !missionMatches ||
          hasUsedCallbackThisMission(data.targetUserId) ||
          !data.valueId ||
          (!isDirectiveValueId(data.valueId) && !actor.items.get(data.valueId))
        ) {
          ui.notifications.warn(t("sta-officers-log.callback.chatRepromptUnavailable"));
          return;
        }
        await sendCallbackPromptToUser(user, {
          reason: "GM triggered",
          defaultValueId: data.valueId,
          defaultValueState: data.valueState,
          actorUuid: data.actorUuid,
          requiredMissionLogId: data.missionLogId,
          requiredMissionTitle: data.missionTitle,
        });
      } catch (err) {
        console.error(`${MODULE_ID} | Failed to re-prompt for callback`, err);
        ui.notifications.error(t("sta-officers-log.callback.chatRepromptError"));
      } finally {
        button.disabled = false;
      }
    });
  });

  Hooks.on("createChatMessage", async (message) => {
    // Detect determination usage via structured flags (STA v2.5.0+).
    const staFlags = message.flags?.sta;
    if (staFlags?.usingDetermination !== true) return;

    // Feature toggle: disable automatic Determination scanning/prompting unless enabled.
    try {
      const enabled = Boolean(
        game.settings.get(
          MODULE_ID,
          AUTO_CALLBACK_ON_DETERMINATION_ROLL_SETTING,
        ),
      );
      if (!enabled) return;
    } catch (_) {
      // If settings are unavailable for some reason, fail closed.
      return;
    }

    if (!game.user.isGM) return;

    // Skip callback auto-prompt when no mission is active.
    if (!hasActiveMission()) return;

    const authorId = message.author?.id ?? message.user?.id;
    if (!authorId) return;

    const targetUser = game.users.get(authorId);
    if (!targetUser || !targetUser.active) return;

    // Spend 1 determination automatically when a roll uses Determination.
    // Prefer the message speaker actor; fall back to the user's assigned character.
    try {
      const speakerActorId = message.speaker?.actor;
      const actor = speakerActorId
        ? game.actors?.get?.(speakerActorId)
        : targetUser.character;
      if (actor) await spendDetermination(actor);
    } catch (err) {
      console.warn(
        "sta-officers-log | Failed to spend determination for roll",
        err,
      );
    }

    // Avoid double prompt for same mission.
    // (The core callback flow also checks this, but this prevents the whole prompt code from running at every message.)
    // eslint-disable-next-line no-undef
    if (game.staofficerslog?.hasUsedCallbackThisMission?.(targetUser.id)) {
      return;
    }

    await sendCallbackPromptToUser(targetUser, {
      reason: "Determination used in STA roll",
      messageId: message.id,
    });
  });
}
