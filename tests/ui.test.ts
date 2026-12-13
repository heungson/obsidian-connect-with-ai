import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { resolve } from "node:path";
import { build } from "esbuild";
import { Window } from "happy-dom";
let host: any;
const hostPromise = build({
  entryPoints: ["tests/ui-entry.ts"],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
  alias: { obsidian: resolve("tests/obsidian-mock.ts") },
}).then(
  (bundle) =>
    import(
      "data:text/javascript;base64," +
        Buffer.from(bundle.outputFiles[0].text).toString("base64")
    ),
);
function setupDOM() {
  const window = new Window({ url: "https://obsidian.test" });
  for (const key of [
    "window",
    "document",
    "HTMLElement",
    "HTMLInputElement",
    "HTMLSelectElement",
    "MouseEvent",
    "KeyboardEvent",
    "Event",
    "navigator",
  ])
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: (window as any)[key],
    });
  Object.defineProperty(globalThis, "activeDocument", {
    configurable: true,
    get: () => window.document,
  });
  const proto = window.HTMLElement.prototype as any;
  proto.createEl = function (tag: string, options: any = {}) {
    const el = this.ownerDocument.createElement(tag);
    if (options.text != null) el.textContent = options.text;
    if (options.cls) el.className = options.cls;
    for (const [key, value] of Object.entries(options.attr ?? {}))
      el.setAttribute(key, String(value));
    for (const key of ["type", "value", "placeholder"])
      if (options[key] != null) el[key] = options[key];
    this.append(el);
    return el;
  };
  proto.createDiv = function (options: any) {
    return this.createEl("div", options);
  };
  proto.createSpan = function (options: any) {
    return this.createEl("span", options);
  };
  proto.empty = function () {
    this.replaceChildren();
  };
  proto.setText = function (text: string) {
    this.textContent = text;
  };
  proto.addClass = function (cls: string) {
    this.classList.add(cls);
  };
  return window;
}
class FakeClient extends EventEmitter {
  ready = true;
  calls: { method: string; params: any }[] = [];
  responses: any[] = [];
  rejected: any[] = [];
  handler: (m: string, p: any) => any = () => undefined;
  async connect() {}
  disconnect() {
    this.ready = false;
    this.emit("disconnected", new Error("closed"));
  }
  async request(method: string, params: any = {}) {
    this.calls.push({ method, params });
    const custom = await this.handler(method, params);
    if (custom !== undefined) return custom;
    if (method === "model/list")
      return {
        data: [
          {
            model: "gpt-6.1-sol",
            displayName: "GPT-6.1 Sol",
            isDefault: true,
            supportedReasoningEfforts: [{ reasoningEffort: "high" }],
            defaultReasoningEffort: "high",
            inputModalities: ["text", "image"],
          },
        ],
      };
    if (method === "account/read")
      return { account: { type: "chatgpt", email: "person@example.test" } };
    if (method === "thread/start")
      return { thread: { id: "thread-1", name: null } };
    if (method === "thread/resume")
      return {
        thread: {
          id: params.threadId,
          name: "Saved conversation",
          turns: [],
          historyMode: "legacy",
        },
      };
    if (method === "thread/list") return { data: [], nextCursor: null };
    if (method === "turn/start") return { turn: { id: "turn-1" } };
    return {};
  }
  respond(id: any, result: any) {
    this.responses.push({ id, result });
  }
  rejectRequest(id: any, message: any) {
    this.rejected.push({ id, message });
  }
}
const flush = () => new Promise((r) => setTimeout(r, 90));
async function harness(settings: any = {}) {
  host = await hostPromise;
  setupDOM();
  const files = new Map<string, any>();
  const created: any[] = [];
  const app: any = {
    savedSettings: settings,
    vault: {
      adapter: new host.FileSystemAdapter("/vault"),
      getFiles: () => [...files.values()],
      getAbstractFileByPath: (p: string) => files.get(p),
      read: async (f: any) => f.text,
      createFolder: async (p: string) => files.set(p, { path: p }),
      create: async (p: string, text: string) => {
        const f = new host.TFile(p, text);
        files.set(p, f);
        created.push(f);
        return f;
      },
    },
    workspace: {
      getActiveFile: () => null,
      getActiveViewOfType: () => null,
      activeEditor: null,
      on: (name: string, callback: Function) => {
        const ref = { name, callback };
        ((app as any).workspaceEvents ??= []).push(ref);
        return ref;
      },
      offref: (ref: any) => {
        (app as any).workspaceEvents = (
          (app as any).workspaceEvents ?? []
        ).filter((item: any) => item !== ref);
      },
      getLeavesOfType: () => [],
      getLeaf: () => ({ openFile: async () => {} }),
    },
  };
  const plugin = new host.CodexPlugin(app);
  await plugin.onload();
  const client = new FakeClient();
  plugin.client = client;
  const leaf = { app };
  const view = plugin.views.get("obsidian-codex-chat")(leaf);
  await view.onOpen();
  return { app, plugin, client, view, created, files };
}
function click(text: string, root: ParentNode = document) {
  const button = [...root.querySelectorAll("button")].find(
    (b) => b.textContent === text || b.getAttribute("aria-label") === text,
  ) as HTMLButtonElement | undefined;
  assert.ok(button, `Missing button ${text}`);
  button.click();
}
function event(client: FakeClient, method: string, params: any) {
  client.emit("notification", method, { threadId: "thread-1", ...params });
}
test("Claude images are read through the vault and reject files outside it", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  const root = resolve("test-vault");
  h.app.vault.adapter = new host.FileSystemAdapter(root);
  const image = new host.TFile("images/photo.png");
  h.files.set(image.path, image);
  h.app.vault.readBinary = async (file: unknown) => {
    assert.equal(file, image);
    return Uint8Array.from([1, 2, 3]).buffer;
  };
  assert.deepEqual(
    await host.readVaultImage(h.app, resolve(root, "images/photo.png")),
    Uint8Array.from([1, 2, 3]),
  );
  await assert.rejects(
    host.readVaultImage(h.app, resolve(root, "../outside.png")),
    /inside the current vault/,
  );
  await assert.rejects(
    host.readVaultImage(h.app, resolve(root, "images/missing.png")),
    /Choose an image/,
  );
  image.stat.size = 11 * 1024 * 1024;
  await assert.rejects(
    host.readVaultImage(h.app, resolve(root, "images/photo.png")),
    /10 MiB/,
  );
});
test("pasted clipboard images are saved in the vault and sent as image input", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  h.plugin.settings.model = "gpt-6.1-sol";
  let savedBytes: number[] = [];
  h.app.fileManager = {
    getAvailablePathForAttachment: async (name: string) =>
      `attachments/${name}`,
  };
  h.app.vault.createBinary = async (path: string, data: ArrayBuffer) => {
    savedBytes = Array.from(new Uint8Array(data));
    const file = new host.TFile(path);
    h.files.set(path, file);
    return file;
  };
  const input = document.querySelector<HTMLTextAreaElement>("textarea")!;
  const paste = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(paste, "clipboardData", {
    value: {
      items: [
        {
          kind: "file",
          type: "image/png",
          getAsFile: () => ({
            type: "image/png",
            size: 3,
            arrayBuffer: async () => Uint8Array.from([1, 2, 3]).buffer,
          }),
        },
      ],
      getData: () => "Describe this",
    },
  });
  input.dispatchEvent(paste);
  assert.equal(paste.defaultPrevented, true);
  await flush();
  assert.deepEqual(savedBytes, [1, 2, 3]);
  assert.match(
    document.querySelector(".codex-attachment")!.textContent!,
    /Pasted image.*\.png.*image/,
  );
  assert.equal(input.value, "Describe this");
  click("Send");
  await flush();
  const call = h.client.calls.find((c) => c.method === "turn/start")!;
  assert.equal(call.params.input[1].type, "localImage");
  assert.match(call.params.input[1].path, /attachments\/Pasted image.*\.png$/);
});
test("image paste rejects unsupported or oversized images without saving them", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  h.plugin.settings.model = "gpt-6.1-sol";
  let writes = 0;
  h.app.fileManager = { getAvailablePathForAttachment: async () => "x.png" };
  h.app.vault.createBinary = async () => {
    writes++;
  };
  const input = document.querySelector<HTMLTextAreaElement>("textarea")!;
  for (const file of [
    { type: "image/tiff", size: 1 },
    { type: "image/png", size: 11 * 1024 * 1024 },
  ]) {
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", {
      value: {
        items: [{ kind: "file", type: file.type, getAsFile: () => file }],
        getData: () => "",
      },
    });
    input.dispatchEvent(paste);
    await flush();
  }
  assert.equal(writes, 0);
  assert.equal(document.querySelectorAll(".codex-attachment").length, 0);
});
test("consecutive tool calls and reasoning share a collapsed activity group", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  h.view.putItem({ id: "a", type: "agentMessage", text: "Looking into it." });
  h.view.putItem({ id: "w", type: "webSearch", query: "market" });
  h.view.putItem({ id: "r", type: "reasoning", summary: ["Check sources"] });
  h.view.putItem({
    id: "c",
    type: "commandExecution",
    command: "ls",
    aggregatedOutput: "files",
  });
  await flush();
  const group = document.querySelector<HTMLDetailsElement>(".codex-activity")!;
  assert.equal(group.open, false);
  assert.equal(
    group.querySelector(":scope > summary")!.textContent,
    "Worked · 3 steps",
  );
  const summaries = [...group.querySelectorAll(".codex-item summary")].map(
    (s) => s.textContent,
  );
  assert.deepEqual(summaries, ["Web Search", "Ran ls"]);
  assert.equal(group.querySelector(".codex-reasoning details"), null);
  assert.match(
    group.querySelector(".codex-reasoning")!.textContent!,
    /Check sources/,
  );
  const commands = group.querySelector<HTMLDetailsElement>(
    ".codex-command-group",
  )!;
  assert.equal(commands.open, false);
  assert.match(group.textContent!, /market/);
  group.open = true;
  h.view.putItem({
    id: "c",
    type: "commandExecution",
    aggregatedOutput: "updated",
  });
  await flush();
  assert.equal(group.open, true);
  assert.equal(
    group.querySelector(":scope > summary")!.textContent,
    "Worked · 3 steps",
  );
  assert.match(group.textContent!, /updated/);
  h.view.putItem({ id: "b", type: "agentMessage", text: "Done." });
  h.view.putItem({ id: "w2", type: "webSearch", query: "other" });
  assert.equal(document.querySelectorAll(".codex-activity").length, 2);
});
test("consecutive commands are grouped and retain their output when expanded", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  h.view.putItem({ id: "r", type: "reasoning", summary: ["Checking files"] });
  h.view.putItem({
    id: "c1",
    type: "commandExecution",
    command: "first",
    aggregatedOutput: "one",
  });
  h.view.putItem({
    id: "c2",
    type: "commandExecution",
    command: "second",
    aggregatedOutput: "two",
  });
  await flush();
  const activity =
    document.querySelector<HTMLDetailsElement>(".codex-activity")!;
  activity.open = true;
  const commands = activity.querySelector<HTMLDetailsElement>(
    ".codex-command-group",
  )!;
  assert.equal(
    commands.querySelector(":scope > summary")!.textContent,
    "Ran commands",
  );
  assert.equal(commands.open, false);
  assert.equal(commands.querySelectorAll(".codex-commandExecution").length, 2);
  commands.open = true;
  const first = commands.querySelector<HTMLDetailsElement>(
    ".codex-commandExecution details",
  )!;
  assert.equal(first.open, false);
  first.open = true;
  assert.match(first.textContent!, /one/);
  h.view.putItem({
    id: "c1",
    type: "commandExecution",
    aggregatedOutput: "new output",
  });
  await flush();
  assert.equal(commands.open, true);
  assert.equal(first.open, true);
  assert.match(first.textContent!, /new output/);
});
test("commentary and tools fold together while the final answer stays visible", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  h.view.threadId = "thread-1";
  event(h.client, "turn/started", { turn: { id: "turn-1" } });
  h.view.putItem({ id: "comment", type: "agentMessage", text: "Checking" });
  h.view.putItem({
    id: "comment",
    type: "agentMessage",
    phase: "commentary",
    text: "Checking",
  });
  h.view.putItem({ id: "tool", type: "commandExecution", command: "status" });
  h.view.putItem({
    id: "final",
    type: "agentMessage",
    phase: "final_answer",
    text: "Finished",
  });
  event(h.client, "turn/completed", {
    turn: { id: "turn-1", durationMs: 44000, status: "completed" },
  });
  await flush();
  const group = document.querySelector<HTMLDetailsElement>(".codex-activity")!;
  assert.equal(group.open, false);
  assert.equal(
    group.querySelector(":scope > summary")!.textContent,
    "Worked for 44s",
  );
  assert.match(group.textContent!, /Checking/);
  assert.match(group.textContent!, /status/);
  assert.doesNotMatch(group.textContent!, /Finished/);
  assert.match(group.nextElementSibling!.textContent!, /Finished/);
});
test("selected agent response text can be added to the composer as context", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  h.view.putItem({
    id: "answer",
    type: "agentMessage",
    text: "First part. Selected excerpt. Last part.",
  });
  await flush();
  const node = document.querySelector(
    ".codex-agentMessage .codex-message div",
  )!.firstChild!;
  const range = document.createRange();
  range.setStart(node, 12);
  range.setEnd(node, 28);
  range.getBoundingClientRect = () =>
    ({ left: 100, top: 100, width: 100 }) as DOMRect;
  document.getSelection()!.removeAllRanges();
  document.getSelection()!.addRange(range);
  document.dispatchEvent(new Event("selectionchange"));
  const action = document.querySelector<HTMLButtonElement>(
    ".codex-response-selection-action",
  )!;
  assert.equal(action.hidden, false);
  action.click();
  assert.equal(action.hidden, true);
  assert.equal(
    document.querySelector(".codex-excerpt-preview pre")!.textContent,
    "Selected excerpt",
  );
  assert.match(
    document.querySelector(".codex-selection-attachment")!.textContent!,
    /Agent response/,
  );
  document.getSelection()!.removeAllRanges();
  document.dispatchEvent(new Event("selectionchange"));
  assert.equal(action.hidden, true);
});
test("Ctrl+Enter sends the composer message, while Enter remains available for a newline", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  const input = document.querySelector<HTMLTextAreaElement>(".codex-input")!;
  input.value = "Shortcut message";
  const plain = new KeyboardEvent("keydown", {
    key: "Enter",
    bubbles: true,
    cancelable: true,
  });
  input.dispatchEvent(plain);
  assert.equal(plain.defaultPrevented, false);
  assert.equal(
    h.client.calls.some((call) => call.method === "turn/start"),
    false,
  );
  let bubbled = false;
  document.addEventListener(
    "keydown",
    () => {
      bubbled = true;
    },
    { once: true },
  );
  const shortcut = new KeyboardEvent("keydown", {
    key: "Enter",
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  input.dispatchEvent(shortcut);
  await flush();
  assert.equal(shortcut.defaultPrevented, true);
  assert.equal(bubbled, false);
  const call = h.client.calls.find((item) => item.method === "turn/start");
  assert.ok(call);
  assert.match(call.params.input[0].text, /Shortcut message/);
});
test("Ctrl+Enter during IME composition sends the final composed text once", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  const input = document.querySelector<HTMLTextAreaElement>(".codex-input")!;
  input.value = "한";
  input.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Process",
      code: "Enter",
      ctrlKey: true,
      isComposing: true,
      bubbles: true,
      cancelable: true,
    }),
  );
  assert.equal(
    h.client.calls.some((call) => call.method === "turn/start"),
    false,
  );
  input.dispatchEvent(new Event("compositionend"));
  input.value = "한국어";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await flush();
  const turns = h.client.calls.filter((call) => call.method === "turn/start");
  assert.equal(turns.length, 1);
  assert.match(turns[0].params.input[0].text, /한국어/);
});
test("plugin migrates synced foreign paths before client creation and saves local edits without overwriting the other OS", async (t) => {
  const foreign =
    process.platform === "win32"
      ? {
          executable: "/Users/other/bin/codex",
          claudeExecutable: "/Users/other/bin/claude",
          cwd: "/Users/other/vault",
        }
      : {
          executable: "C:\\tools\\codex.exe",
          claudeExecutable: "C:\\tools\\claude.exe",
          cwd: "C:\\vault",
        };
  const foreignPlatform = process.platform === "win32" ? "darwin" : "win32";
  const h = await harness(foreign);
  t.after(() => h.view.onClose());
  assert.equal(h.plugin.settings.executable, "");
  assert.equal(h.plugin.settings.claudeExecutable, "");
  assert.equal(h.plugin.cwd(), "/vault");
  assert.deepEqual(h.app.savedSettings.platformPaths[foreignPlatform], foreign);
  h.plugin.settings.executable = process.execPath;
  await h.plugin.save();
  assert.equal(
    h.app.savedSettings.platformPaths[process.platform].executable,
    process.execPath,
  );
  assert.deepEqual(h.app.savedSettings.platformPaths[foreignPlatform], foreign);
});
for (const previousId of ["codex-agent-chat", "obsidian-codex"]) {
  test(`copies settings from ${previousId} only when the new plugin has no saved settings`, async () => {
    host = await hostPromise;
    setupDOM();
    const original = JSON.stringify({ model: "saved-model", effort: "high" });
    const app: any = {
      vault: {
        configDir: ".obsidian",
        adapter: {
          exists: async (path: string) =>
            path === `.obsidian/plugins/${previousId}/data.json` ||
            path === ".obsidian/plugins/obsidian-codex/data.json",
          read: async (path: string) => {
            assert.equal(path, `.obsidian/plugins/${previousId}/data.json`);
            return original;
          },
        },
      },
      workspace: { on: () => ({}), offref: () => {} },
    };
    const plugin = new host.CodexPlugin(app);
    plugin.manifest = { id: "connect-with-ai" };
    plugin.loadData = async () => null;
    await plugin.onload();
    assert.equal(plugin.settings.model, "saved-model");
    assert.equal(app.savedSettings.model, "saved-model");

    app.vault.adapter.exists = async () => assert.fail("Checked legacy settings again");
    const reopened = new host.CodexPlugin(app);
    reopened.manifest = plugin.manifest;
    reopened.loadData = async () => app.savedSettings;
    await reopened.onload();
    assert.equal(reopened.settings.model, "saved-model");
  });
}
test("compact pickers retain choices, dismiss with keyboard/outside focus, and close while busy", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  const model = document.querySelector<HTMLButtonElement>(
    ".codex-model-trigger",
  )!;
  const mode = document.querySelector<HTMLButtonElement>(
    ".codex-mode-trigger",
  )!;
  assert.equal(document.querySelectorAll(".codex-options select").length, 0);
  model.click();
  assert.equal(model.getAttribute("aria-expanded"), "true");
  assert.equal(document.activeElement, document.querySelector(".codex-power-model"));
  document.activeElement!.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
  );
  assert.equal(document.querySelector(".codex-composer-popover"), null);
  assert.equal(document.activeElement, model);
  mode.click();
  assert.equal(document.querySelector(".codex-mode-options"), null);
  document.querySelector<HTMLTextAreaElement>("textarea")!.focus();
  assert.equal(document.querySelector(".codex-composer-popover"), null);
  click("Attach context");
  click("Plan mode");
  await flush();
  assert.equal(h.app.savedSettings.plan, true);
  assert.equal(mode.textContent, "Read-only");
  const exit = document.querySelector<HTMLButtonElement>(".codex-plan-chip")!;
  assert.equal(exit.hidden, false);
  assert.match(document.querySelector("textarea")!.placeholder, /Plan/);
  assert.equal(document.querySelector(".codex-composer-popover"), null);
  exit.click();
  await flush();
  assert.equal(h.app.savedSettings.plan, false);
  assert.equal(exit.hidden, true);
  assert.equal(h.plugin.settings.access, "read-only");
  model.click();
  document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  assert.equal(model.getAttribute("aria-expanded"), "false");
  model.click();
  await h.view.ensureThread();
  event(h.client, "turn/started", {
    turn: { id: "busy", status: "inProgress" },
  });
  assert.equal(document.querySelector(".codex-composer-popover"), null);
  assert.equal(model.disabled, true);
  event(h.client, "turn/completed", {
    turn: { id: "busy", status: "completed" },
  });
  assert.equal(model.disabled, false);
});
test("Plan mode in Add keeps the draft, applies to the next turn and locks during work", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  const input = document.querySelector("textarea")!;
  input.value = "Plan this";
  click("Attach context");
  click("Plan mode");
  assert.equal(input.value, "Plan this");
  click("Send");
  await flush();
  const call = h.client.calls.find((c) => c.method === "turn/start")!;
  assert.equal(call.params.collaborationMode.mode, "plan");
  assert.equal(call.params.sandboxPolicy.type, "readOnly");
  assert.equal(document.querySelector<HTMLButtonElement>(".codex-plan-chip")!.disabled, true);
});
test("Approve for me persists and routes Codex threads and turns to automatic review", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  const trigger = document.querySelector<HTMLButtonElement>(".codex-mode-trigger")!;
  trigger.click();
  click("Approve for me");
  await flush();
  assert.equal(h.app.savedSettings.access, "auto-review");
  assert.match(trigger.textContent!, /Approve for me/);
  assert.equal(
    document.querySelector('.codex-access-options [aria-pressed="true"]')?.getAttribute("aria-label"),
    "Approve for me",
  );
  document.querySelector("textarea")!.value = "Review notes";
  click("Send");
  await flush();
  for (const method of ["thread/start", "turn/start"]) {
    const params = h.client.calls.find((call) => call.method === method)!.params;
    assert.equal(params.approvalsReviewer, "auto_review");
    assert.equal(params.approvalPolicy, "on-request");
  }
  const reopened = await harness(h.app.savedSettings);
  t.after(() => reopened.view.onClose());
  assert.equal(reopened.plugin.settings.access, "auto-review");
  document.querySelector<HTMLButtonElement>(".codex-mode-trigger")!.click();
  click("Ask for approval");
  assert.equal(reopened.plugin.settings.access, "agent");
});
test("Claude rejects Codex-only automatic review settings", async (t) => {
  const h = await harness({ provider: "claude", access: "auto-review" });
  t.after(() => h.view.onClose());
  assert.equal(h.plugin.settings.access, "read-only");
  document.querySelector<HTMLButtonElement>(".codex-mode-trigger")!.click();
  assert.equal(document.querySelector('[aria-label="Approve for me"]'), null);
  click("Manual approvals");
  assert.equal(h.plugin.settings.access, "agent");
});
test("compact permissions require confirmation and reject a stale confirmation during work", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  const openConfirmation = () => {
    document.querySelector<HTMLButtonElement>(".codex-mode-trigger")!.click();
    click("Full access");
  };
  openConfirmation();
  assert.equal(h.plugin.settings.access, "read-only");
  click("Keep current permissions");
  assert.equal(h.plugin.settings.access, "read-only");
  openConfirmation();
  await h.view.ensureThread();
  event(h.client, "turn/started", {
    turn: { id: "busy", status: "inProgress" },
  });
  click("Enable full access");
  await flush();
  assert.equal(h.plugin.settings.access, "read-only");
  click("Keep current permissions");
});
test("view sends note snapshot with explicit read-only/plan policies; completion before response leaves Send enabled", async (t) => {
  const h = await harness({ plan: true });
  t.after(() => h.view.onClose());
  h.view.attach({ label: "Note.md", text: "ORBIT-731" });
  h.client.handler = (method, params) => {
    if (method === "turn/start") {
      event(h.client, "item/started", {
        item: { id: "u1", type: "userMessage", content: params.input },
      });
      event(h.client, "item/completed", {
        item: { id: "a1", type: "agentMessage", text: "ORBIT-731" },
      });
      event(h.client, "turn/completed", {
        turn: { id: "turn-1", status: "completed" },
      });
      return { turn: { id: "turn-1" } };
    }
  };
  const input = document.querySelector("textarea")!;
  input.value = "Find the reference";
  click("Send");
  await flush();
  const call = h.client.calls.find((c) => c.method === "turn/start")!;
  assert.deepEqual(call.params.sandboxPolicy, {
    type: "readOnly",
    networkAccess: false,
  });
  assert.equal(call.params.approvalsReviewer, "user");
  assert.equal(call.params.collaborationMode.mode, "plan");
  assert.match(call.params.input[0].text, /ORBIT-731/);
  assert.equal(
    (
      document.querySelector(
        ".codex-send-row button:last-child",
      ) as HTMLButtonElement
    ).disabled,
    false,
  );
  assert.equal(input.value, "");
  assert.match(
    document.querySelector(".codex-header strong")!.textContent!,
    /Find the reference/,
  );
  assert.equal(
    document.querySelector(".codex-userMessage .codex-message>div")!
      .textContent,
    "Find the reference",
  );
  assert.equal(
    document.querySelector(".codex-userMessage details")!.hasAttribute("open"),
    false,
  );
});
test("composer switches between send, stop, and steering during a turn", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  await h.view.ensureThread();
  const stop = document.querySelector<HTMLButtonElement>(".codex-stop-icon")!;
  const send = document.querySelector<HTMLButtonElement>(".codex-send-icon")!;
  const input = document.querySelector<HTMLTextAreaElement>("textarea")!;
  assert.equal(stop.hidden, true);
  assert.equal(send.hidden, false);
  event(h.client, "turn/started", { turn: { id: "turn-1" } });
  assert.equal(stop.hidden, false);
  assert.equal(stop.disabled, false);
  assert.equal(send.hidden, true);
  stop.click();
  await flush();
  assert.deepEqual(
    h.client.calls.find((c) => c.method === "turn/interrupt")?.params,
    { threadId: "thread-1", turnId: "turn-1" },
  );
  input.value = "Follow up";
  input.dispatchEvent(new Event("input"));
  assert.equal(stop.hidden, true);
  assert.equal(send.hidden, false);
  assert.equal(send.getAttribute("aria-label"), "Steer");
  send.click();
  await flush();
  assert.ok(h.client.calls.some((c) => c.method === "turn/steer"));
  assert.equal(stop.hidden, false);
  event(h.client, "turn/completed", {
    turn: { id: "turn-1", status: "completed" },
  });
  assert.equal(stop.hidden, true);
  assert.equal(send.hidden, false);
  assert.equal(send.getAttribute("aria-label"), "Send");
});
test("attaching the open note keeps the draft and does not send it", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  h.app.workspace.getActiveFile = () => new host.TFile("Example.md", "Notes");
  const input = document.querySelector<HTMLTextAreaElement>(".codex-input")!;
  input.value = "My draft";
  click("Attach current note");
  await flush();
  assert.match(document.querySelector(".codex-chip")!.textContent!, /Example.md/);
  assert.equal(input.value, "My draft");
  assert.equal(document.activeElement, input);
  assert.ok(!h.client.calls.some((call) => call.method === "turn/start"));
});

