const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.join(__dirname, "..");
const strings = JSON.parse(fs.readFileSync(path.join(root, "lang", "en.json")));
const localize = (key) => key.split(".").reduce((value, part) => value?.[part], strings) ?? key;
const escapeHTML = (value) => String(value).replace(/[&<>"']/g, (char) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);

async function setup() {
  const hooks = {};
  const messages = [];
  const prompts = [];
  const warnings = [];
  const user = { id: "player", name: "Player <one>", active: true };
  const gm = { id: "gm", isGM: true };
  const users = [user, gm, { id: "gm2", isGM: true }];
  users.get = (id) => users.find((entry) => entry.id === id);
  const items = new Map([
    ["value", { name: "Truth & duty", type: "value", img: 'icons/value & "duty".webp' }],
    ["current", { name: "Current log" }],
    ["previous", { name: "Earlier <mission>" }],
  ]);
  const actor = {
    uuid: "Actor.test",
    name: "Officer",
    type: "character",
    items,
    testUserPermission: () => true,
  };
  const state = { mission: "Current mission", logId: "current", used: false };
  const context = vm.createContext({
    console,
    game: {
      user: gm,
      users,
      settings: { get: () => state.mission },
    },
    ui: { notifications: { warn: (message) => warnings.push(message), error: (message) => warnings.push(message) } },
    Hooks: { on: (name, callback) => { hooks[name] = callback; } },
    ChatMessage: { create: async (data) => { messages.push(data); } },
    fromUuid: async () => actor,
  });
  const dependencies = {
    "./gmFlow.js": { sendCallbackPromptToUser: async (...args) => { prompts.push(args); }, spendDetermination: async () => {} },
    "../core/constants.js": { MODULE_ID: "sta-officers-log" },
    "../missions/mission.js": {
      AUTO_CALLBACK_ON_DETERMINATION_ROLL_SETTING: "auto",
      getCurrentMissionLogIdForUser: () => state.logId,
      hasActiveMission: () => Boolean(state.mission),
      hasUsedCallbackThisMission: () => state.used,
    },
    "../core/utils.js": { escapeHTML },
    "../core/i18n.js": { t: localize },
    "../values/values.js": {
      getValueIconPathForValueId: () => "icons/fallback.webp",
    },
    "../directives/directives.js": {
      isDirectiveValueId: (id) => id?.startsWith("directive:"),
      getDirectiveTextForValueId: () => "Directive text",
      directiveIconPath: () => "icons/directive.webp",
    },
  };
  const source = fs.readFileSync(path.join(root, "scripts", "callback", "chatMessage.js"), "utf8");
  const module = new vm.SourceTextModule(source, { context });
  await module.link((specifier) => {
    const exports = dependencies[specifier];
    assert.ok(exports, `Unexpected import: ${specifier}`);
    return new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
    }, { context });
  });
  await module.evaluate();
  module.namespace.installCreateChatMessageHook();
  const choice = {
    actor, targetUser: user, missionLogId: "current", missionTitle: state.mission,
    valueId: "value", valueState: "challenged", action: "yes", logId: "previous",
    eligibleMissionNames: ["Earlier <mission>", "Another & mission"],
  };
  return { module: module.namespace, hooks, messages, prompts, warnings, user, state, choice };
}

test("selected callback is whispered to GMs with escaped choice details", async () => {
  const env = await setup();
  await env.module.postCallbackChoice(env.choice);
  const message = env.messages[0];
  assert.deepEqual(Array.from(message.whisper), ["gm", "gm2"]);
  for (const expected of ["Player &lt;one&gt;", "Truth &amp; duty", "challenged", "Current mission", "Earlier &lt;mission&gt;"]) {
    assert.ok(message.content.includes(expected), expected);
  }
  assert.ok(message.content.includes("Player &lt;one&gt; made a Callback"));
  assert.ok(message.content.includes("<strong>Current mission &gt; Earlier &lt;mission&gt;</strong>"));
  assert.ok(message.content.includes('src="icons/value &amp; &quot;duty&quot;.webp" alt=""'));
  assert.ok(message.content.includes("<strong>Truth &amp; duty</strong> challenged"));
  assert.ok(message.content.includes("sta-utils-chat-card--blue"));
  assert.ok(!message.content.includes("Character:"));
  assert.ok(!message.content.includes("sta-callback-reprompt"));
});

