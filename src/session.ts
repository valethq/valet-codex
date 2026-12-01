import type {
  AgentEvent,
  AgentInteractionRequest,
  AgentInteractionResponse,
  AgentSession,
  Logger,
  ModelOptions,
  ToolSpec,
  ToolSurface,
} from "@valethq/sdk";
import { Channel } from "./channel";
import {
  type ApprovalPolicy,
  type CodexConfig,
  DEFAULT_IDLE_CLOSE_MS,
  type Effort,
  type Sandbox,
} from "./config";
import { mapCompleted, mapNotification, newTurnState, type TurnState } from "./events";
import type { Gate } from "./gate";
import { asEffort, type ModelCatalog } from "./models";
import { threadParams, userInput } from "./params";
import { RpcError } from "./rpc";
import { type CodexServer, gateActive, type ThreadListener } from "./server";
import { codexName, toDynamicResponse, valetName } from "./tools";

type Obj = Record<string, unknown>;
/** How long a new turn waits for an abandoned one to acknowledge its interrupt. */
const SETTLE_MS = 15_000;

export interface SessionInit {
  server: CodexServer;
  gate: Gate;
  cwd: string;
  model: string;
  effort?: string;
  /** Fast mode (the model's fast service tier); unset leaves Codex's default tier. */
  fast?: boolean;
  tools: ToolSurface;
  cfg(): CodexConfig;
  /** Read at each thread load, so a settings change applies without a restart. */
  flags(): { sandbox: Sandbox; approvalPolicy: ApprovalPolicy; hideBuiltinTools: boolean };
  catalog: ModelCatalog;
  log: Logger;
  readBlob(blobId: string): Promise<Uint8Array>;
  /** valet's persona preamble per thread, kept so every start or resume sends the same developer instructions. */
  preamble: { get(threadId: string): string | undefined; set(threadId: string, text: string): void };
  /** The thread id changed because the old one could not be resumed. */
  onThread(threadId: string): void;
  onClose(): void;
}