test("history searches working folder and resumes selected paginated conversation", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  h.client.handler = (method) => {
    if (method === "thread/list")
      return {
        data: [{ id: "history-1", name: "History test", updatedAt: 1 }],
        nextCursor: null,
      };
    if (method === "thread/resume")
      return {
        thread: {
          id: "history-1",
          name: "History test",
          historyMode: "paginated",
          turns: [],
        },
      };
    if (method === "thread/turns/list")
      return {
        data: [
          {
            id: "old-turn",
            status: "completed",
            items: [
              { id: "answer", type: "agentMessage", text: "Restored answer" },
            ],
          },
        ],
        nextCursor: "older",
      };
  };
  click("Conversation history");
  await flush();
  assert.equal(
    h.client.calls.find((c) => c.method === "thread/list")!.params.cwd,
    "/vault",
  );
  assert.equal(document.activeElement, document.querySelector(".modal input[type=search]"));
  click("History test", document.querySelector(".modal")!);
  await flush();
  assert.equal(h.plugin.settings.lastThreadId, "history-1");
  assert.match(
    document.querySelector(".codex-transcript")!.textContent!,
    /Restored answer/,
  );
  assert.ok(
    [...document.querySelectorAll("button")].some(
      (b) => b.textContent === "Load earlier messages",
    ),
  );
  assert.equal(document.querySelector(".modal"), null);
});
test("full-history export reads additional pages and saves Markdown through vault API", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  h.client.handler = (method, params) => {
    if (method === "thread/resume")
      return {
        thread: {
          id: "history-1",
          name: "Export test",
          historyMode: "paginated",
          turns: [],
        },
      };
    if (method === "thread/turns/list") {
      if (params.limit === 30)
        return {
          data: [
            {
              id: "t2",
              items: [
                { id: "a2", type: "agentMessage", text: "Recent answer" },
              ],
            },
          ],
          nextCursor: "older",
        };
      return params.cursor
        ? {
            data: [
              {
                id: "t1",
                items: [
                  { id: "a1", type: "agentMessage", text: "Earlier answer" },
                ],
              },
            ],
            nextCursor: null,
          }
        : {
            data: [
              {
                id: "t2",
                items: [
                  { id: "a2", type: "agentMessage", text: "Recent answer" },
                ],
              },
            ],
            nextCursor: "older",
          };
    }
  };
  await h.view.resume("history-1");
  click("Conversation actions");
  click("Export conversation to note");
  await flush();
  assert.equal(h.created.length, 1);
  assert.match(h.created[0].path, /^Codex conversations\/Export test/);
  assert.match(h.created[0].text, /Earlier answer/);
  assert.match(h.created[0].text, /Recent answer/);
  assert.ok(
    h.created[0].text.indexOf("Earlier answer") <
      h.created[0].text.indexOf("Recent answer"),
  );
});
test("inline approval denies once; resolved requests do not send duplicate denial; unrelated thread rejected", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  await h.view.ensureThread();
  h.client.emit("request", {
    id: 12,
    method: "item/commandExecution/requestApproval",
    params: { threadId: "thread-1", command: "echo safe" },
  });
  await flush();
  assert.equal(document.querySelector(".modal"), null);
  assert.match(
    document.querySelector(".codex-view .codex-request-card")!.textContent!,
    /echo safe/,
  );
  click("Deny");
  assert.deepEqual(h.client.responses, [
    { id: 12, result: { decision: "decline" } },
  ]);
  h.client.emit("request", {
    id: 13,
    method: "item/fileChange/requestApproval",
    params: { threadId: "thread-1" },
  });
  h.client.emit("request", {
    id: 33,
    method: "item/commandExecution/requestApproval",
    params: { threadId: "thread-1", command: "echo next" },
  });
  await flush();
  assert.equal(document.querySelectorAll(".codex-request-card").length, 1);
  event(h.client, "serverRequest/resolved", { requestId: 13 });
  assert.match(
    document.querySelector(".codex-request-card")!.textContent!,
    /echo next/,
  );
  assert.equal(h.client.responses.length, 1);
  h.client.emit("request", {
    id: 14,
    method: "item/permissions/requestApproval",
    params: { threadId: "another-thread", permissions: {} },
  });
  assert.equal(h.client.rejected[0].id, 14);
  await h.view.onClose();
  assert.equal(document.querySelector(".codex-request-card"), null);
  assert.deepEqual(h.client.responses.at(-1), {
    id: 33,
    result: { decision: "decline" },
  });
});
test("Codex approvals show the proposed patch or the shell command they actually authorize", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  await h.view.ensureThread();
  event(h.client, "item/started", {
    threadId: "thread-1",
    item: {
      id: "note-patch",
      type: "fileChange",
      status: "inProgress",
      changes: [
        {
          path: "/vault/FDE.md",
          diff: "-Before\n+After",
          kind: { type: "update" },
        },
      ],
    },
  });
  h.client.emit("request", {
    id: 31,
    method: "item/fileChange/requestApproval",
    params: { threadId: "thread-1", itemId: "note-patch" },
  });
  await flush();
  let modal = document.querySelector(".codex-request-card")!;
  assert.match(modal.textContent!, /Review Codex file changes/);
  assert.equal(
    modal.querySelector("details[open] summary")?.textContent,
    "/vault/FDE.md",
  );
  assert.equal(
    modal.querySelector("details[open] pre")?.textContent,
    "-Before\n+After",
  );
  click("Allow changes once");
  assert.deepEqual(h.client.responses.at(-1), {
    id: 31,
    result: { decision: "accept" },
  });

  const command = "powershell -Command @'\nNote contents\n'@";
  h.client.emit("request", {
    id: 32,
    method: "item/commandExecution/requestApproval",
    params: {
      threadId: "thread-1",
      command,
      cwd: "/vault",
      reason: "Save the note",
    },
  });
  await flush();
  modal = document.querySelector(".codex-request-card")!;
  assert.match(modal.textContent!, /Allow Codex to run a command\?/);
  assert.match(modal.textContent!, /Working directory: \/vault/);
  assert.equal(modal.querySelector(".codex-request-reason")?.textContent, "Save the note");
  assert.equal(modal.querySelector(".codex-request-command")?.textContent, command);
  assert.doesNotMatch(modal.textContent!, /threadId/);
  click("Details", modal);
  const raw = document.querySelector(".modal .codex-inspect")!.textContent!;
  assert.equal(JSON.parse(raw).command, command);
  assert.equal(h.client.responses.some((r: { id: unknown }) => r.id === 32), false);
  document.querySelector(".modal")!.remove();
  click("Run command once");
  assert.deepEqual(h.client.responses.at(-1), {
    id: 32,
    result: { decision: "accept" },
  });
});
test("structured user input submits selected answer; permission grant is scoped to turn", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  await h.view.ensureThread();
  h.client.emit("request", {
    id: 15,
    method: "item/tool/requestUserInput",
    params: {
      threadId: "thread-1",
      questions: [
        {
          id: "q1",
          header: "Scope",
          question: "Which scope?",
          isOther: false,
          isSecret: false,
          options: [{ label: "Note", description: "One note" }],
        },
      ],
    },
  });
  await flush();
  const select = document.querySelector(".codex-request-card select") as HTMLSelectElement;
  assert.equal(select.getAttribute("aria-label"), "Which scope?");
  click("Submit answers");
  assert.equal(document.activeElement, select);
  assert.equal(h.client.responses.length, 0);
  select.value = "Note";
  click("Submit answers");
  assert.deepEqual(h.client.responses[0], {
    id: 15,
    result: { answers: { q1: { answers: ["Note"] } } },
  });
  h.client.emit("request", {
    id: 16,
    method: "item/permissions/requestApproval",
    params: {
      threadId: "thread-1",
      permissions: { network: { enabled: true }, fileSystem: null },
    },
  });
  await flush();
  click("Grant for this turn");
  assert.deepEqual(h.client.responses[1], {
    id: 16,
    result: { permissions: { network: { enabled: true } }, scope: "turn" },
  });
});
test("review reapplies newly selected read-only policy before starting reviewer", async (t) => {
  const h = await harness({ access: "full-access" });
  t.after(() => h.view.onClose());
  await h.view.ensureThread();
  h.plugin.settings.access = "read-only";
  h.client.handler = (method) =>
    method === "review/start" ? { turn: { id: "review-turn" } } : undefined;
  click("Conversation actions");
  click("Review uncommitted Git changes");
  await flush();
  const resume = h.client.calls.find((c) => c.method === "thread/resume")!;
  assert.equal(resume.params.sandbox, "read-only");
  assert.equal(resume.params.approvalPolicy, "on-request");
  assert.ok(
    h.client.calls.findIndex((c) => c.method === "thread/resume") <
      h.client.calls.findIndex((c) => c.method === "review/start"),
  );
});