test("directive callbacks use the directive image and label", async () => {
  const env = await setup();
  await env.module.postCallbackChoice({ ...env.choice, valueId: "directive:test", valueState: "negative" });
  const content = env.messages[0].content;
  assert.ok(content.includes('src="icons/directive.webp" alt=""'));
  assert.ok(content.includes("<strong>Directive text</strong> used negatively"));
});

test("positive callbacks describe the value as used positively", async () => {
  const env = await setup();
  await env.module.postCallbackChoice({ ...env.choice, valueState: "positive" });
  assert.ok(env.messages[0].content.includes("<strong>Truth &amp; duty</strong> used positively"));
});

test("skips and timeouts provide a GM retry with original context", async () => {
  const env = await setup();
  for (const action of ["no", "timeout"]) {
    await env.module.postCallbackChoice({ ...env.choice, action });
    const message = env.messages.at(-1);
    assert.ok(message.content.includes(action === "no" ? "Callback skipped" : "Callback prompt timed out"));
    assert.ok(message.content.includes("<p>Player &lt;one&gt; - Officer</p>"));
    assert.ok(message.content.includes('src="icons/value &amp; &quot;duty&quot;.webp" alt=""'));
    assert.ok(message.content.includes("<strong>Truth &amp; duty</strong> (Challenged)"));
    assert.ok(message.content.includes("Eligible missions for callback:"));
    assert.ok(message.content.includes("<ul><li>Earlier &lt;mission&gt;</li><li>Another &amp; mission</li></ul>"));
    assert.ok(message.content.includes("sta-callback-reprompt"));
    let click;
    const button = { dataset: {}, addEventListener: (_event, handler) => { click = handler; } };
    env.hooks.renderChatMessageHTML(
      { getFlag: () => message.flags["sta-officers-log"].callbackChoice },
      { querySelector: () => button },
    );
    await click();
    const [user, options] = env.prompts.at(-1);
    assert.equal(user, env.user);
    assert.equal(options.actorUuid, "Actor.test");
    assert.equal(options.requiredMissionLogId, "current");
    assert.equal(options.requiredMissionTitle, "Current mission");
    assert.equal(options.defaultValueId, "value");
    assert.equal(options.defaultValueState, "challenged");
  }
});

test("retry refuses stale missions, used callbacks, and offline players", async () => {
  const env = await setup();
  await env.module.postCallbackChoice({ ...env.choice, action: "no" });
  const data = env.messages[0].flags["sta-officers-log"].callbackChoice;
  let click;
  const button = { dataset: {}, addEventListener: (_event, handler) => { click = handler; } };
  env.hooks.renderChatMessageHTML({ getFlag: () => data }, { querySelector: () => button });
  env.state.logId = "new-log";
  await click();
  env.state.logId = "current";
  env.state.used = true;
  await click();
  env.state.used = false;
  env.user.active = false;
  await click();
  assert.equal(env.prompts.length, 0);
  assert.equal(env.warnings.length, 3);
  assert.equal(button.disabled, false);
});

