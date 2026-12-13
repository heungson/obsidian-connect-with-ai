import {
  App,
  Component,
  FileSystemAdapter,
  FuzzySuggestModal,
  ItemView,
  MarkdownRenderer,
  MarkdownView,
  Menu,
  Modal,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  TFile,
  WorkspaceLeaf,
  normalizePath,
  setIcon,
} from "obsidian";
import { basename, relative, isAbsolute } from "node:path";
import {
  CodexClient,
  findExecutable,
  itemText,
  threadPolicy,
  turnPolicy,
  type AccessMode,
  type Json,
} from "./protocol";
import {
  TurnState,
  buildInput,
  splitUserContext,
  type Attachment,
} from "./session";
import { enumOptions, validateFormValue } from "./forms";
import { ClaudeClient } from "./claude";
import { embeddedClaudeRuntime } from "./embedded-claude";
import {
  loadPlatformPaths,
  rememberPlatformPaths,
  platformName,
  type PlatformPathMap,
} from "./platform-settings";
type Provider = "codex" | "claude";
interface ModelInfo {
  model: string;
  displayName?: string;
  description?: string;
  isDefault?: boolean;
  currentOnly?: boolean;
  inputModalities?: string[];
  defaultReasoningEffort?: string;
  supportedReasoningEfforts?: { reasoningEffort: string }[];
}
interface ChatItem extends Record<string, unknown> {
  id: string;
  type: string;
  text?: string;
  phase?: string;
  command?: string;
  tool?: string;
  aggregatedOutput?: string;
  summary?: string[];
  changes?: Record<string, unknown>[];
}
interface ClientRequest {
  id: string | number;
  method: string;
  params: Record<string, unknown>;
}
function jsonRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function jsonText(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}
export async function readVaultImage(
  app: App,
  path: string,
): Promise<Uint8Array> {
  const adapter = app.vault.adapter;
  if (!(adapter instanceof FileSystemAdapter) || !isAbsolute(path))
    throw new Error("Image attachments require a local vault file.");
  const rel = relative(adapter.getBasePath(), path);
  if (
    !rel ||
    rel === ".." ||
    rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) ||
    isAbsolute(rel)
  )
    throw new Error("Image attachment must be inside the current vault.");
  const file = app.vault.getAbstractFileByPath(normalizePath(rel));
  if (
    !(file instanceof TFile) ||
    !["png", "jpg", "jpeg", "webp", "gif"].includes(
      file.extension.toLowerCase(),
    )
  )
    throw new Error("Choose an image in the current vault.");
  if (file.stat.size > 10 * 1024 * 1024)
    throw new Error("Choose an image smaller than 10 MiB.");
  return new Uint8Array(await app.vault.readBinary(file));
}
function chatItem(value: unknown): ChatItem | null {
  const item = jsonRecord(value);
  if (typeof item.id !== "string" || !item.id || typeof item.type !== "string")
    return null;
  const parsed: ChatItem = { ...item, id: item.id, type: item.type };
  for (const key of [
    "text",
    "phase",
    "command",
    "tool",
    "aggregatedOutput",
  ] as const) {
    if (typeof item[key] !== "string") delete parsed[key];
  }
  if (Array.isArray(item.summary))
    parsed.summary = item.summary.filter(
      (v: unknown): v is string => typeof v === "string",
    );
  else delete parsed.summary;
  if (Array.isArray(item.changes))
    parsed.changes = item.changes.map(jsonRecord);
  else delete parsed.changes;
  return parsed;
}
function parseModels(value: unknown): ModelInfo[] {
  const data = jsonRecord(value).data;
  if (!Array.isArray(data)) return [];
  return data.flatMap((value: unknown) => {
    const model = jsonRecord(value);
    if (typeof model.model !== "string" || !model.model) return [];
    const efforts = Array.isArray(model.supportedReasoningEfforts)
      ? model.supportedReasoningEfforts.flatMap((value: unknown) => {
          const effort = jsonRecord(value).reasoningEffort;
          return typeof effort === "string"
            ? [{ reasoningEffort: effort }]
            : [];
        })
      : [];
    return [
      {
        model: model.model,
        displayName:
          typeof model.displayName === "string" ? model.displayName : undefined,
        description:
          typeof model.description === "string" ? model.description : undefined,
        isDefault: model.isDefault === true,
        inputModalities: Array.isArray(model.inputModalities)
          ? model.inputModalities.filter(
              (v: unknown): v is string => typeof v === "string",
            )
          : undefined,
        defaultReasoningEffort:
          typeof model.defaultReasoningEffort === "string"
            ? model.defaultReasoningEffort
            : undefined,
        supportedReasoningEfforts: efforts,
      },
    ];
  });
}
type ProviderPreferences = Pick<
  Settings,
  "model" | "effort" | "access" | "plan" | "lastThreadId"
>;
import { ComposerPopover } from "./popover";
import {
  captureNoteSelection,
  captureEditorSelection,
  selectionGesture,
  type NoteSelection,
} from "./selection";
const VIEW = "obsidian-codex-chat";
interface Settings {
  platformPaths: PlatformPathMap;
  provider: Provider;
  claudeExecutable: string;
  providerStates: Partial<Record<Provider, ProviderPreferences>>;
  claudeArchived: string[];
  executable: string;
  cwd: string;
  model: string;
  effort: string;
  access: AccessMode;
  plan: boolean;
  lastThreadId: string;
  exportFolder: string;
  maxContextChars: number;
}
const DEFAULTS: Settings = {
  platformPaths: {},
  provider: "codex",
  claudeExecutable: "",
  providerStates: {},
  claudeArchived: [],
  executable: "",
  cwd: "",
  model: "",
  effort: "high",
  access: "read-only",
  plan: false,
  lastThreadId: "",
  exportFolder: "Codex conversations",
  maxContextChars: 60000,
};
function preference(value: unknown, provider: Provider): ProviderPreferences {
  const saved = jsonRecord(value);
  return {
    model: jsonText(saved.model),
    effort: jsonText(saved.effort, DEFAULTS.effort),
    access:
      saved.access === "agent" ||
      saved.access === "full-access" ||
      (provider === "codex" && saved.access === "auto-review")
        ? saved.access
        : "read-only",
    plan: saved.plan === true,
    lastThreadId: jsonText(saved.lastThreadId),
  };
}
function parseSettings(value: unknown): Settings {
  const saved = jsonRecord(value);
  const provider = saved.provider === "claude" ? "claude" : "codex";
  const states = jsonRecord(saved.providerStates);
  const providerStates: Settings["providerStates"] = {};
  for (const provider of ["codex", "claude"] as const)
    if (states[provider] !== undefined)
      providerStates[provider] = preference(states[provider], provider);
  const paths = loadPlatformPaths({
    executable: jsonText(saved.executable),
    claudeExecutable: jsonText(saved.claudeExecutable),
    cwd: jsonText(saved.cwd),
    platformPaths: saved.platformPaths,
  });
  return {
    ...DEFAULTS,
    ...preference(saved, provider),
    ...paths,
    provider,
    providerStates,
    claudeArchived: Array.isArray(saved.claudeArchived)
      ? saved.claudeArchived.filter(
          (value: unknown): value is string => typeof value === "string",
        )
      : [],
    exportFolder: jsonText(saved.exportFolder, DEFAULTS.exportFolder),
    maxContextChars:
      typeof saved.maxContextChars === "number" &&
      Number.isFinite(saved.maxContextChars) &&
      saved.maxContextChars >= 1000 &&
      saved.maxContextChars <= 500000
        ? saved.maxContextChars
        : DEFAULTS.maxContextChars,
  };
}