test("real CLI review lifecycle with differing response and runtime IDs unlocks all controls on canonical completion", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  await h.view.ensureThread();
  h.client.handler = (method) =>
    method === "review/start"
      ? { turn: { id: "review-operation", status: "inProgress" } }
      : undefined;
  h.view.runAction("review");
  await flush();
  event(h.client, "turn/started", {
    turn: { id: "runtime-turn", status: "inProgress" },
  });
  assert.equal(
    (
      document.querySelector(
        ".codex-send-row button:last-child",
      ) as HTMLButtonElement
    ).getAttribute("aria-label"),
    "Steer",
  );
  event(h.client, "item/completed", {
    turnId: "review-operation",
    item: {
      id: "finding",
      type: "agentMessage",
      text: "The sum function subtracts.",
    },
  });
  event(h.client, "turn/completed", {
    turn: { id: "review-operation", status: "completed" },
  });
  await flush();
  for (const select of document.querySelectorAll(".codex-options button"))
    assert.equal((select as HTMLButtonElement).disabled, false);
  const buttons = Array.from(
    document.querySelectorAll(".codex-send-row button"),
  ) as HTMLButtonElement[];
  assert.equal(buttons[0].disabled, true);
  assert.equal(buttons[1].getAttribute("aria-label"), "Send");
  assert.equal(buttons[1].disabled, false);
  assert.equal(
    document.querySelector(".codex-status")?.textContent,
    "Turn completed",
  );
  assert.match(
    document.querySelector(".codex-transcript")!.textContent!,
    /sum function subtracts/,
  );
});
test("authoritative idle clears stale review busy state before completion notification", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  await h.view.ensureThread();
  h.client.handler = (method) =>
    method === "review/start"
      ? { turn: { id: "review-operation" } }
      : undefined;
  h.view.runAction("review");
  await flush();
  event(h.client, "turn/started", {
    turn: { id: "runtime-turn", status: "inProgress" },
  });
  event(h.client, "thread/status/changed", { status: { type: "idle" } });
  assert.equal(
    (
      document.querySelector(
        ".codex-send-row button:last-child",
      ) as HTMLButtonElement
    ).getAttribute("aria-label"),
    "Send",
  );
  event(h.client, "turn/completed", {
    turn: { id: "review-operation", status: "completed" },
  });
  assert.equal(
    (document.querySelector(".codex-options button") as HTMLButtonElement)
      .disabled,
    false,
  );
});