test("the actual callback flow reports the response and preserves callback updates", async () => {
  for (const action of ["yes", "no", "timeout"]) {
    const sent = [];
    const updates = [];
    const user = { id: "player", name: "Player", active: true };
    const value = { id: "value", type: "value", name: "Truth" };
    const makeLog = (id) => ({
      id, type: "log", name: id, system: { used: false, valueStates: { value: ["positive"] } },
      getFlag: () => null,
      update: async (data) => updates.push([id, data]),
    });
    const current = makeLog("current");
    const previous = makeLog("previous");
    const otherValue = makeLog("other-value");
    otherValue.system.valueStates = { other: ["positive"] };
    const used = makeLog("used");
    used.system.used = true;
    const items = [value, current, previous, otherValue, used];
    items.get = (id) => items.find((item) => item.id === id);
    const actor = {
      uuid: "Actor.test", type: "character", items,
      testUserPermission: () => true,
    };
    user.character = actor;
    const mission = {
      getCurrentMissionLogIdForUser: () => "current",
      hasActiveMission: () => true,
      hasUsedCallbackThisMission: () => false,
      isLogUsed: (log) => log.system.used,
      setUsedCallbackThisMission: async () => {},
    };
    const dependencies = {
      "../core/constants.js": { MODULE_ID: "sta-officers-log" },
      "../core/i18n.js": { t: localize, tf: localize },
      "../core/socket.js": { getModuleSocket: () => null },
      "../missions/mission.js": mission,
      "../values/values.js": {
        isValueChallenged: () => false,
        getValueIconPathForValueId: () => "",
        getValueItems: () => [value],
        normalizeValueStateArray: (state) => state,
        isValueInvokedState: () => true,
        mergeValueStateArray: (state) => state,
      },
      "../values/trauma/trauma.js": {
        isValueTrauma: () => false, setLogCreatedWithTraumaFlag: async () => {},
      },
      "../core/utils.js": { escapeHTML },
      "../directives/directives.js": {
        directiveIconPath: () => "",
        getDirectiveSnapshotForLog: () => [],
        getDirectiveKeyFromValueId: () => "",
        getDirectiveTextForValueId: () => "",
        getMissionDirectives: () => [],
        isDirectiveValueId: () => false,
        makeDirectiveValueIdFromText: () => "",
      },
      "../arcs/arcChains.js": { getCharacterArcEligibility: () => ({ qualifies: false }) },
      "../log/logMetadata.js": {
        getCompletedArcEndLogIds: () => new Set(),
        getPrimaryValueIdForLog: () => "",
      },
      "../core/determination.js": { gainDetermination: async () => {}, spendDetermination: async () => {} },
      "./chatMessage.js": { postCallbackChoice: async (data) => sent.push(data) },
    };
    const context = vm.createContext({
      console, setTimeout, clearTimeout,
      game: { user, settings: { get: () => "Mission" } },
      ui: { notifications: { info: () => {}, warn: () => {}, error: () => {} } },
      foundry: { utils: { randomID: () => "request" } },
      fromUuid: async () => actor,
    });
    const appModule = new vm.SyntheticModule(["CallbackRequestApp"], function () {
      this.setExport("CallbackRequestApp", class {
        constructor(data) { this.data = data; }
        render() {
          clearTimeout(this._timeoutId);
          previous.name = "renamed after prompt";
          this._resolveCallback({
            action, actorUuid: actor.uuid, valueId: "value",
            valueState: "negative", logId: "previous",
          });
        }
      });

    }, { context });
    await appModule.link(() => {});
    await appModule.evaluate();
    const source = fs.readFileSync(path.join(root, "scripts", "callback", "gmFlow.js"), "utf8");
    const module = new vm.SourceTextModule(source, {
      context, importModuleDynamically: async () => appModule,
    });
    await module.link((specifier) => {
      const exports = dependencies[specifier];
      assert.ok(exports, `Unexpected import: ${specifier}`);
      return new vm.SyntheticModule(Object.keys(exports), function () {
        for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
      }, { context });
    });
    await module.evaluate();
    await module.namespace.sendCallbackPromptToUser(user, {
      actorUuid: actor.uuid, defaultValueId: "value", defaultValueState: "negative",
    });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].action, action);
    assert.equal(sent[0].missionTitle, "Mission");
    assert.equal(sent[0].valueId, "value");
    assert.equal(sent[0].valueState, "negative");
    assert.deepEqual(Array.from(sent[0].eligibleMissionNames), ["previous"]);
    assert.equal(updates.length > 0, action === "yes");
  }
});

test("the player prompt notifies GMs on first render without blocking the dialog", async () => {
  const calls = [];
  const warnings = [];
  const errors = [];
  const users = [{ id: "gm", isGM: true, active: true }];
  const game = { user: { id: "player", isGM: false }, users };
  let socket = { executeForAllGMs: async (...args) => calls.push(args) };
  class Base {
    async _onFirstRender() {}
  }
  const context = vm.createContext({
    console: { error: (...args) => errors.push(args) },
    game,
    ui: { notifications: { warn: (msg) => warnings.push(msg), error: (msg) => warnings.push(msg) } },
    foundry: { applications: { api: {
      ApplicationV2: Base,
      HandlebarsApplicationMixin: (app) => app,
    } } },
  });
  const dependencies = {
    "../core/constants.js": { MODULE_ID: "sta-officers-log" },
    "../core/i18n.js": { t: localize },
    "../core/socket.js": { getModuleSocket: () => socket },
    "./callbackEligibility.js": { isCallbackTargetCompatibleWithValue: () => true },
    "../core/utils.js": { escapeHTML },
  };
  const source = fs.readFileSync(path.join(root, "scripts", "callback", "CallbackRequestApp.js"), "utf8");
  const module = new vm.SourceTextModule(source, { context });
  await module.link((specifier) => {
    const exports = dependencies[specifier];
    assert.ok(exports, `Unexpected import: ${specifier}`);
    return new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
    }, { context });
  });
  await module.evaluate();
  const app = new module.namespace.CallbackRequestApp({});
  await app._onFirstRender({}, {});
  assert.deepEqual(calls, [["notifyCallbackDecision", "player"]]);

  game.user.isGM = true;
  await app._onFirstRender({}, {});
  assert.equal(calls.length, 1);
  game.user.isGM = false;
  users[0].active = false;
  await app._onFirstRender({}, {});
  assert.equal(warnings.at(-1), localize("sta-officers-log.callback.promptNoGM"));
  users[0].active = true;
  socket = null;
  await app._onFirstRender({}, {});
  assert.equal(warnings.at(-1), localize("sta-officers-log.callback.promptNotifyError"));
  assert.equal(errors.length, 1);
});