interface Turn {
  channel: Channel<AgentEvent>;
  state: TurnState;
  aborted: boolean;
  /** turn/interrupt went out; it is sent once. */
  interruptSent: boolean;
  completed: boolean;
  /** Aborts valet tool calls that belong to this turn. */
  tools: AbortController;
  /** Interaction prompts still waiting; declined when the turn ends. */
  asks: Set<(response: AgentInteractionResponse) => void>;
  done: Promise<void>;
  finish(): void;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class CodexSession implements AgentSession, ThreadListener {
  private threadId = "";
  private loaded = false;
  /** A turn was sent, so the thread has a rollout and can be resumed. */
  private used = false;
  private historyLost = false;
  private persona?: string;
  private pendingPersona?: string;
  private model: string;
  private effort?: Effort;
  private fast?: boolean;
  private valetNames = new Set<string>();
  private turn?: Turn;
  private idle?: ReturnType<typeof setTimeout>;
  private lastContext?: number;
  private warned = new Set<string>();

  private constructor(private init: SessionInit) {
    this.model = init.model;
    this.effort = asEffort(init.effort);
    this.fast = init.fast;
  }

  /** `serviceTier` for thread and turn params: the fast tier, null for standard speed, absent for Codex's default. */
  private tier(): { serviceTier?: string | null } {
    if (this.fast === undefined) return {};
    return { serviceTier: this.fast ? this.init.catalog.fastTier(this.model) : null };
  }

  /** Resumes `resumeId` when Codex still has it, otherwise starts a new thread. */
  static async open(init: SessionInit, resumeId?: string): Promise<CodexSession> {
    const s = new CodexSession(init);
    await s.load(resumeId);
    return s;
  }

  get resumeId(): string {
    return this.threadId;
  }

  private async load(resume: string | undefined, persona?: string): Promise<void> {
    const { server, gate, log } = this.init;
    const previous = this.threadId;
    const hadHistory = this.used;
    const conn = await server.connect();
    if (!conn.trust)
      throw new Error("codex did not load valet's tool gate hook, so valet will not start a thread");
    const tools: ToolSpec[] = this.init.tools.list();
    this.valetNames = new Set(tools.map((t) => codexName(t.name)));
    const text = persona ?? (resume ? this.init.preamble.get(resume) : undefined);
    const params = threadParams({
      persona: text,
      cfg: this.init.cfg(),
      cwd: this.init.cwd,
      model: this.model,
      ...this.tier(),
      ...this.init.flags(),
      tools,
      gate,
      trust: conn.trust,
    });
    let id: string | undefined;
    if (resume) {
      try {
        const r = await conn.rpc.request<{ thread: { id: string } }>("thread/resume", {
          threadId: resume,
          excludeTurns: true,
          ...params,
        });
        id = r.thread.id;
        this.used = true;
      } catch (e) {
        log.warn("codex thread could not be resumed, starting a new one", {
          resumeId: resume,
          error: message(e),
        });
      }
    }
    if (!id) this.used = false;
    id ??= (await conn.rpc.request<{ thread: { id: string } }>("thread/start", params)).thread.id;
    const changed = previous !== "" && id !== previous;
    this.threadId = id;
    this.loaded = true;
    this.persona = text;
    if (text) this.init.preamble.set(id, text);
    server.attach(id, this);
    gate.register(id, {
      tools: this.init.tools,
      denyTools: () => this.init.cfg().denyTools ?? [],
      isValetTool: (name) => this.valetNames.has(name),
      denied: (call) => this.denied(call),
    });
    const listed = await conn.rpc.request("hooks/list", { threadId: id }).catch(() => undefined);
    if (!gateActive(listed, gate.command)) {
      await this.unload();
      gate.unregister(id);
      throw new Error("valet's tool gate is not active in the codex thread (hooks disabled or not trusted)");
    }
    if (changed) {
      gate.unregister(previous);
      this.historyLost ||= hadHistory;
      this.init.onThread(id);
    }
  }

  private async unload(): Promise<void> {
    clearTimeout(this.idle);
    if (!this.threadId) return;
    const wasLoaded = this.loaded;
    this.loaded = false;
    this.init.server.detach(this.threadId);
    if (!wasLoaded) return;
    const conn = await this.init.server.connect().catch(() => undefined);
    await conn?.rpc.request("thread/unsubscribe", { threadId: this.threadId }).catch(() => undefined);
  }

  private armIdle(): void {
    clearTimeout(this.idle);
    const ms = this.init.cfg().idleCloseMs ?? DEFAULT_IDLE_CLOSE_MS;
    if (!ms || !this.loaded || this.turn) return;
    this.idle = setTimeout(() => {
      this.init.log.info("unloading idle codex thread; the next prompt resumes it", {
        thread: this.threadId,
      });
      void this.unload();
    }, ms);
    this.idle.unref?.();
  }

  async setModel(model: string, options: ModelOptions): Promise<void> {
    this.model = model;
    this.effort = asEffort(options.effort);
    this.fast = options.fast;
  }

  async close(): Promise<void> {
    const t = this.turn;
    if (t && !t.completed) {
      await this.interrupt(t);
      for (const callId of t.state.openTools)
        t.channel.push({ type: "tool-end", callId, status: "cancelled" });
      t.channel.push({ type: "finish", reason: "cancelled" });
      this.complete(t);
    }
    await this.unload();
    this.init.gate.unregister(this.threadId);
    this.init.onClose();
  }

  /** A notice from outside the turn stream (rate limits); dropped when no turn is running. */
  notice(event: AgentEvent): void {
    const t = this.turn;
    if (t && !t.completed) t.channel.push(event);
  }

  async *prompt(
    input: Parameters<AgentSession["prompt"]>[0],
    signal: AbortSignal,
  ): AsyncIterable<AgentEvent> {
    if (input.preamble) this.pendingPersona = input.preamble;
    const summary = this.init.cfg().reasoningSummary ?? "auto";
    yield* this.run(
      async (rpc) => {
        const reseeded = this.historyLost && input.reseed;
        const content = reseeded ? await reseeded() : input.content;
        const items = await userInput(content, this.init.readBlob);
        const r = await rpc.request("turn/start", {
          threadId: this.threadId,
          input: items,
          model: this.model,
          ...(this.effort && { effort: this.effort }),
          ...this.tier(),
          summary,
        });
        this.used = true;
        this.historyLost = false;
        return r;
      },
      signal,
      input.reseed !== undefined,
    );
  }

  /** Codex compacts as a turn of its own and reports it as a `contextCompaction` item. */
  compact(instructions: string | undefined, signal: AbortSignal): AsyncIterable<AgentEvent> {
    // spec-gap: Codex's thread/compact/start takes no instructions, so they are dropped.
    if (instructions) this.init.log.debug("codex compaction ignores instructions", { instructions });
    return this.run((rpc) => rpc.request("thread/compact/start", { threadId: this.threadId }), signal);
  }

  private async ensureLoaded(canReseed: boolean) {
    const next = this.pendingPersona;
    this.pendingPersona = undefined;
    if (next && next !== this.persona) {
      // Developer instructions are set when a thread starts or resumes. A thread with no turn has no rollout to
      // resume, so it is replaced; one with turns is resumed with the new text.
      const old = this.threadId;
      await this.unload();
      await this.load(this.used ? old : undefined, next);
    } else if (!this.loaded) {
      await this.load(this.used ? this.threadId : undefined, this.persona);
    }
    if (this.historyLost && !canReseed)
      this.turn?.channel.push({
        type: "notice",
        level: "warning",
        text: "Codex could not resume its thread, so this turn starts without the earlier context.",
      });
    return (await this.init.server.connect()).rpc;
  }

  /** Waits for an abandoned turn to stop, so its events can't bleed into the next one. */
  private async settle(): Promise<void> {
    const t = this.turn;
    if (!t || t.completed) return;
    await this.interrupt(t);
    await Promise.race([t.done, Bun.sleep(SETTLE_MS)]);
    if (!t.completed) this.complete(t);
  }

  private async interrupt(t: Turn): Promise<void> {
    t.aborted = true;
    t.tools.abort();
    for (const ask of t.asks) ask({ type: "option", optionId: "deny" });
    t.asks.clear();
    const turnId = t.state.turnId;
    if (!turnId || !this.loaded || t.interruptSent) return;
    t.interruptSent = true;
    const conn = await this.init.server.connect().catch(() => undefined);
    await conn?.rpc.request("turn/interrupt", { threadId: this.threadId, turnId }).catch(() => undefined);
  }

  private complete(t: Turn): void {
    if (t.completed) return;
    t.completed = true;
    for (const ask of t.asks) ask({ type: "option", optionId: "deny" });
    t.asks.clear();
    t.channel.end();
    t.finish();
    if (this.turn === t) this.turn = undefined;
  }

  private async *run(
    start: (rpc: Awaited<ReturnType<CodexSession["ensureLoaded"]>>) => Promise<unknown>,
    signal: AbortSignal,
    canReseed = false,
  ): AsyncIterable<AgentEvent> {
    clearTimeout(this.idle);
    await this.settle();
    let finish!: () => void;
    const t: Turn = {
      channel: new Channel(),
      state: newTurnState(this.lastContext, this.warned),
      aborted: false,
      interruptSent: false,
      completed: false,
      tools: new AbortController(),
      asks: new Set(),
      done: new Promise<void>((r) => {
        finish = r;
      }),
      finish: () => finish(),
    };
    this.turn = t;
    const abort = () => void this.interrupt(t);
    signal.addEventListener("abort", abort, { once: true });
    try {
      try {
        const rpc = await this.ensureLoaded(canReseed);
        if (signal.aborted) {
          this.complete(t);
          yield { type: "finish", reason: "cancelled" };
          return;
        }
        const r = (await start(rpc)) as { turn?: { id?: string } } | undefined;
        t.state.turnId ??= r?.turn?.id;
        if (t.aborted) void this.interrupt(t);
      } catch (e) {
        this.complete(t);
        for await (const ev of t.channel) yield ev;
        yield { type: "finish", reason: "error", error: message(e) };
        return;
      }
      for await (const ev of t.channel) yield ev;
    } finally {
      signal.removeEventListener("abort", abort);
      if (!t.completed) void this.interrupt(t);
      this.armIdle();
    }
  }

  // ---- ThreadListener ----

  notify(method: string, params: Obj): void {
    const t = this.turn;
    if (!t || t.completed) return;
    const turnId = typeof params.turnId === "string" ? params.turnId : (params.turn as Obj | undefined)?.id;
    if (t.state.turnId && typeof turnId === "string" && turnId !== t.state.turnId) return;
    if (method === "turn/completed") {
      for (const ev of mapCompleted(params, t.state, t.aborted)) t.channel.push(ev);
      this.finished(t);
      return;
    }
    for (const ev of mapNotification(method, params, t.state, t.aborted, (text) => this.steer(t, text)))
      t.channel.push(ev);
    if (method === "turn/started" && t.aborted) void this.interrupt(t);
  }

  private async steer(t: Turn, text: string): Promise<boolean> {
    const expectedTurnId = t.state.turnId;
    if (this.turn !== t || t.aborted || !expectedTurnId) return false;
    const { rpc } = await this.init.server.connect();
    if (this.turn !== t || t.aborted) return false;
    try {
      await rpc.request("turn/steer", {
        threadId: this.threadId,
        expectedTurnId,
        input: [{ type: "text", text, text_elements: [] }],
      });
      return true;
    } catch (error) {
      if (this.turn !== t || t.aborted) return false;
      if (
        error instanceof RpcError &&
        /no active turn|expected (?:active )?turn|turn id mismatch|active turn already ended/i.test(
          error.message,
        )
      )
        return false;
      throw error;
    }
  }

  lost(error: Error): void {
    this.loaded = false;
    const t = this.turn;
    if (!t || t.completed) return;
    for (const callId of t.state.openTools) t.channel.push({ type: "tool-end", callId, status: "error" });
    t.channel.push({ type: "finish", reason: "error", error: `codex app-server stopped: ${error.message}` });
    this.complete(t);
  }

  async request(method: string, params: Obj): Promise<unknown> {
    switch (method) {
      case "item/tool/call":
        return this.callTool(params);
      case "item/commandExecution/requestApproval": {
        const what = typeof params.command === "string" ? params.command : "a command";
        const ok = await this.askPermission(String(params.itemId), withReason(`Run ${what}`, params.reason), {
          command: params.command,
          reason: params.reason,
        });
        return { decision: ok ? "accept" : "decline" };
      }
      case "item/fileChange/requestApproval": {
        const ok = await this.askPermission(
          String(params.itemId),
          withReason("Apply file changes", params.reason),
          {
            changes: params.changes ?? params.files ?? params.input,
            reason: params.reason,
          },
        );
        return { decision: ok ? "accept" : "decline" };
      }
      case "item/permissions/requestApproval": {
        const ok = await this.askPermission(
          String(params.itemId),
          withReason("Grant extra permissions", params.reason),
          { permissions: params.permissions, reason: params.reason },
          "Allow for this turn",
        );
        return { permissions: ok ? granted(params.permissions) : {}, scope: "turn" };
      }
      case "item/tool/requestUserInput":
        return { answers: await this.askUserInput(params) };
      case "mcpServer/elicitation/request":
        return this.askElicitation(params);
      default:
        throw new RpcError(-32601, `valet does not handle ${method}`);
    }
  }

  private finished(t: Turn): void {
    const st = t.state;
    this.lastContext = st.contextTokens;
    if (st.contextWindow) this.init.catalog.learnWindow(this.model, st.contextWindow);
    const prompt = st.inputTokens;
    this.init.log.info("codex turn", {
      thread: this.threadId,
      model: this.model,
      cache: {
        input: prompt,
        cached: st.cachedTokens,
        output: st.outputTokens,
        hitRatio: prompt ? Math.round((st.cachedTokens / prompt) * 1000) / 1000 : 0,
      },
    });
    this.complete(t);
  }

  private interact(request: AgentInteractionRequest): Promise<AgentInteractionResponse> {
    const t = this.turn;
    const denied: AgentInteractionResponse = { type: "option", optionId: "deny" };
    if (!t || t.completed || t.aborted) return Promise.resolve(denied);
    return new Promise<AgentInteractionResponse>((resolve) => {
      const respond = (response: AgentInteractionResponse) => {
        if (!t.asks.delete(respond)) return;
        resolve(response);
      };
      t.asks.add(respond);
      t.channel.push({ type: "interaction", request, respond });
    });
  }

  private async askPermission(
    callId: string,
    title: string,
    detail: unknown,
    allowLabel = "Allow",
  ): Promise<boolean> {
    const response = await this.interact({
      kind: "permission",
      title,
      summary: title,
      callId,
      detail,
      options: [
        { id: "allow", label: allowLabel, tone: "allow", persistence: "once" },
        { id: "deny", label: "Deny", tone: "deny", persistence: "once" },
      ],
    });
    return response.type === "option" && response.optionId === "allow";
  }

  /** Codex's tool input questions are not one fixed schema across versions; map the common option/text shapes. */
  private async askUserInput(params: Obj): Promise<Obj> {
    const questions = Array.isArray(params.questions) ? (params.questions as Obj[]) : [];
    const answers: Obj = {};
    for (const [index, question] of questions.entries()) {
      const id = String(question.id ?? question.key ?? `q${index + 1}`);
      const text = String(question.question ?? question.title ?? question.prompt ?? "Answer this question");
      const rawOptions = Array.isArray(question.options) ? (question.options as unknown[]) : [];
      const options = rawOptions.map((option, i) =>
        typeof option === "string"
          ? { id: option, label: option, tone: "neutral" as const }
          : {
              id: String(
                (option as Obj).id ?? (option as Obj).value ?? (option as Obj).label ?? `option${i + 1}`,
              ),
              label: String(
                (option as Obj).label ?? (option as Obj).id ?? (option as Obj).value ?? `Option ${i + 1}`,
              ),
              tone: "neutral" as const,
            },
      );
      const response = await this.interact({
        kind: "question",
        title: text,
        summary: text,
        callId: String(params.itemId ?? id),
        detail: question,
        ...(options.length ? { options } : {}),
      });
      const value =
        response.type === "option"
          ? response.optionId
          : response.type === "text"
            ? response.text
            : JSON.stringify(response.values);
      answers[id] = { answers: [value] };
    }
    return answers;
  }

  private async askElicitation(params: Obj): Promise<Obj> {
    const message = String(params.message ?? params.title ?? "Input requested");
    const schema = (params.requestedSchema ?? params.requested_schema ?? params.schema) as
      | Record<string, unknown>
      | undefined;
    const response = await this.interact({
      kind: "input",
      title: message,
      summary: message,
      detail: params,
      ...(schema ? { inputSchema: schema } : {}),
      options: [{ id: "deny", label: "Decline", tone: "deny" }],
    });
    if (response.type === "values") return { action: "accept", content: response.values, _meta: null };
    if (response.type === "text") return { action: "accept", content: { text: response.text }, _meta: null };
    return { action: "decline", content: null, _meta: null };
  }

  private async callTool(params: Obj): Promise<unknown> {
    const t = this.turn;
    const tool = String(params.tool ?? "");
    const name = params.namespace ? undefined : valetName(tool);
    if (name === undefined)
      return { contentItems: [{ type: "inputText", text: `unknown tool "${tool}"` }], success: false };
    const signal = t && !t.completed ? t.tools.signal : AbortSignal.abort();
    const result = await this.init.tools.call(name, params.arguments ?? {}, {
      callId: String(params.callId ?? ""),
      signal,
    });
    return toDynamicResponse(result, this.init.readBlob);
  }

  private denied(call: { callId: string; name: string; input: unknown; reason: string }): void {
    const t = this.turn;
    if (!t || t.completed) return;
    const command = (call.input as Obj | undefined)?.command;
    t.channel.push({
      type: "tool-start",
      callId: call.callId,
      name: call.name,
      ...(typeof command === "string" && { title: command.slice(0, 120) }),
      input: call.input,
    });
    t.channel.push({
      type: "tool-end",
      callId: call.callId,
      status: "error",
      output: `Denied: ${call.reason}`,
    });
  }
}

function withReason(title: string, reason: unknown): string {
  return typeof reason === "string" && reason ? `${title} (${reason})` : title;
}

/** Grants exactly what was requested; Codex rejects null members in the reply. */
function granted(requested: unknown): Obj {
  const r = (requested ?? {}) as Obj;
  return Object.fromEntries(Object.entries(r).filter(([, v]) => v !== null && v !== undefined));
}