test("provider switch locks rapid switching and sending, clears context, and restores separate preferences and sessions", async (t) => {
  const h = await harness({
    model: "gpt-6.1-sol",
    effort: "high",
    lastThreadId: "codex-session",
    providerStates: {
      claude: {
        model: "default",
        effort: "low",
        access: "read-only",
        plan: false,
        lastThreadId: "claude-session",
      },
    },
  });
  t.after(() => h.view.onClose());
  const claude = new FakeClient();
  claude.handler = (method, params) => {
    if (method === "model/list")
      return {
        data: [
          {
            model: "default",
            displayName: "Claude default",
            isDefault: true,
            supportedReasoningEfforts: [
              { reasoningEffort: "low" },
              { reasoningEffort: "high" },
            ],
            defaultReasoningEffort: "high",
            inputModalities: ["text", "image"],
          },
        ],
      };
    if (method === "thread/resume")
      return {
        thread: {
          id: params.threadId,
          name: "Claude restored",
          historyMode: "legacy",
          turns: [],
        },
      };
  };
  h.plugin.createClient = () =>
    h.plugin.settings.provider === "claude" ? claude : h.client;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const save = h.plugin.save.bind(h.plugin);
  h.plugin.save = async () => {
    await gate;
    await save();
  };
  h.view.attach({ label: "Codex-only.md", text: "Old context" });
  const switching = h.view.changeProvider("claude");
  await new Promise((resolve) => setImmediate(resolve));
  const input = document.querySelector("textarea")!;
  input.value = "Do not send during switching";
  await h.view.send();
  await h.view.changeProvider("codex");
  assert.equal(h.plugin.settings.provider, "claude");
  assert.equal(
    claude.calls.some((c) => c.method === "turn/start"),
    false,
  );
  assert.equal(
    (
      document.querySelector(
        ".codex-send-row button:last-child",
      ) as HTMLButtonElement
    ).disabled,
    true,
  );
  release();
  await switching;
  assert.equal(h.plugin.settings.model, "default");
  assert.equal(h.plugin.settings.effort, "low");
  assert.equal(h.plugin.settings.lastThreadId, "claude-session");
  assert.equal(input.value, "");
  assert.equal(document.querySelector(".codex-attachments")!.textContent, "");
  assert.match(input.placeholder, /Claude Code/);
  assert.equal(
    (
      document.querySelector(
        ".codex-send-row button:last-child",
      ) as HTMLButtonElement
    ).disabled,
    false,
  );
  await h.view.changeProvider("codex");
  assert.equal(h.plugin.settings.model, "gpt-6.1-sol");
  assert.equal(h.plugin.settings.effort, "high");
  assert.equal(h.plugin.settings.lastThreadId, "codex-session");
  assert.equal(h.plugin.client, h.client);
});
test("Claude approval shows provider/file target and multi-select question returns all selected labels", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  await h.view.ensureThread();
  h.client.emit("request", {
    id: 21,
    method: "claude/tool/requestApproval",
    params: {
      threadId: "thread-1",
      providerLabel: "Claude Code",
      tool: "Edit",
      input: {
        file_path: "/vault/A.md",
        old_string: "Before",
        new_string: "After",
      },
    },
  });
  await flush();
  assert.match(
    document.querySelector(".codex-request-card")!.textContent!,
    /Review Claude Code file changes/,
  );
  assert.match(
    document.querySelector(".codex-request-card")!.textContent!,
    /File: \/vault\/A.md/,
  );
  assert.deepEqual(
    Array.from(
      document.querySelectorAll(".codex-request-card details[open] pre"),
      (el) => el.textContent,
    ),
    ["Before", "After"],
  );
  click("Deny");
  h.client.emit("request", {
    id: 22,
    method: "item/tool/requestUserInput",
    params: {
      threadId: "thread-1",
      providerLabel: "Claude Code",
      questions: [
        {
          id: "q",
          header: "Files",
          question: "Which files?",
          multiSelect: true,
          isOther: false,
          options: [
            { label: "A", description: "first" },
            { label: "B", description: "second" },
          ],
        },
      ],
    },
  });
  await flush();
  const select = document.querySelector(".codex-request-card select") as HTMLSelectElement;
  assert.equal(select.multiple, true);
  select.options[0].selected = true;
  select.options[1].selected = true;
  click("Submit answers");
  assert.deepEqual(h.client.responses.at(-1), {
    id: 22,
    result: { answers: { q: { answers: ["A", "B"] } } },
  });
});