function button(
  parent: HTMLElement,
  label: string,
  action: () => void,
  title?: string,
) {
  const b = parent.createEl("button", {
    text: label,
    attr: { type: "button", ...(title ? { title } : {}) },
  });
  b.addEventListener("click", action);
  return b;
}
function detail(parent: HTMLElement, title: string, text: string) {
  const d = parent.createEl("details");
  d.createEl("summary", { text: title });
  d.createEl("pre", { text });
  return d;
}
function errorMessage(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}
class InputModal extends Modal {
  constructor(
    app: App,
    private title: string,
    private value: string,
    private accept: (value: string) => void,
  ) {
    super(app);
  }
  onOpen() {
    this.titleEl.setText(this.title);
    const input = this.contentEl.createEl("input", {
      type: "text",
      value: this.value,
      cls: "codex-wide",
    });
    input.setAttribute("aria-label", this.title);
    const submit = () => {
      if (input.value.trim()) {
        this.accept(input.value.trim());
        this.close();
      }
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) submit();
    });
    const actions = this.contentEl.createDiv({ cls: "modal-button-container" });
    button(actions, "Cancel", () => this.close());
    const save = button(actions, "Save", submit);
    save.addClass("mod-cta");
    const validate = () => {
      save.disabled = !input.value.trim();
    };
    input.addEventListener("input", validate);
    validate();
    input.ownerDocument.defaultView?.setTimeout(() => {
      input.focus();
      input.select();
    }, 0);
  }
}
class InfoModal extends Modal {
  constructor(
    app: App,
    private title: string,
    private text: string,
  ) {
    super(app);
  }
  onOpen() {
    this.titleEl.setText(this.title);
    this.contentEl.createEl("pre", {
      text: this.text,
      cls: "codex-inspect",
      attr: { tabindex: "0" },
    });
  }
}
class FilePicker extends FuzzySuggestModal<TFile> {
  constructor(
    app: App,
    private accept: (f: TFile) => void,
  ) {
    super(app);
    this.setPlaceholder("Find a file or image in this vault…");
  }
  getItems() {
    return this.app.vault
      .getFiles()
      .filter((f) =>
        [
          "md",
          "txt",
          "json",
          "yaml",
          "yml",
          "csv",
          "ts",
          "js",
          "css",
          "html",
          "py",
          "rs",
          "toml",
          "png",
          "jpg",
          "jpeg",
          "webp",
          "gif",
        ].includes(f.extension),
      );
  }
  getItemText(f: TFile) {
    return f.path;
  }
  onChooseItem(f: TFile) {
    this.accept(f);
  }
}
/** Each server request has one response. Closing the chat denies it. */
class RequestCard {
  private answered = false;
  private closed = false;
  private submitters: Array<() => void> = [];
  private readonly titleEl: HTMLElement;
  private readonly contentEl: HTMLElement;
  private readonly actionsEl: HTMLElement;
  constructor(
    private app: App,
    private cardEl: HTMLElement,
    public message: ClientRequest,
    private reply: (result: Record<string, unknown>) => void,
    private finished: () => void,
    private item?: ChatItem,
  ) {
    this.titleEl = cardEl.createEl("h3");
    this.contentEl = cardEl.createDiv({ cls: "codex-request-body" });
    this.actionsEl = cardEl.createDiv({ cls: "codex-actions" });
  }
  private respond(result: Record<string, unknown>) {
    if (this.answered) return;
    this.answered = true;
    this.reply(result);
    this.close();
  }
  cancelWithoutResponse() {
    this.answered = true;
    this.close();
  }
  private deny(): Record<string, unknown> {
    const m = this.message.method;
    if (m === "item/tool/requestUserInput") return { answers: {} };
    if (m === "item/permissions/requestApproval")
      return { permissions: {}, scope: "turn" };
    if (m === "mcpServer/elicitation/request")
      return { action: "cancel", content: null, _meta: null };
    return { decision: "decline" };
  }
  render() {
    const message = this.message;
    const method = message.method;
    const p = jsonRecord(message.params);
    if (
      method !== "item/tool/requestUserInput" &&
      method !== "mcpServer/elicitation/request"
    ) {
      this.showApproval(p);
      return;
    }
    const provider = jsonText(p.providerLabel, "Codex");
    this.titleEl.setText(
      method === "item/tool/requestUserInput"
        ? `${provider} needs your input`
        : `${provider} requests approval`,
    );
    this.contentEl.createEl("p", {
      text:
        jsonText(p.reason) ||
        jsonText(p.message) ||
        (method === "item/tool/requestUserInput"
          ? "Answer each question to continue."
          : "Review the requested action before allowing it."),
    });
    if (method === "item/tool/requestUserInput") {
      const answers: Json = {};
      for (const q of Array.isArray(p.questions)
        ? p.questions.map(jsonRecord)
        : []) {
        const options = Array.isArray(q.options)
          ? q.options.map(jsonRecord)
          : [];
        const group = this.contentEl.createDiv({ cls: "codex-question" });
        group.createEl("h3", { text: jsonText(q.header) });
        group.createEl("p", { text: jsonText(q.question) });
        let choice: HTMLSelectElement | undefined;
        if (options.length) {
          choice = group.createEl("select", { cls: "codex-wide" });
          if (q.multiSelect) {
            choice.multiple = true;
            choice.size = Math.min(5, options.length);
            group.createEl("small", {
              text: "Hold Cmd/Ctrl to select multiple answers.",
            });
          } else
            choice.createEl("option", { text: "Choose an answer", value: "" });
          for (const o of options)
            choice.createEl("option", {
              text: `${jsonText(o.label)} — ${jsonText(o.description)}`,
              value: jsonText(o.label),
            });
        }
        const input =
          !choice || q.isOther
            ? group.createEl("input", {
                type: q.isSecret ? "password" : "text",
                cls: "codex-wide",
                placeholder: choice ? "Or type your answer" : "Your answer",
              })
            : undefined;
        const label = jsonText(q.question) || jsonText(q.header);
        choice?.setAttribute("aria-label", label);
        input?.setAttribute("aria-label", choice ? `${label} (other)` : label);
        this.submitters.push(() => {
          const typed = input?.value.trim();
          const values = typed
            ? [typed]
            : q.multiSelect
              ? Array.from(choice?.selectedOptions ?? [])
                  .map((o) => o.value)
                  .filter(Boolean)
              : choice?.value
                ? [choice.value]
                : [];
          if (!values.length) {
            (choice ?? input)?.focus();
            throw new Error(
              `Answer “${jsonText(q.header)}” before submitting.`,
            );
          }
          answers[jsonText(q.id)] = { answers: values };
        });
      }
      button(this.actionsEl, "Submit answers", () => {
        try {
          this.submitters.forEach((f) => f());
          this.respond({ answers });
        } catch (e) {
          new Notice(errorMessage(e));
        }
      }).addClass("mod-cta");
    } else if (method === "mcpServer/elicitation/request") {
      this.contentEl.createEl("p", {
        text: `MCP server: ${jsonText(p.serverName, "unknown")}`,
      });
      if (p.mode === "url") {
        const url = jsonText(p.url);
        this.contentEl.createEl("p", { text: url });
        button(this.contentEl, "Open verification link", () => {
          if (/^https?:\/\//i.test(url)) window.open(url, "_blank", "noopener");
        });
        button(this.contentEl, "I completed verification", () =>
          this.respond({ action: "accept", content: null, _meta: null }),
        );
      } else if (p.mode === "form") {
        const values: Json = {};
        const fields: Array<() => void> = [];
        const requestedSchema = jsonRecord(p.requestedSchema);
        for (const [key, schemaValue] of Object.entries(
          jsonRecord(requestedSchema.properties),
        )) {
          const schema = jsonRecord(schemaValue);
          const row = this.contentEl.createDiv({ cls: "codex-question" });
          row.createEl("label", { text: jsonText(schema.title, key) });
          if (typeof schema.description === "string")
            row.createEl("p", { text: schema.description });
          let input: HTMLInputElement | HTMLSelectElement;
          const choices = enumOptions(schema);
          if (choices) {
            const select = row.createEl("select", { cls: "codex-wide" });
            input = select;
            if (schema.type === "array") {
              select.multiple = true;
              select.size = Math.min(8, Math.max(3, choices.length));
              row.createEl("small", {
                text: "Hold Cmd/Ctrl to select multiple values.",
              });
            } else
              select.createEl("option", {
                text: "Choose an option",
                value: "",
              });
            for (const option of choices) {
              const el = select.createEl("option", {
                text: option.label,
                value: option.value,
              });
              if (
                schema.type === "array" &&
                Array.isArray(schema.default) &&
                schema.default.includes(option.value)
              )
                el.selected = true;
            }
            if (schema.type !== "array" && schema.default !== undefined)
              select.value = String(schema.default);
          } else {
            const field = row.createEl("input", {
              type:
                schema.type === "boolean"
                  ? "checkbox"
                  : schema.type === "number" || schema.type === "integer"
                    ? "number"
                    : schema.format === "email"
                      ? "email"
                      : schema.format === "uri"
                        ? "url"
                        : "text",
              cls: "codex-wide",
            });
            input = field;
            if (schema.type === "boolean")
              field.checked = schema.default === true;
            else if (schema.default !== undefined)
              field.value = String(schema.default);
            if (schema.type === "number") field.step = "any";
          }
          input.setAttribute("aria-label", jsonText(schema.title, key));
          fields.push(() => {
            if (!(input as HTMLInputElement).checkValidity())
              throw new Error(`${key}: enter a valid value`);
            const raw =
              schema.type === "boolean"
                ? (input as HTMLInputElement).checked
                : schema.type === "array"
                  ? Array.from(
                      (input as HTMLSelectElement).selectedOptions,
                    ).map((o) => o.value)
                  : input.value;
            const value = validateFormValue(
              key,
              schema,
              raw,
              Array.isArray(requestedSchema.required) &&
                requestedSchema.required.includes(key),
            );
            if (value !== undefined) values[key] = value;
            else delete values[key];
          });
        }
        button(this.actionsEl, "Submit form", () => {
          try {
            fields.forEach((f) => f());
            this.respond({ action: "accept", content: values, _meta: null });
          } catch (e) {
            new Notice(errorMessage(e));
          }
        });
      } else
        this.contentEl.createEl("p", {
          text: "This verification format is not supported. Cancel and complete it in Codex CLI.",
        });
      detail(this.contentEl, "Request details", JSON.stringify(p, null, 2));
    }
    button(this.actionsEl, "Cancel", () => this.respond(this.deny()));
  }
  private showApproval(p: Record<string, unknown>) {
    const method = this.message.method;
    const provider = jsonText(p.providerLabel, "Codex");
    const tool = jsonText(p.tool);
    const input = jsonRecord(p.input);
    const patch = method === "item/fileChange/requestApproval";
    const claudeEdit =
      method === "claude/tool/requestApproval" &&
      ["Edit", "MultiEdit", "Write"].includes(tool);
    const command = jsonText(p.command) || jsonText(this.item?.command);
    const network = jsonRecord(p.networkApprovalContext);
    const grant = method === "item/permissions/requestApproval";
    const reason = jsonText(p.reason) || jsonText(p.message);
    const permissions: Record<string, unknown> = {};
    let title = `${provider} requests approval`;
    let allow = "Allow once";

    if (reason)
      this.contentEl.createEl("p", { cls: "codex-request-reason", text: reason });
    if (patch || claudeEdit) {
      title = `Review ${provider} file changes`;
      allow = "Allow changes once";
      this.showFileChanges(patch, tool, input);
    } else if (p.networkApprovalContext != null) {
      title = `Allow ${provider} network access?`;
      allow = "Allow network access once";
      const host = jsonText(network.host, "Unknown host");
      const protocol = jsonText(network.protocol);
      this.contentEl.createEl("p", {
        text: protocol ? `${host} (${protocol})` : host,
      });
    } else if (grant) {
      title = `Grant ${provider} additional permissions?`;
      allow = "Grant for this turn";
      const requested = jsonRecord(p.permissions);
      for (const key of ["network", "fileSystem"])
        if (requested[key] != null) permissions[key] = requested[key];
      this.contentEl.createEl("p", {
        text: "These permissions apply to actions during this turn.",
      });
      this.contentEl.createEl("pre", {
        cls: "codex-inspect",
        text: JSON.stringify(permissions, null, 2),
      });
    } else if (method === "item/commandExecution/requestApproval" || command) {
      title = `Allow ${provider} to run a command?`;
      allow = "Run command once";
      const cwd = jsonText(p.cwd) || jsonText(this.item?.cwd);
      if (cwd)
        this.contentEl.createEl("p", {
          cls: "codex-request-cwd",
          text: `Working directory: ${cwd}`,
        });
      if (p.additionalPermissions != null)
        detail(
          this.contentEl,
          "Additional permissions for this command",
          JSON.stringify(p.additionalPermissions, null, 2),
        ).open = true;
      if (command) {
        this.contentEl.createEl("pre", {
          cls: "codex-request-command",
          text: command,
          attr: { "aria-label": "Command to run" },
        });
      } else {
        this.contentEl.createEl("p", { text: "Command preview unavailable." });
      }
    } else {
      if (tool) this.contentEl.createEl("p", { text: `Tool: ${tool}` });
      if (typeof input.file_path === "string")
        this.contentEl.createEl("p", { text: `File: ${input.file_path}` });
    }
    this.titleEl.setText(title);
    const icon = this.titleEl.createSpan();
    icon.setAttribute("aria-hidden", "true");
    setIcon(icon, "shield");
    button(this.actionsEl, "Details", () =>
      new InfoModal(this.app, "Full request", JSON.stringify(p, null, 2)).open(),
    ).addClass("codex-request-details");
    button(this.actionsEl, "Deny", () => this.respond(this.deny()));
    button(this.actionsEl, allow, () =>
      this.respond(
        grant ? { permissions, scope: "turn" } : { decision: "accept" },
      ),
    ).addClass("mod-cta");
  }
  private showFileChanges(
    patch: boolean,
    tool: string,
    input: Record<string, unknown>,
  ) {
    const previews = this.contentEl.createDiv();
    if (patch) {
      const changes =
        this.item?.type === "fileChange" ? this.item.changes : undefined;
      for (const change of changes ?? []) {
        const path = jsonText(change.path, "Unknown file");
        const kind = jsonRecord(change.kind);
        const movePath = jsonText(kind.movePath);
        const label = movePath
          ? `Move ${path} → ${movePath}`
          : kind.type === "add"
            ? `Create ${path}`
            : kind.type === "delete"
              ? `Delete ${path}`
              : path;
        const diff = jsonText(change.diff) || "No text diff provided.";
        detail(previews, label, diff).open = true;
      }
      if (!changes?.length)
        previews.createEl("p", { text: "File change preview unavailable." });
      return;
    }

    previews.createEl("p", {
      text: `File: ${jsonText(input.file_path, "Unknown file")}`,
    });
    if (tool === "Write" && typeof input.content === "string") {
      detail(previews, "Proposed file contents", input.content).open = true;
      return;
    }
    const edits = Array.isArray(input.edits)
      ? input.edits.map(jsonRecord)
      : [input];
    let hasPreview = false;
    for (const edit of edits) {
      if (
        typeof edit.old_string !== "string" ||
        typeof edit.new_string !== "string"
      )
        continue;
      hasPreview = true;
      const preview = previews.createEl("details");
      preview.open = true;
      preview.createEl("summary", {
        text: edit.replace_all
          ? "Replace all occurrences"
          : "Proposed replacement",
      });
      preview.createEl("strong", { text: "Before" });
      preview.createEl("pre", { text: edit.old_string });
      preview.createEl("strong", { text: "After" });
      preview.createEl("pre", { text: edit.new_string });
    }
    if (!hasPreview)
      previews.createEl("p", { text: "File change preview unavailable." });
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.cardEl.remove();
    if (!this.answered) {
      this.answered = true;
      this.reply(this.deny());
    }
    this.finished();
  }
}
class HistoryModal extends Modal {
  private list!: HTMLElement;
  private search!: HTMLInputElement;
  private archived = false;
  private cursor: string | null = null;
  private serial = 0;
  private timer?: number;
  private closed = false;
  constructor(
    app: App,
    private view: CodexView,
  ) {
    super(app);
  }
  onOpen() {
    this.titleEl.setText(`${this.view.plugin.providerLabel} conversations`);
    this.search = this.contentEl.createEl("input", {
      type: "search",
      placeholder: "Search conversation titles",
      cls: "codex-wide",
    });
    this.search.setAttribute("aria-label", "Search conversation titles");
    this.search.focus();
    this.search.addEventListener("input", () => {
      this.contentEl.ownerDocument.defaultView?.clearTimeout(this.timer);
      this.timer = this.contentEl.ownerDocument.defaultView?.setTimeout(
        () => void this.load(false),
        250,
      );
    });
    new Setting(this.contentEl)
      .setName("Archived conversations")
      .addToggle((t) =>
        t.onChange((v) => {
          this.archived = v;
          void this.load(false);
        }),
      );
    this.list = this.contentEl.createDiv({ cls: "codex-history-list" });
    void this.load(false);
  }
  async load(more: boolean) {
    const serial = ++this.serial;
    if (!more) {
      this.cursor = null;
      this.list.empty();
    }
    const marker = this.list.createEl("p", { text: "Loading…" });
    try {
      const result = await this.view.plugin.client.request("thread/list", {
        limit: 40,
        cursor: more ? this.cursor : null,
        sortKey: "updated_at",
        cwd: this.view.plugin.cwd(),
        archived: this.archived,
        searchTerm: this.search.value || null,
      });
      if (this.closed || serial !== this.serial) return;
      marker.remove();
      this.list.querySelector(".codex-more")?.remove();
      const page = jsonRecord(result);
      this.cursor =
        typeof page.nextCursor === "string" ? page.nextCursor : null;
      const threads = Array.isArray(page.data) ? page.data.map(jsonRecord) : [];
      for (const t of threads) {
        if (typeof t.id !== "string") continue;
        const id = t.id;
        const row = this.list.createDiv({ cls: "codex-history-row" });
        const name =
          (typeof t.name === "string" && t.name) ||
          (typeof t.preview === "string" && t.preview) ||
          "Untitled conversation";
        button(
          row,
          name.slice(0, 130),
          () => {
            this.close();
            void this.view.guard(async () => {
              if (this.archived)
                await this.view.plugin.client.request("thread/unarchive", {
                  threadId: id,
                });
              await this.view.resume(id);
            });
          },
          name,
        );
        row.createEl("small", {
          text:
            typeof t.updatedAt === "number"
              ? new Date(t.updatedAt * 1000).toLocaleString()
              : "",
        });
      }
      if (!threads.length && !more)
        this.list.createEl("p", {
          text: this.search.value
            ? "No matching conversations. Try a different title."
            : this.archived
              ? "No archived conversations in this folder."
              : "No conversations in this folder yet.",
        });
      if (this.cursor)
        button(this.list, "Load more", () => void this.load(true)).addClass(
          "codex-more",
        );
    } catch (e) {
      marker.setText(errorMessage(e));
    }
  }
  onClose() {
    this.closed = true;
    this.contentEl.ownerDocument.defaultView?.clearTimeout(this.timer);
  }
}
export default class CodexPlugin extends Plugin {
  declare settings: Settings;
  client!: CodexClient | ClaudeClient;
  async onload() {
    let saved: unknown = await this.loadData();
    if (saved == null && this.manifest?.id === "connect-with-ai") {
      for (const id of ["codex-agent-chat", "obsidian-codex"]) {
        const legacy = normalizePath(
          `${this.app.vault.configDir}/plugins/${id}/data.json`,
        );
        if (!(await this.app.vault.adapter.exists(legacy))) continue;
        try {
          saved = JSON.parse(
            await this.app.vault.adapter.read(legacy),
          ) as unknown;
          new Notice(
            "Settings were copied from the previous installation. Disable the old plugin to avoid duplicate panels.",
          );
          break;
        } catch (error) {
          console.error("Could not migrate previous plugin settings", error);
          new Notice(
            "Could not copy settings from the previous installation.",
          );
        }
      }
    }
    this.settings = parseSettings(saved);
    await this.save();
    this.client = this.createClient();
    this.registerView(VIEW, (leaf) => new CodexView(leaf, this));
    this.addSettingTab(new CodexSettingsTab(this.app, this));
    this.addRibbonIcon("bot", "Open Connect with AI", () => void this.open());
    this.addCommand({
      id: "open",
      name: "Open chat",
      callback: () => void this.open(),
    });
    for (const [id, name, action] of [
      ["history", "Show conversation history", "history"],
      ["new-chat", "New chat", "new"],
      ["export", "Export conversation to note", "export"],
      ["copy-response", "Copy latest response", "copy"],
      ["review", "Review changes", "review"],
      ["rename", "Rename conversation", "rename"],
    ])
      this.addCommand({
        id,
        name,
        callback: () =>
          void this.open().then((view) => view?.runAction(action)),
      });
    for (const provider of ["codex", "claude"] as const)
      this.addCommand({
        id: `use-${provider}`,
        name: provider === "claude" ? "Use Claude Code CLI" : "Use Codex CLI",
        callback: () =>
          void this.open().then((view) => view?.changeProvider(provider)),
      });
    this.addCommand({
      id: "send-selection",
      name: "Attach selection to chat",
      checkCallback: (checking) => {
        const snapshot = this.noteSelection();
        if (checking) return !!snapshot;
        if (snapshot) void this.attachCapturedSelection(snapshot);
        return !!snapshot;
      },
    });
    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu, editor, info) => {
        const dom = this.noteSelection();
        const snapshot =
          dom?.sourcePath === info.file?.path
            ? dom
            : captureEditorSelection(editor, info);
        if (snapshot)
          menu.addItem((item) =>
            item
              .setTitle("Attach selection to chat")
              .setIcon("text-select")
              .onClick(() => void this.attachCapturedSelection(snapshot)),
          );
      }),
    );
    this.addCommand({
      id: "attach-note",
      name: "Attach active note to chat",
      callback: () => void this.open().then((v) => v?.attachActive()),
    });
  }
  noteSelection(document: Document = activeDocument): NoteSelection | null {
    const views = this.app.workspace
      .getLeavesOfType("markdown")
      .map((leaf) => leaf.view)
      .filter((view) => view instanceof MarkdownView);
    const snapshot = captureNoteSelection(views, document);
    if (snapshot) return snapshot;
    const dom = document.getSelection();
    if (dom && !dom.isCollapsed) return null;
    const active = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (
      active?.getMode() === "source" &&
      document.activeElement?.closest(".prompt")
    )
      return captureEditorSelection(active.editor, active);
    return null;
  }
  async attachCapturedSelection(snapshot: NoteSelection) {
    // The command or editor menu already captured the user's selection. Opening
    // the chat can blur or re-render the editor, so keep that exact snapshot.
    const view = await this.open();
    view?.attach({
      label: snapshot.label,
      text: snapshot.text,
      selection: true,
    });
  }
  get providerLabel() {
    return this.settings.provider === "claude" ? "Claude Code" : "Codex";
  }
  createClient(): CodexClient | ClaudeClient {
    if (this.settings.provider === "claude")
      return new ClaudeClient(
        () => findExecutable(this.settings.claudeExecutable, "claude"),
        () => this.cwd(),
        () => {
          return embeddedClaudeRuntime();
        },
        {
          get: () => this.settings.claudeArchived,
          set: async (ids) => {
            this.settings.claudeArchived = ids;
            await this.save();
          },
        },
        (path) => readVaultImage(this.app, path),
      );
    return new CodexClient(
      () => findExecutable(this.settings.executable),
      () => this.cwd(),
    );
  }
  async useProvider(provider: Provider) {
    if (provider === this.settings.provider) return;
    const s = this.settings;
    s.providerStates = {
      ...s.providerStates,
      [s.provider]: {
        model: s.model,
        effort: s.effort,
        access: s.access,
        plan: s.plan,
        lastThreadId: s.lastThreadId,
      },
    };
    this.client.disconnect();
    s.provider = provider;
    Object.assign(
      s,
      s.providerStates[provider] ?? {
        model: "",
        effort: "high",
        access: "read-only",
        plan: false,
        lastThreadId: "",
      },
    );
    this.client = this.createClient();
    await this.save();
  }
  onunload() {
    this.client.disconnect();
  }
  cwd() {
    if (this.settings.cwd.trim()) return this.settings.cwd.trim();
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter))
      throw new Error("This plugin requires a local desktop vault.");
    return adapter.getBasePath();
  }
  async save() {
    this.settings.platformPaths = rememberPlatformPaths(
      this.settings,
      this.settings.platformPaths,
    );
    await this.saveData(this.settings);
  }
  async open() {
    let leaf = this.app.workspace.getLeavesOfType(VIEW)[0];
    if (!leaf) {
      const right = this.app.workspace.getRightLeaf(false);
      if (!right) return;
      leaf = right;
      await leaf.setViewState({ type: VIEW, active: true });
    }
    await this.app.workspace.revealLeaf(leaf);
    return leaf.view as CodexView;
  }
}
class CodexSettingsTab extends PluginSettingTab {
  constructor(
    app: App,
    private plugin: CodexPlugin,
  ) {
    super(app, plugin);
  }
  getSettingDefinitions(): {
    type: "group";
    heading: string;
    items: {
      name: string;
      desc?: string;
      render: (row: Setting) => void;
    }[];
  }[] {
    const settings = this.plugin.settings;
    return [
      {
        type: "group",
        heading: "Provider and connection",
        items: [
          {
            name: "Provider",
            desc: "Each provider has its own model, permissions, and chat history. The plugin uses your CLI login and stores no credentials.",
            render: (row) => {
              row.addDropdown((d) =>
                d
                  .addOption("codex", "Codex CLI")
                  .addOption("claude", "Claude Code CLI")
                  .setValue(settings.provider)
                  .onChange(async (value) => {
                    if (value !== "codex" && value !== "claude") return;
                    try {
                      await this.plugin
                        .open()
                        .then((view) => view?.changeProvider(value));
                    } finally {
                      d.setValue(this.plugin.settings.provider);
                    }
                  }),
              );
            },
          },
          {
            name: "Claude Code executable",
            desc: `Leave blank to find the Claude CLI automatically. This path applies only to ${platformName()}.`,
            render: (row) => {
              row.addText((t) =>
                t
                  .setPlaceholder("Auto-detect Claude CLI")
                  .setValue(settings.claudeExecutable)
                  .onChange(async (value) => {
                    settings.claudeExecutable = value.trim();
                    await this.plugin.save();
                  }),
              );
            },
          },
          {
            name: "Codex executable",
            desc: `Leave blank to find the Codex CLI automatically. This path applies only to ${platformName()}.`,
            render: (row) => {
              row.addText((t) =>
                t
                  .setPlaceholder("Auto-detect Codex CLI")
                  .setValue(settings.executable)
                  .onChange(async (value) => {
                    settings.executable = value.trim();
                    await this.plugin.save();
                  }),
              );
            },
          },
          {
            name: "Working folder",
            desc: `Tools and chat history use this folder on ${platformName()}. Leave blank to use the vault folder.`,
            render: (row) => {
              row.addText((t) =>
                t
                  .setPlaceholder("Vault folder")
                  .setValue(settings.cwd)
                  .onChange(async (value) => {
                    settings.cwd = value.trim();
                    await this.plugin.save();
                  }),
              );
            },
          },
          {
            name: "Connection",
            desc: "Reconnect after changing the executable or working folder.",
            render: (row) => {
              row.addButton((b) =>
                b.setButtonText("Reconnect").onClick(() => {
                  this.plugin.client.disconnect();
                  void this.plugin.open().then((view) => view?.connect());
                }),
              );
            },
          },
        ],
      },
      {
        type: "group",
        heading: "Notes and attachments",
        items: [
          {
            name: "Export folder",
            desc: "Vault-relative folder for conversation notes.",
            render: (row) => {
              row.addText((t) =>
                t.setValue(settings.exportFolder).onChange(async (value) => {
                  settings.exportFolder = value;
                  await this.plugin.save();
                }),
              );
            },
          },
          {
            name: "Attachment size limit",
            desc: "Enter 1,000 to 500,000 characters per message. The plugin does not upload the entire vault automatically.",
            render: (row) => {
              row.addText((t) => {
                const input = t.inputEl;
                input.type = "number";
                input.min = "1000";
                input.max = "500000";
                input.required = true;
                input.addEventListener("blur", () => {
                  if (!input.validity.valid) {
                    new Notice("Enter a whole number from 1,000 to 500,000.");
                    t.setValue(String(settings.maxContextChars));
                  }
                });
                t.setValue(String(settings.maxContextChars)).onChange(async () => {
                  if (!input.validity.valid) return;
                  settings.maxContextChars = input.valueAsNumber;
                  await this.plugin.save();
                });
              });
            },
          },
        ],
      },
      {
        type: "group",
        heading: "Access",
        items: [
          {
            name: "Tool permissions",
            desc: "Codex agent mode uses a workspace sandbox. Claude manual mode uses tool permissions without an OS sandbox. Claude read-only mode blocks writes, shell commands, and unknown tools.",
            render: () => {},
          },
          {
            name: "CLI settings and limits",
            desc: "Your CLI settings and hooks still apply. Codex shares configuration, skills, and MCP servers with your other clients. This desktop plugin does not support cloud tasks, VS Code actions, or rich MCP widgets.",
            render: () => {},
          },
        ],
      },
    ];
  }
  // Compatibility fallback for Obsidian releases before 1.13.
  display() {
    const c = this.containerEl;
    c.empty();
    for (const group of this.getSettingDefinitions()) {
      new Setting(c).setName(group.heading).setHeading();
      for (const definition of group.items) {
        const row = new Setting(c).setName(definition.name);
        if (definition.desc) row.setDesc(definition.desc);
        definition.render(row);
      }
    }
  }
}