test("socket forwards retry context and limits decision notifications to GMs", async () => {
  const handlers = {};
  const calls = [];
  const notices = [];
  const player = { id: "player", name: "Player <one>" };
  const game = { user: player, users: { get: (id) => id === player.id ? player : null } };
  const socket = { register: (name, handler) => { handlers[name] = handler; } };
  const context = vm.createContext({
    console, game, ui: { notifications: { info: (message) => notices.push(message) } },
    socketlib: { registerModule: () => socket },
  });
  const dependencies = {
    "./constants.js": ["MODULE_ID"],
    "./i18n.js": ["t", "tf"],
    "../values/values.js": ["setValueChallenged", "mergeValueStateArray", "normalizeValueStateArray", "isValueInvokedState"],
    "../missions/mission.js": ["isLogUsed", "setMissionLogForUser", "setCurrentMissionLogForActor"],
    "./determination.js": ["gainDetermination"],
    "../callback/callbackEligibility.js": ["hasEligibleCallbackTargetForValueId"],
    "../directives/directives.js": ["DIRECTIVE_VALUE_ID_PREFIX", "directiveIconPath", "sanitizeDirectiveText", "setDirectiveChallenged"],
    "./utils.js": ["escapeHTML", "getUserIdForCharacterActor"],
  };
  const flow = new vm.SyntheticModule(["sendCallbackPromptToUser"], function () {
    this.setExport("sendCallbackPromptToUser", async (...args) => calls.push(args));
  }, { context });
  await flow.link(() => {});
  await flow.evaluate();
  const source = fs.readFileSync(path.join(root, "scripts", "core", "socket.js"), "utf8");
  const module = new vm.SourceTextModule(source, {
    context, importModuleDynamically: async () => flow,
  });
  await module.link((specifier) => {
    const names = dependencies[specifier];
    assert.ok(names, `Unexpected import: ${specifier}`);
    return new vm.SyntheticModule(names, function () {
      for (const name of names) {
        const value = name === "MODULE_ID" ? "sta-officers-log"
          : name === "escapeHTML" ? escapeHTML
          : name === "tf" ? (key, data) => localize(key).replace("{player}", data.player)
          : () => {};
        this.setExport(name, value);
      }
    }, { context });
  });
  await module.evaluate();
  module.namespace.initSocket({});
  await handlers.showCallbackPromptToPlayer({
    targetUserId: "player", actorUuid: "Actor.test", requiredMissionLogId: "current",
    requiredMissionTitle: "Mission", defaultValueId: "value", defaultValueState: "challenged",
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], player);
  assert.equal(calls[0][1].actorUuid, "Actor.test");
  assert.equal(calls[0][1].requiredMissionLogId, "current");
  assert.equal(calls[0][1].requiredMissionTitle, "Mission");
  assert.equal(calls[0][1].defaultValueState, "challenged");
  await handlers.showCallbackPromptToPlayer({ targetUserId: "other" });
  assert.equal(calls.length, 1);
  handlers.notifyCallbackDecision("player");
  assert.equal(notices.length, 0);
  game.user = { id: "gm", isGM: true };
  handlers.notifyCallbackDecision("player");
  assert.deepEqual(notices, ["Player &lt;one&gt; is deciding whether to make a callback."]);
});