function noteSelectionFixture(h: any, rendered = false) {
  const root = document.body.appendChild(document.createElement("section"));
  root.innerHTML =
    '<div class="markdown-source-view"><div class="cm-content" tabindex="0"><p>ASTER-592 belongs to Mira.</p><div class="cm-html-embed"><blockquote>VIOLET-627 belongs to Jun.</blockquote></div></div></div>';
  const note = new host.MarkdownView();
  note.contentEl = root;
  note.file = new host.TFile("Selection verification.md");
  note.editor = {
    getSelection: () => "",
    getValue: () => "NEVER ATTACH THE WHOLE NOTE",
    getCursor: () => ({ line: 0, ch: 0 }),
  };
  note.getMode = () => "source";
  h.app.workspace.getLeavesOfType = (type: string) =>
    type === "markdown" ? [{ view: note }] : [];
  h.app.workspace.getActiveViewOfType = (type: any) =>
    type === host.MarkdownView ? note : null;
  h.app.workspace.getActiveFile = () => note.file;
  h.app.workspace.activeEditor = note;
  const node = root.querySelector(rendered ? "blockquote" : "p")!.firstChild!;
  const range = document.createRange();
  range.setStart(node, 0);
  range.setEnd(node, rendered ? 10 : 9);
  document.getSelection()!.removeAllRanges();
  document.getSelection()!.addRange(range);
  document.dispatchEvent(new Event("selectionchange"));
  return { root, note, node };
}
test("rendered selection offers a direct action and inspectable exact preview; outgoing payload contains only selected passage", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  noteSelectionFixture(h, true);
  const direct = document.querySelector(
    ".codex-selection-action",
  ) as HTMLButtonElement;
  assert.equal(direct.hidden, false);
  direct.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  (document.querySelector("textarea") as HTMLTextAreaElement).focus();
  document.getSelection()!.removeAllRanges();
  document.dispatchEvent(new Event("selectionchange"));
  direct.click();
  const preview = document.querySelector(".codex-excerpt-preview")!;
  assert.match(preview.textContent!, /VIOLET-627/);
  assert.equal(preview.querySelector("pre")!.textContent, "VIOLET-627");
  assert.match(
    document.querySelector(".codex-selection-attachment")!.textContent!,
    /Selection verification.md/,
  );
  (document.querySelector("textarea") as HTMLTextAreaElement).value =
    "Identify this code";
  click("Send");
  await flush();
  const input = h.client.calls.find((c) => c.method === "turn/start")!.params
    .input[0].text;
  assert.match(input, /VIOLET-627/);
  assert.doesNotMatch(input, /ASTER-592|Mira|Jun|NEVER ATTACH/);
});
test("+ menu retains only its current pointerdown selection despite UI focus collapse", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  noteSelectionFixture(h);
  const plus = document.querySelector(
    'button[aria-label="Attach context"]',
  ) as HTMLButtonElement;
  plus.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  (document.querySelector("textarea") as HTMLTextAreaElement).focus();
  document.getSelection()!.removeAllRanges();
  document.dispatchEvent(new Event("selectionchange"));
  plus.click();
  click("Selection", document.querySelector(".codex-add-menu")!);
  assert.equal(
    document.querySelector(".codex-excerpt-preview pre")!.textContent,
    "ASTER-592",
  );
});
test("a removed Codex executable reconnects and resumes before sending once", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  await h.view.resume("thread-1");
  h.client.calls.length = 0;
  Object.assign(h.client, { executableRemoved: true });
  h.client.connect = async () => {
    assert.equal(h.client.ready, false);
    h.client.ready = true;
  };
  document.querySelector("textarea")!.value = "Continue";
  await h.view.send();
  assert.deepEqual(h.client.calls.map((c) => c.method), ["thread/resume", "turn/start"]);
  assert.equal(h.client.calls[1].params.threadId, "thread-1");
});
test("copy retrieves the selected reply's current Markdown", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  const copied: string[] = [];
  navigator.clipboard.writeText = async (text) => { copied.push(text); };
  h.view.putItem({ type: "agentMessage", id: "a", text: "partial" });
  h.view.putItem({ type: "agentMessage", id: "a", text: "**한글**" });
  h.view.putItem({ type: "agentMessage", id: "b", text: "later" });
  await flush();
  assert.equal(document.querySelectorAll(".codex-copy-response").length, 2);
  click("Copy response");
  await flush();
  assert.deepEqual(copied, ["**한글**"]);
});
test("dollar picker includes standalone local commands without a slash button", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  assert.equal(document.querySelector('button[aria-label="Chat commands"]'), null);
  const input = document.querySelector("textarea")!;
  input.focus();
  input.value = "$hist";
  input.setSelectionRange(5, 5);
  input.dispatchEvent(new Event("input"));
  await flush();
  assert.equal(document.querySelector(".codex-skill-name")?.textContent, "/history");
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
  assert.equal(input.value, "/history ");
});
test("dollar skill autocomplete filters discovered Codex skills and inserts the provider syntax", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  h.client.handler = (method) =>
    method === "skills/list"
      ? {
          data: [
            {
              skills: [
                { name: "alpha", description: "First", enabled: true },
                { name: "beta", description: "Second", enabled: true },
                { name: "disabled", enabled: false },
              ],
            },
          ],
        }
      : undefined;
  const input = document.querySelector("textarea") as HTMLTextAreaElement;
  input.focus();
  input.value = "Please $be";
  input.setSelectionRange(input.value.length, input.value.length);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await flush();
  assert.equal(document.querySelectorAll(".codex-skill-option").length, 1);
  assert.match(
    document.querySelector(".codex-skill-option")!.textContent!,
    /beta/,
  );
  input.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    }),
  );
  assert.equal(input.value, "Please $beta ");
  assert.equal(
    (document.querySelector(".codex-skill-menu") as HTMLElement).hidden,
    true,
  );
  assert.equal(
    h.client.calls.filter((c) => c.method === "turn/start").length,
    0,
  );
});
test("palette captures source label before asynchronous chat opening and remains available for note DOM selection while chat is focused", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  const { note } = noteSelectionFixture(h);
  (document.querySelector("textarea") as HTMLTextAreaElement).focus();
  const command = h.plugin.commands.find((c: any) => c.id === "send-selection");
  assert.equal(command.checkCallback(true), true);
  h.plugin.open = async () => {
    h.app.workspace.getActiveFile = () => new host.TFile("Unrelated.md");
    return h.view;
  };
  command.checkCallback(false);
  await flush();
  assert.match(
    document.querySelector(".codex-selection-attachment")!.textContent!,
    /Selection verification.md/,
  );
  assert.doesNotMatch(
    document.querySelector(".codex-selection-attachment")!.textContent!,
    /Unrelated/,
  );
  assert.equal(
    document.querySelector(".codex-excerpt-preview pre")!.textContent,
    "ASTER-592",
  );
  document.getSelection()!.removeAllRanges();
  document.dispatchEvent(new Event("selectionchange"));
  h.app.workspace.getActiveViewOfType = () => null;
  assert.equal(command.checkCallback(true), false);
  assert.equal(
    (document.querySelector(".codex-selection-action") as HTMLButtonElement)
      .hidden,
    true,
  );
  note.file = new host.TFile("Other.md");
});
test("editor context menu preserves explicit source selection and original label through async chat opening", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  const { note, root } = noteSelectionFixture(h);
  document.getSelection()!.removeAllRanges();
  note.editor = {
    getSelection: () => "Exact editor excerpt",
    getCursor: (side: string) =>
      side === "from" ? { line: 3, ch: 0 } : { line: 3, ch: 20 },
    getRange: () => "Exact editor excerpt",
  };
  const handler = h.app.workspaceEvents.find(
    (r: any) => r.name === "editor-menu",
  ).callback;
  const menu = new host.Menu();
  handler(menu, note.editor, note);
  h.plugin.open = async () => {
    h.app.workspace.getActiveFile = () => new host.TFile("Wrong.md");
    return h.view;
  };
  menu.showAtMouseEvent();
  click("Attach selection to chat", document.querySelector(".test-menu")!);
  await flush();
  assert.equal(
    document.querySelector(".codex-excerpt-preview pre")!.textContent,
    "Exact editor excerpt",
  );
  assert.match(
    document.querySelector(".codex-selection-attachment")!.textContent!,
    /Selection verification.md · L4/,
  );
  root
    .querySelector(".cm-content")!
    .dispatchEvent(new Event("pointerdown", { bubbles: true }));
});