class CodexView extends ItemView {
  private status!: HTMLElement;
  private title!: HTMLElement;
  private transcript!: HTMLElement;
  private attachmentsEl!: HTMLElement;
  private input!: HTMLTextAreaElement;
  private sendButton!: HTMLButtonElement;
  private stopButton!: HTMLButtonElement;
  private options!: HTMLElement;
  private modelButton!: HTMLButtonElement;
  private modeButton!: HTMLButtonElement;
  private planButton!: HTMLButtonElement;
  private picker?: ComposerPopover;
  private threadId = "";
  private turns = new TurnState();
  private get turnId() {
    return this.turns.current;
  }
  private set turnId(value: string) {
    this.turns.current = value;
  }
  private starting = false;
  private operation = false;
  private pastingImages = false;
  private items = new Map<string, ChatItem>();
  private rows = new Map<
    string,
    { body: HTMLElement; version: number; component: Component }
  >();
  private models: ModelInfo[] = [];
  private attachments: Attachment[] = [];
  private selectionButton!: HTMLButtonElement;
  private selectionWatch?: () => void;
  private responseSelectionWatch?: () => void;
  private composerShortcutCleanup?: () => void;
  private skillMenu!: HTMLElement;
  private skillRequest = 0;
  private skillLookup?: Promise<Array<{ name: string; description: string }>>;
  private skillResults: Array<{
    name: string;
    description: string;
    local?: boolean;
  }> = [];
  private skillActive = 0;
  private skillSuppressed = false;
  private selectionIntent?: ReturnType<typeof selectionGesture>;
  private menuSelectionCleanup?: () => void;
  private pending: ClientRequest[] = [];
  private requestArea!: HTMLElement;
  private requestCard?: RequestCard;
  private closed = false;
  private connectedOnce = false;
  private renderTimer?: number;
  private dirty = new Set<string>();
  private historyCursor: string | null = null;
  private paginated = false;
  private notification = (method: string, p: unknown) =>
    this.onEvent(method, p);
  private serverRequest = (m: unknown) => this.onRequest(m);
  private disconnect = (e: Error) => {
    this.status?.setText(e.message);
    if (this.modelButton) this.refreshControlLabels();
    this.starting = false;
    this.turns.reset();
    this.updateBusy();
    this.pending = [];
    this.requestCard?.cancelWithoutResponse();
  };
  constructor(
    leaf: WorkspaceLeaf,
    public plugin: CodexPlugin,
  ) {
    super(leaf);
  }
  getViewType() {
    return VIEW;
  }
  getDisplayText() {
    return this.plugin.providerLabel;
  }
  getIcon() {
    return "bot";
  }
  async onOpen() {
    this.closed = false;
    const root = this.contentEl;
    root.empty();
    root.addClass("codex-view");
    const header = root.createDiv({ cls: "codex-header" });
    this.title = header.createEl("strong", { text: "New conversation" });
    const actions = header.createDiv({ cls: "codex-actions" });
    const newButton = button(
      actions,
      "",
      () => void this.guard(() => this.newChat()),
      "New conversation",
    );
    const historyButton = button(
      actions,
      "",
      () =>
        void this.guard(async () => {
          await this.plugin.client.connect();
          new HistoryModal(this.app, this).open();
        }),
      "Conversation history",
    );
    const more = button(actions, "", () => this.menu(), "Conversation actions");
    for (const [control, icon, label] of [
      [newButton, "square-pen", "New conversation"],
      [historyButton, "history", "Conversation history"],
      [more, "ellipsis", "Conversation actions"],
    ] as const) {
      control.addClass("codex-header-icon");
      control.setAttribute("aria-label", label);
      setIcon(control, icon);
      control.querySelector("svg")?.setAttribute("aria-hidden", "true");
    }
    this.status = root.createDiv({
      cls: "codex-status",
      text: `Connecting to local ${this.plugin.providerLabel}…`,
      attr: { role: "status", "aria-live": "polite" },
    });
    this.transcript = root.createDiv({ cls: "codex-transcript" });
    this.emptyState();
    this.requestArea = root.createDiv({ cls: "codex-requests" });
    const composeArea = root.createDiv({ cls: "codex-compose-area" });
    const composer = composeArea.createDiv({ cls: "codex-composer" });
    this.attachmentsEl = composer.createDiv({ cls: "codex-attachments" });
    this.input = composer.createEl("textarea", {
      cls: "codex-input",
      attr: {
        placeholder: `Ask ${this.plugin.providerLabel}…`,
        "aria-label": `Message to ${this.plugin.providerLabel}`,
        rows: "3",
      },
    });
    this.skillMenu = composer.createDiv({
      cls: "codex-skill-menu",
      attr: { role: "listbox", "aria-label": "Skills" },
    });
    this.skillMenu.hidden = true;
    this.input.addEventListener("input", () => {
      this.skillSuppressed = false;
      void this.updateSkillMenu();
      this.updateBusy();
    });
    this.input.addEventListener("paste", (event) => this.pasteImages(event));
    this.input.addEventListener("click", () => {
      void this.updateSkillMenu();
    });
    this.input.addEventListener("blur", () => this.hideSkillMenu());
    this.input.addEventListener("keydown", (event) => this.skillKey(event));
    let sendAfterComposition = false;
    const finishCompositionSend = () => {
      if (!sendAfterComposition) return;
      sendAfterComposition = false;
      this.input.ownerDocument.defaultView?.setTimeout(() => {
        if (!this.closed) void this.send();
      }, 0);
    };
    const onComposerKeydown = (e: KeyboardEvent) => {
      if (e.target !== this.input) return;
      const enter = e.key === "Enter" || (e.isComposing && e.code === "Enter");
      if (!enter || !(e.metaKey || e.ctrlKey)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      if (e.isComposing) {
        sendAfterComposition = true;
        this.input.blur();
        this.input.ownerDocument.defaultView?.setTimeout(
          finishCompositionSend,
          50,
        );
        return;
      }
      void this.send();
    };
    const inputWindow = this.input.ownerDocument.defaultView!;
    inputWindow.addEventListener("keydown", onComposerKeydown, true);
    this.input.addEventListener("compositionend", finishCompositionSend);
    this.composerShortcutCleanup = () => {
      sendAfterComposition = false;
      inputWindow.removeEventListener("keydown", onComposerKeydown, true);
      this.input.removeEventListener("compositionend", finishCompositionSend);
    };
    const actionsRow = composer.createDiv({ cls: "codex-composer-actions" });
    const context = actionsRow.createDiv({ cls: "codex-actions" });
    const plus = button(
      context,
      "",
      () => this.attachmentMenu(plus),
      "Attach note, selection, or file",
    );
    setIcon(plus, "plus");
    plus.setAttribute("aria-label", "Attach context");
    plus.addEventListener("pointerdown", () => this.captureSelectionIntent());
    this.selectionButton = button(
      context,
      "Attach selection",
      () => this.attachSelectionIntent(),
      "Attach selected note text",
    );
    this.selectionButton.addClass("codex-selection-action");
    this.selectionButton.hidden = true;
    this.selectionButton.addEventListener("pointerdown", () =>
      this.captureSelectionIntent(),
    );
    const note = button(
      context,
      "",
      () => void this.attachActive(),
      "Attach current note",
    );
    note.addClass("codex-attach-current");
    note.setAttribute("aria-label", "Attach current note");
    setIcon(note.createSpan({}), "file-plus");
    note.createSpan({ text: "Current note" });
    this.planButton = button(context, "", () => this.togglePlan(), "Return to Work");
    this.planButton.addClass("codex-plan-chip");
    this.planButton.setAttribute("aria-label", "Turn off Plan mode");
    setIcon(this.planButton.createSpan({}), "lightbulb");
    this.planButton.createSpan({ text: "Plan" });
    setIcon(this.planButton.createSpan({}), "x");
    const footer = actionsRow.createDiv({
      cls: "codex-actions codex-send-row",
    });
    this.stopButton = button(
      footer,
      "Stop",
      () =>
        void this.guard(async () => {
          if (this.turnId)
            await this.plugin.client.request("turn/interrupt", {
              threadId: this.threadId,
              turnId: this.turnId,
            });
        }),
    );
    this.sendButton = button(footer, "Send", () => void this.send());
    this.options = composeArea.createDiv({ cls: "codex-options codex-controls" });
    this.buildOptions();
    composeArea.createEl("small", {
      cls: "codex-shortcut",
      text: process.platform === "darwin" ? "⌘ Enter to send" : "Ctrl + Enter to send",
    });
    this.sendButton.addClass("mod-cta");
    this.sendButton.addClass("codex-send-icon");
    this.sendButton.setAttribute("aria-label", "Send");
    this.sendButton.empty();
    setIcon(this.sendButton, "arrow-up");
    this.stopButton.addClass("codex-stop-icon");
    this.stopButton.title = "Stop";
    this.stopButton.setAttribute("aria-label", "Stop");
    this.stopButton.empty();
    setIcon(this.stopButton, "square");
    this.sendButton.title = "Send (Cmd/Ctrl + Enter)";
    this.updateBusy();
    this.plugin.client.on("notification", this.notification);
    this.plugin.client.on("request", this.serverRequest);
    this.plugin.client.on("disconnected", this.disconnect);
    this.watchNoteSelection();
    this.watchResponseSelection();
    await this.connect();
  }
  async onClose() {
    this.closed = true;
    this.hideSkillMenu();
    this.selectionWatch?.();
    this.responseSelectionWatch?.();
    this.composerShortcutCleanup?.();
    this.selectionIntent?.dispose();
    this.menuSelectionCleanup?.();
    this.contentEl.ownerDocument.defaultView?.clearTimeout(this.renderTimer);
    this.picker?.close(false);
    this.requestCard?.close();
    for (const p of this.pending) {
      try {
        this.plugin.client.rejectRequest(
          p.id,
          `${this.plugin.providerLabel} panel closed`,
        );
      } catch {
        // The provider may already be disconnected while the panel closes.
      }
    }
    this.pending = [];
    this.plugin.client.off("notification", this.notification);
    this.plugin.client.off("request", this.serverRequest);
    this.plugin.client.off("disconnected", this.disconnect);
    this.clearRows();
    this.plugin.client.disconnect();
  }
  async changeProvider(provider: Provider) {
    await this.guard(async () => {
      this.requireIdle();
      if (provider === this.plugin.settings.provider) return;
      this.operation = true;
      this.updateBusy();
      try {
        const old = this.plugin.client;
        old.off("notification", this.notification);
        old.off("request", this.serverRequest);
        old.off("disconnected", this.disconnect);
        await this.plugin.useProvider(provider);
        this.plugin.client.on("notification", this.notification);
        this.plugin.client.on("request", this.serverRequest);
        this.plugin.client.on("disconnected", this.disconnect);
        this.threadId = "";
        this.turns.reset();
        this.connectedOnce = false;
        this.models = [];
        this.hideSkillMenu();
        this.skillLookup = undefined;
        this.attachments = [];
        this.renderAttachments();
        this.input.value = "";
        this.input.setAttribute(
          "aria-label",
          `Message to ${this.plugin.providerLabel}`,
        );
        this.title.setText("New conversation");
        this.clearRows();
        this.transcript.empty();
        this.emptyState();
        this.buildOptions();
        await this.connect(true);
      } finally {
        this.operation = false;
        this.updateBusy();
      }
    });
  }
  private emptyState() {
    const start = this.transcript.createDiv({ cls: "codex-empty" });
    const mark = start.createDiv({ cls: "codex-welcome-mark" });
    mark.setAttribute("aria-hidden", "true");
    setIcon(mark, "sparkles");
    start.createEl("strong", { text: "How can I help?" });
  }
  async guard(work: () => Promise<unknown>) {
    try {
      await work();
    } catch (e) {
      const message = errorMessage(e);
      this.status?.setText(message);
      new Notice(message, 8000);
    }
  }
  async connect(withinOperation = false) {
    await this.guard(async () => {
      this.status.setText("Connecting…");
      await this.plugin.client.connect();
      if (this.closed) return;
      const results = await Promise.allSettled([
        this.plugin.client.request("model/list", {}),
        this.plugin.client.request("account/read", { refreshToken: false }),
      ]);
      if (results[0].status === "fulfilled") {
        this.models = parseModels(results[0].value);
        if (!this.plugin.settings.model)
          this.plugin.settings.model =
            (this.models.find((m) => m.isDefault) ?? this.models[0])?.model ??
            "";
        this.buildOptions();
      } else this.refreshControlLabels();
      const account =
        results[1].status === "fulfilled"
          ? jsonRecord(results[1].value).account
          : null;
      this.status.setText(
        account
          ? this.connectionStatus()
          : this.plugin.settings.provider === "claude"
            ? "Could not check the Claude Code account. Reconnect to try again."
            : "Connected · Sign in using “codex login” in a terminal if needed.",
      );
      this.status.title = this.plugin.cwd();
      const last =
        this.threadId ||
        (!this.connectedOnce ? this.plugin.settings.lastThreadId : "");
      this.connectedOnce = true;
      if (last) await this.resume(last, withinOperation);
    });
    if (!this.closed && !this.plugin.client.ready) this.refreshControlLabels();
  }
  private connectionStatus() {
    const folder = basename(this.plugin.cwd());
    return this.plugin.settings.provider === "claude"
      ? `Claude Code CLI ready · ${folder}`
      : `Connected · ${folder}`;
  }
  private buildOptions() {
    if (!this.options) return;
    this.picker?.close(false);
    this.options.empty();
    this.modelButton = button(
      this.options,
      "",
      () => this.openModelPicker(),
      "Choose provider, model, and reasoning effort",
    );
    this.modelButton.addClass("codex-control-trigger");
    this.modelButton.addClass("codex-model-trigger");
    this.modelButton.setAttribute("aria-haspopup", "dialog");
    this.modelButton.setAttribute("aria-expanded", "false");
    this.modeButton = button(
      this.options,
      "",
      () => this.openModePicker(),
      "Choose permissions",
    );
    this.modeButton.addClass("codex-control-trigger");
    this.modeButton.addClass("codex-mode-trigger");
    this.modeButton.setAttribute("aria-haspopup", "dialog");
    this.modeButton.setAttribute("aria-expanded", "false");
    this.refreshControlLabels();
    this.updateBusy();
  }
  private accessLabel(access = this.plugin.settings.access) {
    const provider = this.plugin.settings.provider;
    switch (access) {
      case "read-only": return "Read-only";
      case "agent": return provider === "claude" ? "Manual approvals" : "Ask for approval";
      case "auto-review": return "Approve for me";
      case "full-access": return provider === "claude" ? "Bypass approvals" : "Full access";
    }
  }
  private refreshControlLabels() {
    const s = this.plugin.settings;
    const model = this.models.find((m) => m.model === s.model);
    const name =
      s.provider === "claude" && s.model === "default"
        ? "Claude default"
        : (model?.displayName ?? s.model ?? "CLI default");
    const effort = s.effort
      ? s.effort[0].toUpperCase() + s.effort.slice(1)
      : "Default";
    this.modelButton.empty();
    if (!this.plugin.client.ready) {
      this.modelButton.setText(this.plugin.providerLabel);
      this.modelButton.title = "Choose provider";
      this.modelButton.setAttribute("aria-label", this.plugin.providerLabel + ". Choose provider");
    } else {
      this.modelButton.createSpan({
        text: name || "CLI default",
        cls: "codex-control-value",
      });
      this.modelButton.createSpan({ text: effort, cls: "codex-effort-value" });
      this.modelButton.setAttribute(
        "aria-label",
        this.plugin.providerLabel + " model: " + (name || "CLI default") +
          ", reasoning: " + effort + ". Choose provider, model, or effort",
      );
      this.modelButton.title = [this.plugin.providerLabel, name || "CLI default", effort].join(" · ");
    }
    if (this.modelButton?.getAttribute("aria-expanded") === "true")
      this.modelButton.removeAttribute("title");
    this.planButton.hidden = !s.plan;
    this.input.placeholder = s.plan
      ? "Plan with " + this.plugin.providerLabel + "…"
      : "Ask " + this.plugin.providerLabel + "…";
    this.modeButton.dataset.access = s.access;
    this.modeButton.setText(this.accessLabel());
    this.modeButton.setAttribute("aria-label", "Permissions: " + this.accessLabel());
    if (this.modeButton)
      this.modeButton.title =
        s.provider === "claude"
          ? "Claude Code · " +
            this.accessLabel() +
            " (tool permissions; not an OS sandbox)"
          : this.accessLabel();
  }
  private beginPicker(
    anchor: HTMLButtonElement,
    label: string,
    onClose?: () => void,
  ) {
    if (this.turnId || this.starting || this.operation) return;
    if (this.picker) {
      const same = anchor.getAttribute("aria-expanded") === "true";
      this.picker.close();
      if (same) return;
    }
    const picker = new ComposerPopover(anchor, label, this.contentEl, () => {
      onClose?.();
      if (this.picker === picker) this.picker = undefined;
      if (anchor === this.modelButton) this.refreshControlLabels();
    });
    this.picker = picker;
    return picker;
  }
  private pickerKeyboard(
    group: HTMLElement,
    selector: string,
    vertical = false,
  ) {
    group.addEventListener("keydown", (event) => {
      const target = (event.target as HTMLElement).closest<HTMLButtonElement>(
        selector,
      );
      if (!target || !group.contains(target)) return;
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        target.click();
        return;
      }
      const backward =
        event.key === "ArrowUp" || (!vertical && event.key === "ArrowLeft");
      const forward =
        event.key === "ArrowDown" || (!vertical && event.key === "ArrowRight");
      if (!backward && !forward && event.key !== "Home" && event.key !== "End")
        return;
      const choices = Array.from(
        group.querySelectorAll<HTMLButtonElement>(selector),
      ).filter((b) => !b.disabled);
      if (!choices.length) return;
      event.preventDefault();
      const current = choices.indexOf(target);
      const index =
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? choices.length - 1
            : (current + (backward ? -1 : 1) + choices.length) % choices.length;
      for (const choice of choices) choice.tabIndex = -1;
      choices[index].tabIndex = 0;
      choices[index].focus();
    });
  }
  private async switchPickerProvider(
    provider: Provider,
    picker: ComposerPopover,
  ) {
    const document = picker.content.ownerDocument;
    let cancelled = false;
    const cancel = () => {
      cancelled = true;
    };
    document.addEventListener("pointerdown", cancel, true);
    document.addEventListener("keydown", cancel, true);
    picker.close(false);
    try {
      await this.changeProvider(provider);
    } finally {
      document.removeEventListener("pointerdown", cancel, true);
      document.removeEventListener("keydown", cancel, true);
    }
    if (
      !cancelled &&
      !this.closed &&
      this.plugin.settings.provider === provider &&
      this.plugin.client.ready &&
      !this.turnId &&
      !this.starting &&
      !this.operation
    )
      this.openModelPicker();
  }
  private openModelPicker() {
    const picker = this.beginPicker(this.modelButton, "Model and reasoning");
    if (!picker) return;
    picker.content.addClass("codex-model-picker");
    this.modelButton.removeAttribute("title");
    const s = this.plugin.settings;
    const providerAtOpen = s.provider;
    const current = () =>
      this.picker === picker &&
      !this.closed &&
      !this.turnId &&
      !this.starting &&
      !this.operation &&
      s.provider === providerAtOpen;
    const power = picker.content.createDiv({ cls: "codex-power-panel" });
    const powerHeader = power.createDiv({ cls: "codex-power-header" });
    const reset = button(
      powerHeader,
      "",
      () => {
        const model = this.models.find((m) => m.model === s.model);
        const options = model?.supportedReasoningEfforts ?? [];
        const value = options.find(
          (o) => o.reasoningEffort === model?.defaultReasoningEffort,
        )?.reasoningEffort;
        if (!current() || !value) return;
        s.effort = value;
        fillEffort();
        this.refreshControlLabels();
        void this.plugin.save();
      },
      "Reset reasoning effort to model default",
    );
    reset.setAttribute("aria-label", "Reset reasoning effort to model default");
    setIcon(reset, "rotate-ccw");
    const bolt = powerHeader.createSpan({ attr: { "aria-hidden": "true" } });
    setIcon(bolt, "zap");
    const currentEffort = powerHeader.createDiv({ cls: "codex-power-current" });
    const effortName = currentEffort.createDiv({ cls: "codex-power-name" });
    const chooseModel = button(
      currentEffort,
      "",
      () => {
        if (!current()) return;
        power.hidden = true;
        tabs.hidden = false;
        panel.hidden = false;
        picker.show(
          modelButtons.find((row) => row.model.model === s.model)?.button ??
            modelButtons[0]?.button,
          280,
        );
      },
      "Select model and provider",
    );
    chooseModel.addClass("codex-power-model");
    const efforts = power.createDiv({ cls: "codex-effort-choices" });
    const tabs = picker.content.createDiv({
      cls: "codex-provider-tabs",
      attr: { role: "tablist", "aria-label": "Provider" },
    });
    const panelId = picker.content.id + "-models";
    for (const [value, name] of [
      ["codex", "Codex"],
      ["claude", "Claude"],
    ] as const) {
      const tab = button(tabs, name, () => {
        if (current() && value !== s.provider)
          void this.switchPickerProvider(value, picker);
      });
      tab.addClass("codex-provider-tab");
      tab.id = picker.content.id + "-" + value;
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-selected", String(value === s.provider));
      tab.setAttribute("aria-controls", panelId);
      tab.tabIndex = value === s.provider ? 0 : -1;
    }
    this.pickerKeyboard(tabs, '[role="tab"]');
    const panel = picker.content.createDiv({
      cls: "codex-model-panel",
      attr: {
        id: panelId,
        role: "tabpanel",
        "aria-labelledby": picker.content.id + "-" + s.provider,
      },
    });
    tabs.hidden = true;
    panel.hidden = true;
    const list = panel.createDiv({
      cls: "codex-model-list",
      attr: { role: "listbox", "aria-label": "Model" },
    });
    const modelButtons: Array<{
      button: HTMLButtonElement;
      model: ModelInfo;
      mark: HTMLElement;
    }> = [];
    const refreshRows = () => {
      for (const row of modelButtons) {
        const selected = row.model.model === s.model;
        row.button.setAttribute("aria-selected", String(selected));
        row.button.tabIndex = selected ? 0 : -1;
        row.mark.setText(selected ? "✓" : "");
      }
    };
    const fillEffort = () => {
      efforts.empty();
      const activeModel = this.models.find((m) => m.model === s.model);
      effortName.setText(
        s.effort ? s.effort[0].toUpperCase() + s.effort.slice(1) : "Default",
      );
      chooseModel.setText(
        `${activeModel?.displayName ?? s.model ?? "CLI default"} ›`,
      );
      const options = activeModel?.supportedReasoningEfforts ?? [];
      const fallback = options.findIndex(
        (o) => o.reasoningEffort === activeModel?.defaultReasoningEffort,
      );
      reset.disabled = fallback < 0;
      if (!options.length) {
        efforts.createSpan({ text: "No effort options", cls: "codex-effort-empty" });
        return;
      }
      const last = options.length - 1;
      const slider = efforts.createEl("input", {
        type: "range",
        attr: { min: "0", max: String(last), step: "1", "aria-label": "Reasoning effort" },
      });
      slider.disabled = last === 0;
      const ticks = efforts.createDiv({ cls: "codex-effort-ticks", attr: { "aria-hidden": "true" } });
      for (let i = 0; i < options.length; i++) ticks.createSpan();
      const update = (index: number) => {
        slider.value = String(index);
        const value = options[index].reasoningEffort;
        const label = value ? value[0].toUpperCase() + value.slice(1) : "Default";
        effortName.setText(label);
        slider.setAttribute("aria-valuetext", label);
        slider.style.setProperty("--codex-progress", String(last ? index / last : 0));
      };
      const index = options.findIndex((o) => o.reasoningEffort === s.effort);
      update(index >= 0 ? index : Math.max(0, fallback));
      slider.addEventListener("input", () => {
        if (!current()) return;
        const index = Number(slider.value);
        s.effort = options[index].reasoningEffort;
        update(index);
        this.refreshControlLabels();
      });
      slider.addEventListener("change", () => {
        if (current()) void this.plugin.save();
      });
    };
    if (!this.plugin.client.ready) {
      power.hidden = true;
      tabs.hidden = false;
      panel.hidden = false;
      list.createDiv({ text: "Switch providers or reconnect from the conversation menu.", cls: "codex-model-empty" });
      picker.show(tabs.querySelector<HTMLElement>('[aria-selected="true"]') ?? undefined, 280);
      return;
    }
    const rows = [...this.models];
    if (s.model && !rows.some((m) => m.model === s.model))
      rows.unshift({ model: s.model, displayName: s.model, currentOnly: true });
    for (const model of rows) {
      let row!: HTMLButtonElement;
      row = button(list, "", () => {
        if (!current()) return;
        if (!model.currentOnly) {
          s.model = model.model;
          const options = model.supportedReasoningEfforts ?? [];
          if (!options.some((option) => option.reasoningEffort === s.effort))
            s.effort = options.some(
              (option) =>
                option.reasoningEffort === model.defaultReasoningEffort,
            )
              ? (model.defaultReasoningEffort ?? "")
              : (options[0]?.reasoningEffort ?? "");
        }
        refreshRows();
        fillEffort();
        this.refreshControlLabels();
        tabs.hidden = true;
        panel.hidden = true;
        power.hidden = false;
        picker.show(
          efforts.querySelector<HTMLElement>("input:not([disabled])") ??
            chooseModel,
          256,
        );
        void this.plugin.save();
      });
      row.addClass("codex-model-option");
      row.setAttribute("role", "option");
      row.setAttribute("aria-label", model.displayName ?? model.model);
      row.dataset.model = model.model;
      if (model.description)
        row.setAttribute("aria-description", model.description);
      else if (model.currentOnly)
        row.setAttribute(
          "aria-description",
          "Current saved model; metadata was not returned by the provider.",
        );
      row.createSpan({
        text: model.displayName ?? model.model,
        cls: "codex-model-name",
      });
      const mark = row.createSpan({
        cls: "codex-model-check",
        attr: { "aria-hidden": "true" },
      });
      modelButtons.push({ button: row, model, mark });
    }
    if (!rows.length)
      list.createDiv({
        text: "No models returned by this provider.",
        cls: "codex-model-empty",
      });
    refreshRows();
    if (
      modelButtons.length &&
      !modelButtons.some((row) => row.button.tabIndex === 0)
    )
      modelButtons[0].button.tabIndex = 0;
    this.pickerKeyboard(list, '[role="option"]', true);
    fillEffort();
    picker.show(
      efforts.querySelector<HTMLElement>("input:not([disabled])") ??
        chooseModel,
      256,
    );
  }
  private openModePicker() {
    const picker = this.beginPicker(this.modeButton, "Permissions");
    if (!picker) return;
    const s = this.plugin.settings;
    picker.content.addClass("codex-mode-picker");
    const select = (option: HTMLButtonElement) => {
      option.parentElement
        ?.querySelector('[aria-pressed="true"]')
        ?.setAttribute("aria-pressed", "false");
      option.setAttribute("aria-pressed", "true");
      this.refreshControlLabels();
      void this.plugin.save();
    };
    const claude = s.provider === "claude";
    const heading = picker.content.createDiv({ cls: "codex-picker-title" });
    heading.createSpan({ text: claude ? "Claude Code permissions" : "Codex approvals" });
    if (!claude)
      button(heading, "Learn more", () => {
        picker.close(false);
        const info = new Modal(this.app);
        info.titleEl.setText("Codex approvals");
        info.contentEl.createEl("p", {
          text: "Ask for approval and Approve for me both allow edits in the working folder. Commands start with network access blocked.",
        });
        info.contentEl.createEl("p", {
          text: "Ask for approval sends requests to you. Approve for me lets Codex review eligible requests and approve or deny them. You may still receive prompts. Full access removes these restrictions.",
        });
        info.open();
      });
    const access = picker.content.createDiv({
      cls: "codex-access-options",
      attr: { role: "group", "aria-label": "Permissions" },
    });
    const choices: [AccessMode, string, string][] = [
      ["read-only", "lock", claude ? "Block edits and shell commands" : "Block edits and network access by default"],
      ["agent", "hand", claude ? "Ask when Claude rules require approval" : "Allow folder edits. Ask me for extra access."],
    ];
    if (!claude)
      choices.push(["auto-review", "shield-check", "Let Codex decide on eligible requests"]);
    choices.push(["full-access", "shield-alert", claude ? "Skip normal Claude permission prompts" : "Allow file and network access without asking"]);
    for (const [value, icon, description] of choices) {
      const text = this.accessLabel(value);
      const option = button(access, "", () => {
        if (this.picker !== picker || s.access === value) return;
        if (value === "full-access") {
          picker.close(false);
          this.confirmFullAccess();
          return;
        }
        s.access = value;
        select(option);
      });
      option.dataset.access = value;
      option.setAttribute("aria-label", text);
      option.setAttribute("aria-description", description);
      setIcon(option.createSpan({}), icon);
      const copy = option.createSpan({ cls: "codex-access-copy" });
      copy.createSpan({ text });
      copy.createEl("small", { text: description });
      option.setAttribute("aria-pressed", String(value === s.access));
    }
    if (s.provider === "claude")
      picker.content.createEl("p", {
        text: "Claude tool permissions are not an OS sandbox.",
        cls: "codex-picker-hint",
      });
    picker.show(
      access.querySelector<HTMLElement>('[aria-pressed="true"]') ?? undefined,
      420,
    );
  }
  private confirmFullAccess() {
    const provider = this.plugin.settings.provider;
    const modal = new Modal(this.app);
    modal.titleEl.setText(
      provider === "claude"
        ? "Bypass permission prompts?"
        : "Enable full access?",
    );
    modal.contentEl.createEl("p", {
      text:
        provider === "claude"
          ? "Claude Code can use tools without normal permission prompts. This is not an operating-system sandbox. Existing settings and hooks still apply. Only enable this for work you trust."
          : "Codex commands can access files outside this vault and use the network without approval. Only enable this for work you trust.",
    });
    const actions = modal.contentEl.createDiv({ cls: "modal-button-container" });
    button(actions, "Keep current permissions", () => {
      modal.close();
      this.modeButton.focus();
    });
    button(
      actions,
      "Enable full access",
      () =>
        void this.guard(async () => {
          this.requireIdle();
          if (this.plugin.settings.provider !== provider)
            throw new Error("The provider changed. Select permissions again.");
          this.plugin.settings.access = "full-access";
          await this.plugin.save();
          this.refreshControlLabels();
          modal.close();
          this.modeButton.focus();
        }),
    ).addClass("mod-warning");
    modal.open();
  }
  private skillToken() {
    const end = this.input.selectionStart;
    if (end !== this.input.selectionEnd) return;
    const pattern =
      this.plugin.settings.provider === "codex"
        ? /(?:^|\s)\$([\w:-]*)$/
        : /(?:^|\s)\/([\w:-]*)$/;
    const match = this.input.value.slice(0, end).match(pattern);
    if (!match) return;
    return {
      start: end - match[1].length - 1,
      end,
      query: match[1].toLowerCase(),
    };
  }
  private hideSkillMenu() {
    this.skillRequest++;
    if (this.skillMenu) this.skillMenu.hidden = true;
    this.input?.removeAttribute("aria-activedescendant");
    this.input?.setAttribute("aria-expanded", "false");
  }
  private async updateSkillMenu() {
    const token = this.skillToken();
    if (
      !token ||
      this.skillSuppressed ||
      this.closed ||
      this.input.ownerDocument.activeElement !== this.input
    ) {
      this.hideSkillMenu();
      return;
    }
    const request = ++this.skillRequest;
    const client = this.plugin.client;
    const provider = this.plugin.settings.provider;
    try {
      this.skillLookup ??= (async () => {
        await client.connect();
        const result = await client.request("skills/list", {
          cwds: [this.plugin.cwd()],
        });
        const response = jsonRecord(result);
        const groups: unknown[] = Array.isArray(response.data)
          ? response.data
          : [];
        const entries: unknown[] =
          provider === "claude"
            ? Array.isArray(response.commands)
              ? response.commands
              : []
            : groups.flatMap((group) => {
                const skills = jsonRecord(group).skills;
                return Array.isArray(skills) ? (skills as unknown[]) : [];
              });
        const seen = new Set<string>();
        return entries
          .map(jsonRecord)
          .filter(
            (entry) =>
              typeof entry.name === "string" &&
              entry.enabled !== false &&
              !seen.has(entry.name) &&
              !!seen.add(entry.name),
          )
          .map((entry) => {
            const description =
              jsonRecord(entry.interface).shortDescription ??
              entry.shortDescription ??
              entry.description;
            return {
              name: String(entry.name),
              description: typeof description === "string" ? description : "",
            };
          });
      })();
      const skills = await this.skillLookup;
      if (
        request !== this.skillRequest ||
        client !== this.plugin.client ||
        this.closed
      )
        return;
      this.skillResults = skills.filter((skill) =>
        skill.name.toLowerCase().includes(token.query),
      );
      if (
        !this.input.value.slice(0, token.start).trim() &&
        !this.input.value.slice(token.end).trim()
      ) {
        for (const [name, description] of [
          ["/new", "New conversation"],
          ["/history", "Conversation history"],
          ["/review", "Review Git changes"],
          ["/skills", "Discover skills"],
          ["/mcp", "MCP servers and tools"],
          ["/status", "Account and usage limits"],
          ["/export", "Export to note"],
          ["/help", "Command help"],
        ]) {
          if (name.includes(token.query))
            this.skillResults.push({ name, description, local: true });
        }
      }
      this.skillActive = 0;
      this.renderSkillMenu();
    } catch {
      if (request !== this.skillRequest) return;
      this.skillLookup = undefined;
      this.skillResults = [];
      this.renderSkillMenu("Could not load skills");
    }
  }
  private renderSkillMenu(message = "No matching skills") {
    this.skillMenu.empty();
    this.input.removeAttribute("aria-activedescendant");
    if (!this.skillResults.length)
      this.skillMenu.createDiv({ cls: "codex-skill-empty", text: message });
    this.skillResults.forEach((skill, index) => {
      if (!index || skill.local !== this.skillResults[index - 1].local)
        this.skillMenu.createDiv({
          cls: "codex-skill-heading",
          text: skill.local ? "Chat commands" : "Skills",
        });
      const row = this.skillMenu.createDiv({
        cls: "codex-skill-option",
        attr: {
          role: "option",
          id: `codex-skill-${index}`,
          "aria-selected": String(index === this.skillActive),
        },
      });
      row.createSpan({ cls: "codex-skill-name", text: this.skillLabel(skill) });
      row.createSpan({
        cls: "codex-skill-description",
        text: skill.description,
      });
      row.addEventListener("pointerdown", (event) => {
        event.preventDefault();
        this.chooseSkill(index);
      });
    });
    this.skillMenu.hidden = false;
    this.input.setAttribute("aria-expanded", "true");
    if (this.skillResults.length)
      this.input.setAttribute(
        "aria-activedescendant",
        `codex-skill-${this.skillActive}`,
      );
  }
  private skillLabel(skill: { name: string; local?: boolean }) {
    if (skill.local) return skill.name;
    return (this.plugin.settings.provider === "codex" ? "$" : "/") + skill.name;
  }
  private chooseSkill(index: number) {
    const token = this.skillToken();
    const skill = this.skillResults[index];
    if (!token || !skill) return;
    this.input.setRangeText(
      this.skillLabel(skill) + " ",
      token.start,
      token.end,
      "end",
    );
    this.skillSuppressed = true;
    this.hideSkillMenu();
    this.updateBusy();
    this.input.focus();
  }
  private skillKey(event: KeyboardEvent) {
    if (
      this.skillMenu.hidden ||
      event.isComposing ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey
    )
      return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      this.skillSuppressed = true;
      this.hideSkillMenu();
    } else if (
      (event.key === "ArrowDown" || event.key === "ArrowUp") &&
      this.skillResults.length
    ) {
      event.preventDefault();
      event.stopPropagation();
      this.skillActive =
        (this.skillActive +
          (event.key === "ArrowDown" ? 1 : -1) +
          this.skillResults.length) %
        this.skillResults.length;
      this.renderSkillMenu();
      this.skillMenu
        .querySelector('[aria-selected="true"]')
        ?.scrollIntoView({ block: "nearest" });
    } else if (
      (event.key === "Enter" || event.key === "Tab") &&
      this.skillResults.length
    ) {
      event.preventDefault();
      event.stopPropagation();
      this.chooseSkill(this.skillActive);
    }
  }
  private togglePlan() {
    if (this.turnId || this.starting || this.operation || this.closed) return;
    this.plugin.settings.plan = !this.plugin.settings.plan;
    this.refreshControlLabels();
    this.input.focus();
    void this.guard(() => this.plugin.save());
  }
  private attachmentMenu(anchor: HTMLButtonElement) {
    this.menuSelectionCleanup?.();
    const gesture =
      this.selectionIntent ??
      selectionGesture(this.plugin.noteSelection(this.contentEl.ownerDocument));
    this.selectionIntent = undefined;
    this.menuSelectionCleanup = gesture.dispose;
    const picker = this.beginPicker(anchor, "Add context", () => {
      gesture.dispose();
      if (this.menuSelectionCleanup === gesture.dispose)
        this.menuSelectionCleanup = undefined;
    });
    if (!picker) {
      gesture.dispose();
      this.menuSelectionCleanup = undefined;
      return;
    }
    picker.content.addClass("codex-add-menu");
    picker.content.createDiv({ cls: "codex-add-heading", text: "Add" });
    const item = (
      title: string,
      description: string,
      icon: string,
      action: () => void,
    ) => {
      const row = button(picker.content, "", action);
      row.addClass("codex-add-item");
      row.setAttribute("aria-label", title);
      const symbol = row.createSpan({ cls: "codex-add-icon" });
      setIcon(symbol, icon);
      row.createSpan({ cls: "codex-add-label", text: title });
      row.createSpan({ cls: "codex-add-description", text: description });
      return row;
    };
    const first = item(
      "File or image",
      "Attach from your vault",
      "paperclip",
      () => {
        picker.close(false);
        new FilePicker(
          this.app,
          (f) => void this.guard(() => this.attachFile(f)),
        ).open();
      },
    );
    item("Active note", "Attach the current note", "file-text", () => {
      picker.close(false);
      void this.attachActive();
    });
    item("Selection", "Attach selected note text", "text-select", () => {
      const snapshot = gesture.take();
      picker.close(false);
      if (snapshot) this.attachSelection(snapshot);
      else new Notice("Select text in a note first.");
    });
    const plan = this.plugin.settings.plan;
    const toggle = item(
      "Plan mode",
      plan ? "Turn off Plan mode" : "Turn on Plan mode",
      "lightbulb",
      () => {
        if (this.picker !== picker) return;
        picker.close(false);
        this.togglePlan();
      },
    );
    toggle.setAttribute("aria-pressed", String(plan));
    picker.show(first, Number.MAX_SAFE_INTEGER, true);
  }
  private updateBusy() {
    const busy = !!this.turnId || this.starting || this.operation;
    const canSteer = !!this.turnId && this.plugin.settings.provider === "codex";
    const showStop = busy && !(canSteer && !!this.input?.value.trim());
    const sendLabel = this.turnId
      ? this.plugin.settings.provider === "claude"
        ? "Running"
        : "Steer"
      : "Send";
    this.sendButton?.setAttribute("aria-label", sendLabel);
    if (this.sendButton)
      this.sendButton.title =
        sendLabel === "Send" ? "Send (Cmd/Ctrl + Enter)" : sendLabel;
    if (this.sendButton) {
      this.sendButton.hidden = showStop;
      this.sendButton.disabled =
        this.starting ||
        this.operation ||
        this.pastingImages ||
        (!!this.turnId && this.plugin.settings.provider === "claude");
    }
    if (this.stopButton) {
      this.stopButton.hidden = !showStop;
      this.stopButton.disabled = !this.turnId;
    }
    if (busy) this.picker?.close(false);
    this.planButton.disabled = busy || this.pastingImages;
    this.options
      ?.querySelectorAll("button")
      .forEach((e) => (e.disabled = busy || this.pastingImages));
  }
  private clearRows() {
    for (const row of this.rows.values()) row.component.unload();
    this.rows.clear();
    this.items.clear();
    this.dirty.clear();
  }
  async newChat() {
    this.requireIdle();
    this.threadId = "";
    this.turns.reset();
    this.plugin.settings.lastThreadId = "";
    await this.plugin.save();
    this.title.setText("New conversation");
    this.paginated = false;
    this.clearRows();
    this.transcript.empty();
    this.emptyState();
    this.updateBusy();
  }
  private async ensureThread() {
    if (this.threadId) return;
    const response: unknown = await this.plugin.client.request("thread/start", {
      cwd: this.plugin.cwd(),
      model: this.plugin.settings.model || undefined,
      ...threadPolicy(this.plugin.settings.access),
    });
    const thread = jsonRecord(jsonRecord(response).thread);
    if (typeof thread.id !== "string" || !thread.id)
      throw new Error("Provider returned an invalid conversation ID.");
    this.threadId = thread.id;
    this.title.setText(jsonText(thread.name) || "New conversation");
    this.plugin.settings.lastThreadId = this.threadId;
    await this.plugin.save();
  }
  async resume(id: string, withinOperation = false) {
    if (!withinOperation) this.requireIdle();
    const previousOperation = this.operation;
    this.operation = true;
    this.updateBusy();
    try {
      const response: unknown = await this.plugin.client.request(
        "thread/resume",
        {
          threadId: id,
          cwd: this.plugin.cwd(),
          ...threadPolicy(this.plugin.settings.access),
        },
      );
      if (this.closed) return;
      const thread = jsonRecord(jsonRecord(response).thread);
      this.threadId = id;
      this.plugin.settings.lastThreadId = id;
      await this.plugin.save();
      this.title.setText(
        jsonText(thread.name) ||
          jsonText(thread.preview).slice(0, 80) ||
          "Conversation",
      );
      this.clearRows();
      this.transcript.empty();
      let turns = Array.isArray(thread.turns)
        ? thread.turns.map(jsonRecord)
        : [];
      this.paginated = thread.historyMode === "paginated";
      if (this.paginated) {
        const response: unknown = await this.plugin.client.request(
          "thread/turns/list",
          {
            threadId: id,
            limit: 30,
            sortDirection: "desc",
            itemsView: "full",
          },
        );
        const page = jsonRecord(response);
        turns = Array.isArray(page.data)
          ? page.data.map(jsonRecord).reverse()
          : [];
        this.historyCursor =
          typeof page.nextCursor === "string" ? page.nextCursor : null;
      } else this.historyCursor = null;
      if (this.historyCursor)
        button(
          this.transcript,
          "Load earlier messages",
          () => void this.guard(() => this.loadEarlier()),
        ).addClass("codex-load-earlier");
      for (const t of turns) {
        const previousGroups = new Set(
          this.transcript.querySelectorAll(".codex-activity"),
        );
        const items = Array.isArray(t.items)
          ? t.items
              .map(chatItem)
              .filter((item): item is ChatItem => item !== null)
          : [];
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          const later = items.slice(i + 1);
          const interim =
            item.type === "agentMessage" &&
            !item.phase &&
            later.some((next) => next.type === "agentMessage") &&
            later.some(
              (next) =>
                !["agentMessage", "userMessage", "plan"].includes(next.type),
            );
          this.putItem(item, interim);
        }
        for (const group of this.transcript.querySelectorAll<HTMLDetailsElement>(
          ".codex-activity",
        )) {
          if (!previousGroups.has(group) && typeof t.durationMs === "number")
            this.setWorkedDuration(group, t.durationMs);
        }
        if (t.status === "inProgress") this.turns.accept(jsonText(t.id));
      }
      if (
        ["idle", "notLoaded", "systemError"].includes(
          jsonText(jsonRecord(thread.status).type),
        )
      )
        this.turns.idle();
      if (!this.items.size) this.emptyState();
      this.status.setText(this.connectionStatus());
      this.status.title = this.plugin.cwd();
    } finally {
      this.operation = previousOperation;
      this.updateBusy();
    }
  }
  private async loadEarlier() {
    const response: unknown = await this.plugin.client.request(
      "thread/turns/list",
      {
        threadId: this.threadId,
        cursor: this.historyCursor,
        limit: 30,
        sortDirection: "desc",
        itemsView: "full",
      },
    );
    const page = jsonRecord(response);
    const older = (
      Array.isArray(page.data) ? page.data.map(jsonRecord).reverse() : []
    ).flatMap((turn) =>
      Array.isArray(turn.items) ? (turn.items as unknown[]) : [],
    );
    const current = [...this.items.values()];
    this.clearRows();
    this.transcript.empty();
    this.historyCursor =
      typeof page.nextCursor === "string" ? page.nextCursor : null;
    if (this.historyCursor)
      button(
        this.transcript,
        "Load earlier messages",
        () => void this.guard(() => this.loadEarlier()),
      ).addClass("codex-load-earlier");
    for (const item of [...older, ...current]) this.putItem(item);
  }
  attach(a: Attachment) {
    if (
      this.attachments.reduce((n, c) => n + (c.text?.length ?? 0), 0) +
        (a.text?.length ?? 0) >
      this.plugin.settings.maxContextChars
    ) {
      new Notice(
        `Attachment limit: ${this.plugin.settings.maxContextChars.toLocaleString()} characters. Select a smaller excerpt.`,
      );
      return;
    }
    this.attachments.push(a);
    this.renderAttachments();
    this.input?.focus();
  }
  async attachActive() {
    await this.guard(async () => {
      const f = this.app.workspace.getActiveFile();
      if (!f) throw new Error("Open a note first.");
      const editor =
        this.app.workspace.activeEditor?.editor ??
        this.app.workspace.getActiveViewOfType(MarkdownView)?.editor;
      this.attach({
        label: f.path,
        text: editor ? editor.getValue() : await this.app.vault.read(f),
      });
    });
  }
  private captureSelectionIntent() {
    this.selectionIntent?.dispose();
    this.selectionIntent = selectionGesture(
      this.plugin.noteSelection(this.contentEl.ownerDocument),
    );
  }
  private attachSelectionIntent() {
    const gesture =
      this.selectionIntent ??
      selectionGesture(this.plugin.noteSelection(this.contentEl.ownerDocument));
    this.selectionIntent = undefined;
    const snapshot = gesture.take();
    if (snapshot) this.attachSelection(snapshot);
    else new Notice("Select text in a note first.");
  }
  private watchNoteSelection() {
    const document = this.contentEl.ownerDocument;
    const update = () => {
      const snapshot = this.plugin.noteSelection(document);
      this.selectionButton.hidden = !snapshot;
      this.selectionButton.title = snapshot
        ? "Attach " + snapshot.label
        : "Select note text first";
    };
    document.addEventListener("selectionchange", update);
    document.addEventListener("pointerup", update);
    document.addEventListener("keyup", update);
    const refs = [
      this.app.workspace.on("active-leaf-change", update),
      this.app.workspace.on("file-open", update),
      this.app.workspace.on("editor-change", update),
    ];
    this.selectionWatch = () => {
      document.removeEventListener("selectionchange", update);
      document.removeEventListener("pointerup", update);
      document.removeEventListener("keyup", update);
      for (const ref of refs) this.app.workspace.offref(ref);
    };
    update();
  }
  private watchResponseSelection() {
    const doc = this.contentEl.ownerDocument;
    const view = doc.defaultView!;
    const action = button(doc.body, "Add to chat", () => {
      if (!selected) return;
      const text = selected;
      selected = "";
      action.hidden = true;
      this.attach({ label: "Agent response", text, selection: true });
    });
    action.addClass("codex-response-selection-action");
    action.hidden = true;
    let selected = "";
    action.addEventListener("pointerdown", (event) => event.preventDefault());
    const update = () => {
      const selection = doc.getSelection();
      if (!selection || selection.isCollapsed || selection.rangeCount !== 1) {
        selected = "";
        action.hidden = true;
        return;
      }
      const range = selection.getRangeAt(0);
      const parent = (node: Node) =>
        node.nodeType === 1 ? (node as Element) : node.parentElement;
      const start = parent(range.startContainer)?.closest(
        ".codex-agentMessage .codex-message",
      );
      const end = parent(range.endContainer)?.closest(
        ".codex-agentMessage .codex-message",
      );
      const text = selection.toString();
      if (
        !start ||
        start !== end ||
        !this.transcript.contains(start) ||
        !text.trim()
      ) {
        selected = "";
        action.hidden = true;
        return;
      }
      selected = text;
      const bounds = range.getBoundingClientRect();
      action.hidden = false;
      const actionBounds = action.getBoundingClientRect();
      action.style.left = `${Math.max(8, Math.min(view.innerWidth - actionBounds.width - 8, bounds.left + (bounds.width - actionBounds.width) / 2))}px`;
      action.style.top = `${Math.max(8, bounds.top - actionBounds.height - 6)}px`;
    };
    const hide = () => {
      selected = "";
      action.hidden = true;
    };
    doc.addEventListener("selectionchange", update);
    doc.addEventListener("pointerup", update);
    doc.addEventListener("keyup", update);
    this.transcript.addEventListener("scroll", hide);
    view.addEventListener("resize", hide);
    this.responseSelectionWatch = () => {
      doc.removeEventListener("selectionchange", update);
      doc.removeEventListener("pointerup", update);
      doc.removeEventListener("keyup", update);
      this.transcript.removeEventListener("scroll", hide);
      view.removeEventListener("resize", hide);
      action.remove();
    };
  }
  attachSelection(
    snapshot: NoteSelection | null = this.plugin.noteSelection(
      this.contentEl.ownerDocument,
    ),
  ) {
    if (!snapshot?.valid()) {
      new Notice(
        "Select text in a note first, or use the Attach selection to chat command.",
      );
      return;
    }
    this.attach({
      label: snapshot.label,
      text: snapshot.text,
      selection: true,
    });
  }
  async attachFile(f: TFile) {
    if (["png", "jpg", "jpeg", "webp", "gif"].includes(f.extension)) {
      const model = this.models.find(
        (m) => m.model === this.plugin.settings.model,
      );
      if (!model?.inputModalities?.includes("image"))
        throw new Error(
          "The selected model does not advertise image input. Select an image-capable model first.",
        );
      if (f.stat.size > 10 * 1024 * 1024)
        throw new Error("Choose an image smaller than 10 MiB.");
      if (this.attachments.filter((a) => a.imagePath).length >= 8)
        throw new Error("Attach up to eight images per message.");
      const adapter = this.app.vault.adapter;
      if (!(adapter instanceof FileSystemAdapter))
        throw new Error("Image attachments require a local vault.");
      this.attach({ label: f.path, imagePath: adapter.getFullPath(f.path) });
    } else this.attach({ label: f.path, text: await this.app.vault.read(f) });
  }
  private pasteImages(event: ClipboardEvent) {
    const clipboard = event.clipboardData;
    if (!clipboard) return;
    const images = Array.from(clipboard.items)
      .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null);
    if (!images.length) return;
    event.preventDefault();
    const text = clipboard.getData("text/plain");
    if (text) {
      this.input.setRangeText(
        text,
        this.input.selectionStart,
        this.input.selectionEnd,
        "end",
      );
      this.input.dispatchEvent(new Event("input", { bubbles: true }));
    }
    if (this.pastingImages) {
      new Notice("Wait for the current image paste to finish.");
      return;
    }
    this.pastingImages = true;
    this.updateBusy();
    void this.guard(async () => {
      try {
        const extensions: Record<string, string> = {
          "image/png": "png",
          "image/jpeg": "jpg",
          "image/gif": "gif",
          "image/webp": "webp",
        };
        const model = this.models.find(
          (m) => m.model === this.plugin.settings.model,
        );
        if (!model?.inputModalities?.includes("image"))
          throw new Error(
            "The selected model does not advertise image input. Select an image-capable model first.",
          );
        if (!(this.app.vault.adapter instanceof FileSystemAdapter))
          throw new Error("Image attachments require a local vault.");
        if (
          this.attachments.filter((a) => a.imagePath).length + images.length >
          8
        )
          throw new Error("Attach up to eight images per message.");
        for (const image of images) {
          if (!extensions[image.type])
            throw new Error("Paste a PNG, JPEG, GIF, or WebP image.");
          if (image.size > 10 * 1024 * 1024)
            throw new Error("Choose an image smaller than 10 MiB.");
        }
        for (const image of images) {
          const path = await this.app.fileManager.getAvailablePathForAttachment(
            `Pasted image ${Date.now()}.${extensions[image.type]}`,
          );
          const file = await this.app.vault.createBinary(
            path,
            await image.arrayBuffer(),
          );
          if (!this.closed) await this.attachFile(file);
        }
      } finally {
        this.pastingImages = false;
        if (!this.closed) this.updateBusy();
      }
    });
  }
  private renderAttachments() {
    this.attachmentsEl.empty();
    for (const [index, a] of this.attachments.entries()) {
      const card = this.attachmentsEl.createDiv({
        cls: a.selection ? "codex-selection-attachment" : "codex-attachment",
      });
      const chip = card.createSpan({ cls: "codex-chip" });
      chip.createSpan({
        text: `${a.label} · ${a.imagePath ? "image" : (a.text?.length ?? 0).toLocaleString() + " chars"}`,
      });
      if (a.selection && a.text) {
        const preview = card.createEl("details", {
          cls: "codex-excerpt-preview",
        });
        preview.createEl("summary", {
          text:
            a.text.replace(/\s+/g, " ").slice(0, 100) +
            (a.text.length > 100 ? "…" : ""),
        });
        preview.createEl("pre", { text: a.text });
      }
      button(
        chip,
        "×",
        () => {
          this.attachments.splice(index, 1);
          this.renderAttachments();
        },
        `Remove ${a.label}`,
      ).setAttribute("aria-label", `Remove ${a.label}`);
    }
  }
  private async send() {
    const prompt = this.input.value.trim();
    if (
      !prompt ||
      this.starting ||
      this.operation ||
      this.pastingImages ||
      (this.turnId && this.plugin.settings.provider === "claude")
    )
      return;
    this.hideSkillMenu();
    if (this.localCommand(prompt)) {
      this.input.value = "";
      this.updateBusy();
      return;
    }
    await this.guard(async () => {
      const client = this.plugin.client;
      if (!this.turnId && "executableRemoved" in client && client.executableRemoved)
        client.disconnect();
      const resume = !client.ready && this.plugin.settings.provider === "codex";
      await client.connect();
      if (client !== this.plugin.client || this.starting || this.operation)
        return;
      const steer = !!this.turnId;
      this.starting = true;
      this.updateBusy();
      try {
        if (resume && this.threadId) await this.resume(this.threadId, true);
        if (this.closed || this.turnId && !steer) return;
        await this.ensureThread();
        const input = buildInput(prompt, this.attachments);
        let result: unknown;
        if (steer)
          result = await this.plugin.client.request("turn/steer", {
            threadId: this.threadId,
            expectedTurnId: this.turnId,
            input,
          });
        else {
          const s = this.plugin.settings;
          const params: Json = {
            threadId: this.threadId,
            input,
            cwd: this.plugin.cwd(),
            model: s.model || undefined,
            effort: s.effort,
            ...turnPolicy(s.access, this.plugin.cwd()),
            collaborationMode: {
              mode: s.plan ? "plan" : "default",
              settings: {
                model: s.model,
                reasoning_effort: s.effort,
                developer_instructions: null,
              },
            },
          };
          if (!s.model) delete params.collaborationMode;
          result = await this.plugin.client.request("turn/start", params);
        }
        const response = jsonRecord(result);
        const id = jsonText(
          jsonRecord(response.turn).id,
          jsonText(response.turnId),
        );
        this.turns.accept(id);
        if (this.title.textContent === "New conversation")
          this.title.setText(prompt.split("\n")[0].slice(0, 80));
        this.input.value = "";
        this.attachments = [];
        this.renderAttachments();
        if (this.turnId)
          this.status.setText(
            steer
              ? "Follow-up added to the running turn."
              : `${this.plugin.providerLabel} is working…`,
          );
      } finally {
        this.starting = false;
        this.updateBusy();
      }
    });
  }
  private putItem(value: unknown, inferredCommentary = false) {
    const item = chatItem(value);
    if (!item) return;
    this.transcript.querySelector(".codex-empty")?.remove();
    const existing = this.items.get(item.id);
    this.items.set(item.id, { ...existing, ...item });
    const merged = this.items.get(item.id)!;
    const isCommentary =
      merged.type === "agentMessage" &&
      (inferredCommentary ||
        merged.phase === "commentary" ||
        merged.phase === "partial_answer");
    const activityParent = (before?: HTMLElement): HTMLElement => {
      const prior = before
        ? before.previousElementSibling
        : this.transcript.lastElementChild;
      let group = prior as HTMLDetailsElement | null;
      if (!group?.classList.contains("codex-activity")) {
        group = this.transcript.createEl("details", { cls: "codex-activity" });
        if (this.turnId) group.dataset.turnId = this.turnId;
        if (before) this.transcript.insertBefore(group, before);
        group.createEl("summary");
        group.createDiv({ cls: "codex-activity-items" });
      }
      return group.querySelector<HTMLElement>(".codex-activity-items")!;
    };
    const updateActivity = (parent: HTMLElement) => {
      const count = parent.querySelectorAll(".codex-item").length;
      parent
        .parentElement!.querySelector("summary")!
        .setText(`Worked · ${count} ${count === 1 ? "step" : "steps"}`);
    };
    if (isCommentary && this.rows.has(item.id)) {
      const outer = this.rows
        .get(item.id)!
        .body.closest<HTMLElement>(".codex-item")!;
      if (outer.parentElement === this.transcript) {
        const parent = activityParent(outer);
        parent.appendChild(outer);
        updateActivity(parent);
      }
    }
    if (!this.rows.has(item.id)) {
      const isMessage = ["agentMessage", "userMessage", "plan"].includes(
        item.type,
      );
      let parent: HTMLElement = this.transcript;
      if (!isMessage || isCommentary) parent = activityParent();
      let itemParent = parent;
      if (item.type === "commandExecution") {
        let commands = parent.lastElementChild as HTMLDetailsElement | null;
        if (!commands?.classList.contains("codex-command-group")) {
          commands = parent.createEl("details", { cls: "codex-command-group" });
          commands.createEl("summary", { text: "Ran commands" });
          commands.createDiv({ cls: "codex-command-items" });
        }
        itemParent = commands.querySelector<HTMLElement>(
          ".codex-command-items",
        )!;
      }
      const outer = itemParent.createDiv({
        cls: `codex-item codex-${item.type}`,
      });
      if (parent !== this.transcript) updateActivity(parent);
      let body: HTMLElement;
      if (isMessage) {
        outer.createDiv({
          cls: "codex-item-label",
          text:
            item.type === "userMessage"
              ? "You"
              : item.type === "agentMessage"
                ? this.plugin.providerLabel
                : "Plan",
        });
        body = outer.createDiv({ cls: "codex-message" });
        if (item.type === "agentMessage" && !isCommentary) {
          const copy = button(
            outer,
            "",
            () => void this.copyResponse(item.id),
            "Copy response",
          );
          copy.addClass("codex-copy-response");
          copy.setAttribute("aria-label", "Copy response");
          setIcon(copy, "copy");
        }
      } else if (item.type === "reasoning") {
        body = outer.createDiv({ cls: "codex-message" });
      } else {
        const d = outer.createEl("details");
        const label = item.type
          .replace(/([A-Z])/g, " $1")
          .replace(/^./, (c: string) => c.toUpperCase());
        d.createEl("summary", {
          text:
            item.type === "commandExecution"
              ? "Ran command"
              : item.tool || label,
        });
        body = d.createEl("pre");
      }
      const component = new Component();
      component.load();
      this.rows.set(item.id, { body, version: 0, component });
    }
    this.scheduleRender(item.id);
  }
  private setWorkedDuration(group: HTMLDetailsElement, durationMs: number) {
    if (!Number.isFinite(durationMs) || durationMs < 0) return;
    const seconds = Math.round(durationMs / 1000);
    const duration =
      seconds < 60
        ? `${seconds}s`
        : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    group.querySelector("summary")?.setText(`Worked for ${duration}`);
  }
  private scheduleRender(id: string) {
    this.dirty.add(id);
    if (this.renderTimer) return;
    this.renderTimer = this.contentEl.ownerDocument.defaultView?.setTimeout(
      () => {
        this.renderTimer = undefined;
        for (const id of this.dirty) this.renderItem(id);
        this.dirty.clear();
      },
      60,
    );
  }
  private openChangedFile(path: string) {
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) return;
    const rel = isAbsolute(path) ? relative(adapter.getBasePath(), path) : path;
    if (rel.startsWith("..") || isAbsolute(rel)) {
      new Notice(
        "This file is outside the vault. Its path is available in the change details.",
      );
      return;
    }
    const file = this.app.vault.getAbstractFileByPath(normalizePath(rel));
    if (file instanceof TFile)
      void this.app.workspace.getLeaf(false).openFile(file);
    else
      new Notice(
        "File is not present in this vault (it may have been deleted).",
      );
  }
  private renderItem(id: string) {
    const item = this.items.get(id),
      row = this.rows.get(id);
    if (!item || !row) return;
    const bottom =
      this.transcript.scrollHeight -
        this.transcript.scrollTop -
        this.transcript.clientHeight <
      100;
    if (item.type === "fileChange") {
      const outer = row.body.closest(".codex-item") as HTMLElement;
      outer.querySelector(".codex-changed-files")?.remove();
      const links = outer.createDiv({
        cls: "codex-changed-files codex-actions",
      });
      for (const change of item.changes ?? []) {
        if (typeof change.path !== "string") continue;
        const path = change.path;
        button(
          links,
          path,
          () => this.openChangedFile(path),
          "Open changed vault file",
        );
      }
    }
    const text = itemText(item);
    if (item.type === "commandExecution") {
      const summary = row.body.parentElement?.querySelector("summary");
      summary?.setText(item.command ? `Ran ${item.command}` : "Ran command");
    }
    const version = ++row.version;
    row.component.unload();
    row.component = new Component();
    row.component.load();
    row.body.empty();
    if (["agentMessage", "plan", "reasoning"].includes(item.type)) {
      const target = row.body.createDiv();
      void MarkdownRenderer.render(
        this.app,
        text,
        target,
        this.app.workspace.getActiveFile()?.path ?? "",
        row.component,
      ).then(() => {
        if (version !== row.version) target.remove();
        if (bottom) this.transcript.scrollTop = this.transcript.scrollHeight;
      });
    } else if (item.type === "userMessage") {
      const parts = splitUserContext(text);
      row.body.createDiv({ text: parts.prompt });
      if (parts.context) detail(row.body, "Attached context", parts.context);
    } else row.body.setText(text);
    if (bottom) this.transcript.scrollTop = this.transcript.scrollHeight;
  }
  private onEvent(method: string, value: unknown) {
    const p = jsonRecord(value);
    const turn = jsonRecord(p.turn);
    const itemId = jsonText(p.itemId);
    const delta = jsonText(p.delta);
    if (p.threadId && p.threadId !== this.threadId) return;
    if (!this.threadId) return;
    if (
      method === "thread/status/changed" &&
      ["idle", "notLoaded", "systemError"].includes(
        jsonText(jsonRecord(p.status).type),
      )
    ) {
      this.turns.idle();
      this.updateBusy();
    } else if (method === "turn/started") {
      this.turns.accept(jsonText(turn.id));
      this.updateBusy();
    } else if (method === "turn/completed") {
      if (typeof turn.durationMs === "number") {
        for (const group of this.transcript.querySelectorAll<HTMLDetailsElement>(
          ".codex-activity",
        )) {
          if (group.dataset.turnId === turn.id)
            this.setWorkedDuration(group, turn.durationMs);
        }
      }
      this.turns.finish(jsonText(turn.id));
      this.status.setText(
        jsonText(jsonRecord(turn.error).message) ||
          `Turn ${jsonText(turn.status, "completed")}`,
      );
      this.updateBusy();
    } else if (method === "item/started" || method === "item/completed")
      this.putItem(p.item);
    else if (
      method === "item/agentMessage/delta" ||
      method === "item/plan/delta"
    ) {
      const item = this.items.get(itemId) ?? {
        id: itemId,
        type: method.includes("agentMessage") ? "agentMessage" : "plan",
        text: "",
      };
      this.putItem({ ...item, text: (item.text ?? "") + delta });
    } else if (method === "item/commandExecution/outputDelta") {
      const item = this.items.get(itemId);
      if (item)
        this.putItem({
          ...item,
          aggregatedOutput: (item.aggregatedOutput ?? "") + delta,
        });
    } else if (method === "item/reasoning/summaryTextDelta") {
      const item = this.items.get(itemId) ?? {
        id: itemId,
        type: "reasoning",
        summary: [],
      };
      const summary = [...(item.summary ?? [])];
      const index =
        typeof p.summaryIndex === "number" &&
        Number.isInteger(p.summaryIndex) &&
        p.summaryIndex >= 0 &&
        p.summaryIndex < 10000
          ? p.summaryIndex
          : 0;
      summary[index] = (summary[index] ?? "") + delta;
      this.putItem({ ...item, summary });
    } else if (method === "item/fileChange/patchUpdated") {
      const item = this.items.get(itemId) ?? {
        id: itemId,
        type: "fileChange",
      };
      this.putItem({ ...item, changes: p.changes });
    } else if (method === "item/mcpToolCall/progress") {
      const item = this.items.get(itemId);
      if (item) this.putItem({ ...item, progress: p.message });
    } else if (method === "turn/diff/updated")
      this.putItem({
        id: `diff-${jsonText(p.turnId)}`,
        type: "diff",
        text: p.diff,
        diff: p.diff,
      });
    else if (method === "turn/plan/updated")
      this.putItem({
        id: `plan-${jsonText(p.turnId)}`,
        type: "plan",
        text: [
          jsonText(p.explanation),
          ...(Array.isArray(p.plan) ? p.plan.map(jsonRecord) : []).map(
            (s) =>
              `- [${s.status === "completed" ? "x" : " "}] ${jsonText(s.step)} (${jsonText(s.status)})`,
          ),
        ]
          .filter(Boolean)
          .join("\n"),
      });
    else if (
      method === "thread/name/updated" &&
      typeof p.threadName === "string" &&
      p.threadName
    )
      this.title.setText(p.threadName);
    else if (method === "error")
      this.status.setText(
        jsonText(jsonRecord(p.error).message) ||
          jsonText(p.message) ||
          `${this.plugin.providerLabel} reported an error`,
      );
    else if (method === "thread/tokenUsage/updated") {
      const info = jsonRecord(jsonRecord(p.tokenUsage).last);
      if (typeof info.totalTokens === "number")
        this.status.setText(
          `Tokens this turn: ${info.totalTokens.toLocaleString()} · ${this.turnId ? "Working" : "Ready"}`,
        );
    } else if (method === "serverRequest/resolved") {
      this.pending = this.pending.filter((m) => m.id !== p.requestId);
      if (this.requestCard && this.requestCard.message.id === p.requestId)
        this.requestCard.cancelWithoutResponse();
    }
  }
  private onRequest(value: unknown) {
    const raw = jsonRecord(value);
    if (
      (typeof raw.id !== "string" && typeof raw.id !== "number") ||
      typeof raw.method !== "string"
    )
      return;
    const message: ClientRequest = {
      id: raw.id,
      method: raw.method,
      params: jsonRecord(raw.params),
    };
    if (message.params.threadId && message.params.threadId !== this.threadId) {
      this.plugin.client.rejectRequest(
        message.id,
        "This thread is not open in the Obsidian panel",
      );
      return;
    }
    const supported = [
      "claude/tool/requestApproval",
      "item/commandExecution/requestApproval",
      "item/fileChange/requestApproval",
      "item/permissions/requestApproval",
      "item/tool/requestUserInput",
      "mcpServer/elicitation/request",
    ];
    if (!supported.includes(message.method)) {
      this.plugin.client.rejectRequest(message.id);
      return;
    }
    this.pending.push(message);
    this.showRequest();
  }
  private showRequest() {
    if (this.requestCard || !this.pending.length || this.closed) return;
    const m = this.pending.shift()!;
    const client = this.plugin.client;
    this.status.setText("Waiting for your input or approval");
    this.requestCard = new RequestCard(
      this.app,
      this.requestArea.createEl("section", {
        cls: "codex-request-card",
        attr: { "aria-label": "Pending request" },
      }),
      m,
      (result) => {
        try {
          client.respond(m.id, result);
        } catch (e) {
          new Notice(errorMessage(e));
        }
      },
      () => {
        this.requestCard = undefined;
        if (
          !this.closed &&
          this.status.textContent === "Waiting for your input or approval"
        )
          this.status.setText(this.turnId ? "Working" : "Ready");
        this.showRequest();
      },
      this.items.get(jsonText(m.params.itemId)),
    );
    this.requestCard.render();
  }
  runAction(action: string) {
    if (action === "rename") this.renameConversation();
    else if (action === "copy") void this.copyLatestResponse();
    else this.localCommand("/" + action);
  }
  private renameConversation() {
    if (!this.threadId) {
      new Notice("Send a message first.");
      return;
    }
    const id = this.threadId;
    new InputModal(
      this.app,
      "Conversation name",
      this.title.textContent ?? "",
      (name) =>
        void this.guard(async () => {
          await this.plugin.client.request("thread/name/set", {
            threadId: id,
            name,
          });
          if (this.threadId === id) this.title.setText(name);
        }),
    ).open();
  }
  private async copyLatestResponse() {
    const latest = [...this.items.values()]
      .filter((i) => i.type === "agentMessage")
      .at(-1);
    await this.copyResponse(latest?.id);
  }
  private async copyResponse(id?: string) {
    await this.guard(async () => {
      const text = id && this.items.get(id)?.text;
      if (!text) throw new Error("No response to copy.");
      const clipboard = this.contentEl.ownerDocument.defaultView!.navigator.clipboard;
      await clipboard.writeText(text);
      new Notice("Response copied");
    });
  }
  private localCommand(text: string): boolean {
    const command = text.toLowerCase();
    switch (command) {
      case "/new":
        void this.guard(() => this.newChat());
        break;
      case "/history":
        void this.guard(async () => {
          await this.plugin.client.connect();
          new HistoryModal(this.app, this).open();
        });
        break;
      case "/review":
        void this.review();
        break;
      case "/skills":
        void this.inspect("Available skills", [
          ["skills/list", { cwds: [this.plugin.cwd()] }],
        ]);
        break;
      case "/mcp":
        void this.inspect("MCP servers and tools", [
          [
            "mcpServerStatus/list",
            {
              limit: 100,
              detail: "toolsAndAuthOnly",
              ...(this.threadId ? { threadId: this.threadId } : {}),
            },
          ],
        ]);
        break;
      case "/status":
        void this.inspect("Account and usage limits", [
          ["account/read", { refreshToken: false }],
          ["account/rateLimits/read", {}],
        ]);
        break;
      case "/export":
        void this.exportNote();
        break;
      case "/help":
        new InfoModal(
          this.app,
          `${this.plugin.providerLabel} commands`,
          "/new — New conversation\n/history — Resume or restore a conversation\n/review — Review uncommitted Git changes\n/skills — List available skills (Claude uses /skill-name; Codex uses $name)\n/mcp — Inspect configured servers and tools\n/status — Account and rate limits\n/export — Save the full conversation to a vault note\n\nUse + → Plan mode to plan. Click Plan × to return to Work. Choose the model, reasoning, and permissions below the input. Provider CLI slash commands are not a complete local command interface. Claude live steering and manual compaction are unavailable.",
        ).open();
        break;
      default:
        return false;
    }
    return true;
  }
  private menu() {
    const m = new Menu();
    m.addItem((i) =>
      i
        .setTitle("Reconnect")
        .setIcon("refresh-cw")
        .onClick(() => {
          this.plugin.client.disconnect();
          void this.connect();
        }),
    );
    m.addItem((i) =>
      i
        .setTitle("Rename conversation")
        .onClick(() => this.renameConversation()),
    );
    m.addItem((i) =>
      i.setTitle("Fork conversation").onClick(
        () =>
          void this.guard(async () => {
            this.requireIdle();
            if (!this.threadId) throw new Error("Send a message first.");
            this.operation = true;
            this.updateBusy();
            let id: string;
            try {
              const r = await this.plugin.client.request("thread/fork", {
                threadId: this.threadId,
                cwd: this.plugin.cwd(),
                ...threadPolicy(this.plugin.settings.access),
              });
              id = jsonText(jsonRecord(jsonRecord(r).thread).id);
              if (!id)
                throw new Error(
                  "Provider returned an invalid conversation ID.",
                );
            } finally {
              this.operation = false;
              this.updateBusy();
            }
            await this.resume(id);
          }),
      ),
    );
    m.addItem((i) =>
      i.setTitle("Archive conversation").onClick(
        () =>
          void this.guard(async () => {
            this.requireIdle();
            if (!this.threadId) return;
            this.operation = true;
            this.updateBusy();
            try {
              await this.plugin.client.request("thread/archive", {
                threadId: this.threadId,
              });
            } finally {
              this.operation = false;
              this.updateBusy();
            }
            await this.newChat();
          }),
      ),
    );
    m.addSeparator();
    m.addItem((i) =>
      i
        .setTitle("Review uncommitted Git changes")
        .onClick(() => void this.review()),
    );
    if (this.plugin.settings.provider === "codex")
      m.addItem((i) =>
        i.setTitle("Compact conversation").onClick(
          () =>
            void this.guard(async () => {
              this.requireIdle();
              if (!this.threadId) throw new Error("Send a message first.");
              await this.plugin.client.request("thread/compact/start", {
                threadId: this.threadId,
              });
            }),
        ),
      );
    m.addSeparator();
    m.addItem((i) =>
      i
        .setTitle("Copy latest response")
        .onClick(() => void this.copyLatestResponse()),
    );
    m.addItem((i) =>
      i.setTitle("Copy conversation").onClick(
        () =>
          void this.guard(async () => {
            const items = await this.conversationItems();
            if (!items.length) throw new Error("No conversation to copy.");
            await navigator.clipboard.writeText(
              items.map((i) => `## ${i.type}\n\n${itemText(i)}`).join("\n\n"),
            );
            new Notice("Conversation copied");
          }),
      ),
    );
    m.addItem((i) =>
      i
        .setTitle("Save latest response to note")
        .onClick(() => void this.exportNote(true)),
    );
    m.addItem((i) =>
      i
        .setTitle("Export conversation to note")
        .onClick(() => void this.exportNote()),
    );
    m.addItem((i) =>
      i.setTitle("Account and usage limits").onClick(
        () =>
          void this.inspect("Account and usage limits", [
            ["account/read", { refreshToken: false }],
            ["account/rateLimits/read", {}],
          ]),
      ),
    );
    m.addItem((i) =>
      i
        .setTitle("Discover skills")
        .onClick(
          () =>
            void this.inspect("Available skills", [
              ["skills/list", { cwds: [this.plugin.cwd()] }],
            ]),
        ),
    );
    m.addItem((i) =>
      i.setTitle("MCP servers and tools").onClick(
        () =>
          void this.inspect("MCP servers and tools", [
            [
              "mcpServerStatus/list",
              {
                limit: 100,
                detail: "toolsAndAuthOnly",
                ...(this.threadId ? { threadId: this.threadId } : {}),
              },
            ],
          ]),
      ),
    );
    m.showAtMouseEvent(
      new MouseEvent("click", {
        clientX: this.contentEl.getBoundingClientRect().right - 20,
        clientY: this.contentEl.getBoundingClientRect().top + 40,
      }),
    );
  }
  private requireIdle() {
    if (
      this.turnId ||
      this.starting ||
      this.operation ||
      this.pastingImages ||
      this.requestCard
    )
      throw new Error("Stop the current turn before this action.");
  }
  private async review() {
    await this.guard(async () => {
      this.requireIdle();
      this.starting = true;
      this.updateBusy();
      try {
        await this.plugin.client.connect();
        await this.ensureThread();
        await this.plugin.client.request("thread/resume", {
          threadId: this.threadId,
          excludeTurns: true,
          cwd: this.plugin.cwd(),
          ...threadPolicy(this.plugin.settings.access),
        });
        this.turns.beginReview();
        const response: unknown = await this.plugin.client.request(
          "review/start",
          {
            threadId: this.threadId,
            target: { type: "uncommittedChanges" },
            delivery: "inline",
            ...(this.plugin.settings.provider === "claude"
              ? {
                  model: this.plugin.settings.model,
                  effort: this.plugin.settings.effort,
                }
              : {}),
          },
        );
        this.turns.accept(jsonText(jsonRecord(jsonRecord(response).turn).id));
      } finally {
        this.starting = false;
        this.updateBusy();
      }
    });
  }
  private async inspect(title: string, calls: [string, Json][]) {
    await this.guard(async () => {
      await this.plugin.client.connect();
      const results = await Promise.allSettled(
        calls.map(([method, params]) =>
          this.plugin.client.request(method, params),
        ),
      );
      const text = results
        .map(
          (r, i) =>
            `${calls[i][0]}\n${r.status === "fulfilled" ? JSON.stringify(r.value, null, 2) : errorMessage(r.reason)}`,
        )
        .join("\n\n");
      new InfoModal(this.app, title, text).open();
    });
  }
  private async conversationItems() {
    if (!this.paginated || !this.threadId) return [...this.items.values()];
    const turns: Record<string, unknown>[] = [];
    let cursor: string | null = null;
    do {
      const response: unknown = await this.plugin.client.request(
        "thread/turns/list",
        {
          threadId: this.threadId,
          cursor,
          limit: 100,
          sortDirection: "desc",
          itemsView: "full",
        },
      );
      const page = jsonRecord(response);
      if (Array.isArray(page.data)) turns.push(...page.data.map(jsonRecord));
      cursor = typeof page.nextCursor === "string" ? page.nextCursor : null;
    } while (cursor);
    const items = new Map<string, ChatItem>();
    for (const t of turns.reverse())
      for (const value of Array.isArray(t.items) ? t.items : []) {
        const item = chatItem(value);
        if (item) items.set(item.id, item);
      }
    for (const item of this.items.values()) items.set(item.id, item);
    return [...items.values()];
  }
  private async exportNote(latestOnly = false) {
    await this.guard(async () => {
      if (!this.items.size) throw new Error("No conversation to export.");
      const exportItems = latestOnly
        ? [...this.items.values()]
            .filter((i) => i.type === "agentMessage")
            .slice(-1)
        : await this.conversationItems();
      if (!exportItems.length) throw new Error("No response to export.");
      const rawFolder = this.plugin.settings.exportFolder.trim();
      if (isAbsolute(rawFolder))
        throw new Error(
          "Choose a vault-relative export folder in Settings → Connect with AI.",
        );
      const folder = normalizePath(rawFolder);
      if (
        !folder ||
        folder === "." ||
        folder.split("/").includes("..") ||
        isAbsolute(folder)
      )
        throw new Error(
          "Choose a vault-relative export folder in Settings → Connect with AI.",
        );
      if (!this.app.vault.getAbstractFileByPath(folder))
        await this.app.vault.createFolder(folder);
      const date = new Date().toISOString().replace(/[:.]/g, "-");
      const title = (this.title.textContent ?? "Codex")
        .replace(/[\\/:*?"<>|#[\]]/g, "")
        .slice(0, 60);
      const contents = `# ${title}\n\nExported ${new Date().toLocaleString()}\n\nProvider: ${this.plugin.providerLabel}\n\nThread: ${this.threadId}\n\n${exportItems.map((i) => `## ${i.type === "userMessage" ? "You" : i.type === "agentMessage" ? this.plugin.providerLabel : i.type}\n\n${["agentMessage", "userMessage", "plan"].includes(i.type) ? itemText(i) : "```text\n" + itemText(i).replace(/```/g, "ˋˋˋ") + "\n```"}`).join("\n\n")}`;
      const f = await this.app.vault.create(
        `${folder}/${title || "Codex"} ${date}.md`,
        contents,
      );
      await this.app.workspace.getLeaf(false).openFile(f);
      new Notice("Conversation exported");
    });
  }
}