test("attaching a captured selection survives editor blur and note re-render while chat opens", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  const { root, note } = noteSelectionFixture(h);
  const command = h.plugin.commands.find((c: any) => c.id === "send-selection");
  h.plugin.open = async () => {
    document.getSelection()!.removeAllRanges();
    root.querySelector(".cm-content")!.replaceChildren();
    note.file = new host.TFile("Different.md");
    document.dispatchEvent(new Event("selectionchange"));
    return h.view;
  };
  assert.equal(command.checkCallback(false), true);
  await flush();
  assert.equal(
    document.querySelector(".codex-excerpt-preview pre")!.textContent,
    "ASTER-592",
  );
  assert.match(
    document.querySelector(".codex-selection-attachment")!.textContent!,
    /Selection verification.md/,
  );
});

test("model picker uses actual model rows and an effort slider, preserves selection, handles keyboard navigation and unsupported effort fallback", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  h.view.models = [
    {
      model: "gpt-6.1-sol",
      displayName: "GPT-6.1 Sol",
      description: "Actual provider description",
      supportedReasoningEfforts: [
        { reasoningEffort: "low" },
        { reasoningEffort: "high" },
      ],
      defaultReasoningEffort: "high",
    },
    {
      model: "small-model",
      displayName: "Smaller model",
      supportedReasoningEfforts: [
        { reasoningEffort: "low" },
        { reasoningEffort: "medium" },
      ],
      defaultReasoningEffort: "medium",
    },
    {
      model: "seven-efforts",
      displayName:
        "Long model name that should remain fully accessible while its visible text can ellipsize",
      supportedReasoningEfforts: [
        "none",
        "minimal",
        "low",
        "medium",
        "high",
        "xhigh",
        "ultra",
      ].map((reasoningEffort) => ({ reasoningEffort })),
      defaultReasoningEffort: "high",
    },
  ];
  h.view.buildOptions();
  const trigger = document.querySelector(
    ".codex-model-trigger",
  ) as HTMLButtonElement;
  assert.ok(trigger.title);
  trigger.click();
  const popup = document.querySelector(".codex-model-picker")!;
  assert.equal(popup.querySelectorAll("select").length, 0);
  assert.equal(popup.querySelector(".codex-picker-title"), null);
  assert.equal(trigger.hasAttribute("title"), false);
  assert.equal(popup.querySelector(".codex-power-name")!.textContent, "High");
  popup.querySelector<HTMLButtonElement>(".codex-power-model")!.click();
  const rows = Array.from(
    popup.querySelectorAll<HTMLButtonElement>('[role="option"]'),
  );
  assert.equal(rows.length, 3);
  assert.equal(document.activeElement, rows[0]);
  assert.equal(
    rows[0].getAttribute("aria-description"),
    "Actual provider description",
  );
  rows[0].dispatchEvent(
    new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
  );
  assert.equal(document.activeElement, rows[1]);
  assert.equal(h.plugin.settings.model, "gpt-6.1-sol");
  rows[1].dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
  );
  await flush();
  assert.equal(h.plugin.settings.model, "small-model");
  assert.equal(h.plugin.settings.effort, "medium");
  assert.equal(rows[1].getAttribute("aria-selected"), "true");
  assert.equal(rows[0].getAttribute("aria-selected"), "false");
  assert.equal(document.querySelector(".codex-model-picker"), popup);
  const slider = popup.querySelector<HTMLInputElement>('input[type="range"]')!;
  assert.equal(slider.getAttribute("aria-valuetext"), "Medium");
  slider.value = "0";
  slider.dispatchEvent(new Event("input"));
  slider.dispatchEvent(new Event("change"));
  assert.equal(h.plugin.settings.effort, "low");
  assert.equal(slider.getAttribute("aria-valuetext"), "Low");
  assert.equal(document.activeElement?.getAttribute("type"), "range");
  popup.querySelector<HTMLButtonElement>(".codex-power-model")!.click();
  rows[2].click();
  await flush();
  assert.equal(h.plugin.settings.model, "seven-efforts");
  const high = popup.querySelector<HTMLInputElement>('input[type="range"]')!;
  assert.equal(high.max, "6");
  assert.equal(popup.querySelectorAll(".codex-effort-ticks span").length, 7);
  high.value = "4";
  high.dispatchEvent(new Event("input"));
  high.dispatchEvent(new Event("change"));
  await flush();
  assert.equal(h.app.savedSettings.effort, "high");
  assert.match(trigger.textContent!, /High/);
  assert.equal(trigger.hasAttribute("title"), false);
  popup
    .querySelector<HTMLInputElement>('input[type="range"]')!
    .dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  assert.equal(document.activeElement, trigger);
  assert.ok(trigger.title);
});
test("unlisted saved model stays checked without invented effort options until explicit selection", async (t) => {
  const h = await harness({ model: "custom-cli-model", effort: "xhigh" });
  t.after(() => h.view.onClose());
  (document.querySelector(".codex-model-trigger") as HTMLButtonElement).click();
  assert.equal(
    document.querySelectorAll('.codex-model-picker input[type="range"]').length,
    0,
  );
  document.querySelector<HTMLButtonElement>(".codex-power-model")!.click();
  const selected = document.querySelector<HTMLButtonElement>(
    '[role="option"][aria-selected="true"]',
  )!;
  assert.equal(selected.dataset.model, "custom-cli-model");
  assert.equal(document.activeElement, selected);
  assert.equal(h.plugin.settings.model, "custom-cli-model");
  assert.equal(h.plugin.settings.effort, "xhigh");
  assert.equal(
    document.querySelectorAll('.codex-model-picker input[type="range"]').length,
    0,
  );
  (
    document.querySelector(
      '[role="option"][data-model="gpt-6.1-sol"]',
    ) as HTMLButtonElement
  ).click();
  await flush();
  assert.equal(h.plugin.settings.model, "gpt-6.1-sol");
  assert.equal(h.plugin.settings.effort, "high");
});
test("provider tabs use manual keyboard activation, lock during switch, reopen with refreshed models and preserve provider preferences", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  const claude = new FakeClient();
  claude.handler = (method) =>
    method === "model/list"
      ? {
          data: [
            {
              model: "default",
              displayName: "Claude current default",
              isDefault: true,
              supportedReasoningEfforts: [
                { reasoningEffort: "low" },
                { reasoningEffort: "high" },
              ],
              defaultReasoningEffort: "high",
            },
          ],
        }
      : undefined;
  h.plugin.createClient = () =>
    h.plugin.settings.provider === "claude" ? claude : h.client;
  (document.querySelector(".codex-model-trigger") as HTMLButtonElement).click();
  document.querySelector<HTMLButtonElement>(".codex-power-model")!.click();
  const codex = document.querySelector<HTMLButtonElement>(
    '[role="tab"][aria-selected="true"]',
  )!;
  codex.focus();
  codex.dispatchEvent(
    new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
  );
  const next = document.activeElement as HTMLButtonElement;
  assert.equal(next.textContent, "Claude");
  assert.equal(h.plugin.settings.provider, "codex");
  next.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
  );
  assert.equal(
    (document.querySelector(".codex-model-trigger") as HTMLButtonElement)
      .disabled,
    true,
  );
  await flush();
  assert.equal(h.plugin.settings.provider, "claude");
  document.querySelector<HTMLButtonElement>(".codex-power-model")!.click();
  assert.equal(
    document.querySelector('[role="tab"][aria-selected="true"]')!.textContent,
    "Claude",
  );
  assert.equal(document.activeElement?.getAttribute("data-model"), "default");
  assert.equal(h.plugin.settings.model, "default");
  assert.equal(
    document.querySelectorAll(".codex-model-picker select").length,
    0,
  );
  assert.equal(h.plugin.settings.providerStates.codex.model, "gpt-6.1-sol");
});
test("slow provider switch never reopens picker over an intervening action, and detached model rows cannot change busy settings", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  const claude = new FakeClient();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  claude.connect = async () => {
    await gate;
  };
  h.plugin.createClient = () => claude;
  (document.querySelector(".codex-model-trigger") as HTMLButtonElement).click();
  document.querySelector<HTMLButtonElement>(".codex-power-model")!.click();
  const stale = document.querySelector<HTMLButtonElement>('[role="option"]')!;
  document.querySelectorAll<HTMLButtonElement>('[role="tab"]')[1].click();
  await new Promise((resolve) => setImmediate(resolve));
  stale.click();
  assert.equal(h.plugin.settings.model, "");
  document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  release();
  await flush();
  assert.equal(h.plugin.settings.provider, "claude");
  assert.equal(document.querySelector(".codex-model-picker"), null);
});
test("failed provider connection does not reopen a model picker and fallback uses only actually supported effort", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  h.view.models = [
    {
      model: "restricted",
      displayName: "Restricted",
      supportedReasoningEfforts: [{ reasoningEffort: "low" }],
      defaultReasoningEffort: "unsupported",
    },
  ];
  h.view.buildOptions();
  (document.querySelector(".codex-model-trigger") as HTMLButtonElement).click();
  document.querySelector<HTMLButtonElement>(".codex-power-model")!.click();
  (
    document.querySelector(
      '[role="option"][data-model="restricted"]',
    ) as HTMLButtonElement
  ).click();
  assert.equal(h.plugin.settings.effort, "low");
  const claude = new FakeClient();
  claude.connect = async () => {
    claude.ready = false;
    throw new Error("CLI unavailable");
  };
  h.plugin.createClient = () => claude;
  document.querySelector<HTMLButtonElement>(".codex-power-model")!.click();
  document.querySelectorAll<HTMLButtonElement>('[role="tab"]')[1].click();
  await flush();
  assert.equal(document.querySelector(".codex-model-picker"), null);
  assert.match(
    document.querySelector(".codex-status")!.textContent!,
    /CLI unavailable/,
  );
  const button = document.querySelector<HTMLButtonElement>(".codex-model-trigger")!;
  assert.equal(button.textContent, "Claude Code");
  button.click();
  assert.equal(document.querySelector<HTMLElement>(".codex-provider-tabs")!.hidden, false);
  assert.equal(document.querySelector<HTMLElement>(".codex-power-panel")!.hidden, true);
});

test("model changes remeasure picker height and preserve the anchor when effort controls appear or disappear", async (t) => {
  const h = await harness();
  t.after(() => h.view.onClose());
  h.view.models = [
    {
      model: "gpt-6.1-sol",
      displayName: "Many efforts",
      supportedReasoningEfforts: [
        "none",
        "minimal",
        "low",
        "medium",
        "high",
        "xhigh",
        "ultra",
      ].map((reasoningEffort) => ({ reasoningEffort })),
      defaultReasoningEffort: "high",
    },
    {
      model: "without-effort",
      displayName: "No reported effort",
      supportedReasoningEfforts: [],
    },
  ];
  h.view.buildOptions();
  const trigger = document.querySelector<HTMLButtonElement>(
    ".codex-model-trigger",
  )!;
  trigger.getBoundingClientRect = () => ({
    top: 600,
    bottom: 626,
    left: 20,
    right: 200,
    width: 180,
    height: 26,
    x: 20,
    y: 600,
    toJSON() {},
  });
  trigger.click();
  const popup = document.querySelector<HTMLElement>(".codex-model-picker")!;
  popup.querySelector<HTMLButtonElement>(".codex-power-model")!.click();
  Object.defineProperty(popup, "scrollHeight", {
    configurable: true,
    get: () => (popup.querySelectorAll('input[type="range"]').length ? 300 : 180),
  });
  const many = popup.querySelector<HTMLButtonElement>(
    '[data-model="gpt-6.1-sol"]',
  )!;
  const none = popup.querySelector<HTMLButtonElement>(
    '[data-model="without-effort"]',
  )!;
  many.click();
  assert.equal(popup.style.top, "294px");
  assert.equal(document.activeElement?.getAttribute("type"), "range");
  popup.querySelector<HTMLButtonElement>(".codex-power-model")!.click();
  none.click();
  assert.equal(popup.style.top, "414px");
  assert.equal(
    document.activeElement,
    popup.querySelector(".codex-power-model"),
  );
  popup.querySelector<HTMLButtonElement>(".codex-power-model")!.click();
  many.click();
  assert.equal(popup.style.top, "294px");
  assert.equal(document.querySelector(".codex-model-picker"), popup);
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
});
