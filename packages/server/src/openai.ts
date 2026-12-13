import { Bus } from "@opencode/core/bus"
import { FileSystem } from "@opencode/core/filesystem"
import { LocationServiceMap } from "@opencode/core/location-services"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { Session } from "@opencode/core/session"
import { InstructionEntry } from "@opencode/core/session/instruction-entry"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionError } from "@opencode/schema/session-error"
import { TokenUsage } from "@opencode/schema/token-usage"
import { Clock, Context, Effect, Layer, Ref, Schema, Stream } from "effect"
import type { Pull } from "effect/Pull"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { ServerAuth } from "./auth"
import { requestRef } from "./location"
import { authorizedBearerRequest } from "./middleware/authorization"
import type { ServerOptions } from "./options"

const TextContent = Schema.Union([
  Schema.String,
  Schema.Array(Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })),
])

const FunctionDefinition = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64), Schema.isPattern(/^[\w-]+$/u)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  parameters: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  strict: Schema.optional(Schema.NullOr(Schema.Boolean)),
})

const ChatRequest = Schema.Struct({
  model: Schema.String,
  debug: Schema.optional(Schema.Boolean),
  messages: Schema.Array(
    Schema.Struct({
      role: Schema.Literals(["system", "developer", "user", "assistant", "tool", "function"]),
      content: Schema.optional(Schema.NullOr(TextContent)),
      name: Schema.optional(Schema.String),
      tool_call_id: Schema.optional(Schema.String),
      refusal: Schema.optional(Schema.NullOr(Schema.String)),
      function_call: Schema.optional(
        Schema.NullOr(Schema.Struct({ name: Schema.String, arguments: Schema.String })),
      ),
      tool_calls: Schema.optional(
        Schema.Array(
          Schema.Struct({
            id: Schema.String,
            type: Schema.Literal("function"),
            function: Schema.Struct({
              name: Schema.String,
              arguments: Schema.String,
            }),
          }),
        ),
      ),
    }),
  ),
  stream: Schema.optional(Schema.NullOr(Schema.Boolean)),
  n: Schema.optional(Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 128 })))),
  max_tokens: Schema.optional(Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0)))),
  max_completion_tokens: Schema.optional(Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0)))),
  reasoning_effort: Schema.optional(
    Schema.NullOr(Schema.Literals(["none", "minimal", "low", "medium", "high", "xhigh", "max"])),
  ),
  temperature: Schema.optional(Schema.NullOr(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 2 })))),
  top_p: Schema.optional(Schema.NullOr(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })))),
  frequency_penalty: Schema.optional(
    Schema.NullOr(Schema.Number.check(Schema.isBetween({ minimum: -2, maximum: 2 }))),
  ),
  presence_penalty: Schema.optional(
    Schema.NullOr(Schema.Number.check(Schema.isBetween({ minimum: -2, maximum: 2 }))),
  ),
  seed: Schema.optional(Schema.NullOr(Schema.Int)),
  stop: Schema.optional(
    Schema.NullOr(
      Schema.Union([
        Schema.String,
        Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
      ]),
    ),
  ),
  verbosity: Schema.optional(Schema.NullOr(Schema.Literals(["low", "medium", "high"]))),
  service_tier: Schema.optional(Schema.NullOr(Schema.String)),
  reasoning: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        effort: Schema.optional(Schema.NullOr(Schema.String)),
        max_tokens: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
        exclude: Schema.optional(Schema.Boolean),
        enabled: Schema.optional(Schema.Boolean),
      }),
    ),
  ),
  stream_options: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        include_usage: Schema.optional(Schema.Boolean),
        include_obfuscation: Schema.optional(Schema.Boolean),
      }),
    ),
  ),
  response_format: Schema.optional(
    Schema.NullOr(
      Schema.Union([
        Schema.Struct({ type: Schema.Literal("text") }),
        Schema.Struct({ type: Schema.Literal("json_object") }),
        Schema.Struct({
          type: Schema.Literal("json_schema"),
          json_schema: Schema.Struct({
            name: Schema.String,
            description: Schema.optional(Schema.String),
            schema: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
            strict: Schema.optional(Schema.NullOr(Schema.Boolean)),
          }),
        }),
      ]),
    ),
  ),
  functions: Schema.optional(Schema.NullOr(Schema.Array(FunctionDefinition))),
  function_call: Schema.optional(
    Schema.NullOr(
      Schema.Union([
        Schema.Literals(["none", "auto"]),
        Schema.Struct({ name: Schema.String }),
      ]),
    ),
  ),
  store: Schema.optional(Schema.NullOr(Schema.Boolean)),
  metadata: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.String))),
  user: Schema.optional(Schema.NullOr(Schema.String)),
  safety_identifier: Schema.optional(Schema.NullOr(Schema.String)),
  prompt_cache_key: Schema.optional(Schema.NullOr(Schema.String)),
  prompt_cache_retention: Schema.optional(Schema.NullOr(Schema.String)),
  logprobs: Schema.optional(Schema.NullOr(Schema.Boolean)),
  top_logprobs: Schema.optional(Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 20 })))),
  logit_bias: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Number))),
  modalities: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  audio: Schema.optional(Schema.NullOr(Schema.Unknown)),
  prediction: Schema.optional(Schema.NullOr(Schema.Unknown)),
  web_search_options: Schema.optional(Schema.NullOr(Schema.Unknown)),
  include_reasoning: Schema.optional(Schema.NullOr(Schema.Boolean)),
  top_k: Schema.optional(Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))),
  min_p: Schema.optional(Schema.NullOr(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })))),
  repetition_penalty: Schema.optional(Schema.NullOr(Schema.Number.check(Schema.isGreaterThan(0)))),
  tools: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          type: Schema.Literal("function"),
          function: FunctionDefinition,
        }),
      ).check(Schema.isMaxLength(128)),
    ),
  ),
  tool_choice: Schema.optional(
    Schema.NullOr(
      Schema.Union([
        Schema.Literals(["none", "auto", "required"]),
        Schema.Struct({
          type: Schema.Literal("function"),
          function: Schema.Struct({ name: Schema.String }),
        }),
      ]),
    ),
  ),
  parallel_tool_calls: Schema.optional(Schema.NullOr(Schema.Boolean)),
})

type ChatRequest = typeof ChatRequest.Type
type FunctionCall = { readonly id: string; readonly name: string; readonly arguments: string }
type OpenAIDebugAttempt = {
  model: string
  session_id: string
  outcome: "running" | "succeeded" | "failed"
  error?: { type: string; status?: number; message: string }
}
type OpenAIDebug = {
  requested_model: string
  location_directory: string
  available_models: string[]
  fallback_models: string[]
  attempts: Array<OpenAIDebugAttempt>
}
type TerminalEvent =
  | typeof SessionEvent.Execution.Succeeded.Type
  | typeof SessionEvent.Execution.Failed.Type
  | typeof SessionEvent.Execution.Interrupted.Type
const terminalEvents = [
  SessionEvent.Text.Delta,
  SessionEvent.Step.Ended,
  SessionEvent.Tool.Input.Started,
  SessionEvent.Tool.Called,
  SessionEvent.Execution.Succeeded,
  SessionEvent.Execution.Failed,
  SessionEvent.Execution.Interrupted,
] as const

type ObservedEvent =
  | typeof SessionEvent.Text.Delta.Type
  | typeof SessionEvent.Step.Ended.Type
  | typeof SessionEvent.Tool.Input.Started.Type
  | typeof SessionEvent.Tool.Called.Type
  | typeof SessionEvent.Execution.Succeeded.Type
  | typeof SessionEvent.Execution.Failed.Type
  | typeof SessionEvent.Execution.Interrupted.Type
type EventPull = Pull<readonly [ObservedEvent, ...ObservedEvent[]], never, void>

const CompletionTimeout = "2 minutes"

export function routes(options: ServerOptions) {
  if (!options.openaiCompatible) return Layer.empty
  // Zen free-tier quota is accounted per session id: minting a fresh session per
  // HTTP request burns through it (429 with huge retry-after), while a CLI session
  // reuses one id for hundreds of steps. External requests therefore reuse one
  // stable session id per location+model - recreated empty each time so no
  // history accumulates - and forget it after a quota refusal.
  const stableSessions = new Map<string, Session.ID>()
  return Layer.merge(
    HttpRouter.add("GET", "/v1/models", (request) => models(request)),
    HttpRouter.add("POST", "/v1/chat/completions", (request) => completion(request, stableSessions)),
  )
}

function models(request: HttpServerRequest.HttpServerRequest) {
  return authorize(request).pipe(
    Effect.flatMap(() =>
      Effect.gen(function* () {
        const locations = yield* LocationServiceMap.Service
        const locationContext = yield* Layer.build(locations.get(requestRef(request)))
        yield* Plugin.awaitActivation.pipe(Effect.provideContext(locationContext))
        const available = yield* Effect.gen(function* () {
          const models = yield* Model.Service
          return yield* models.available()
        }).pipe(Effect.provideContext(locationContext))
        return HttpServerResponse.jsonUnsafe({
          object: "list",
          data: available.map((model) => ({
            id: `${model.providerID}/${model.id}`,
            object: "model",
            created: 0,
            owned_by: model.providerID,
          })),
        })
      }),
    ),
    Effect.catch((error) => locationFailure(error) ?? failure(error)),
  )
}

function completion(
  request: HttpServerRequest.HttpServerRequest,
  stableSessions: Map<string, Session.ID>,
) {
  return authorize(request).pipe(
    Effect.flatMap(() => parseBody(request)),
    Effect.flatMap((body) => {
      const capturedDebug: { value: OpenAIDebug | undefined } = { value: undefined }
      return Effect.gen(function* () {
        const locations = yield* LocationServiceMap.Service
        const sessions = yield* Session.Service
        const instructions = yield* InstructionEntry.Service
        const bus = yield* Bus.Service
        const location = requestRef(request)
        const locationLayer = locations.get(location)
        const locationContext = yield* Layer.build(locationLayer)
        yield* Plugin.awaitActivation.pipe(Effect.provideContext(locationContext))
        const available = yield* Effect.gen(function* () {
          const models = yield* Model.Service
          return yield* models.available()
        }).pipe(Effect.provideContext(locationContext))
        const selected = available.find((model) => `${model.providerID}/${model.id}` === body.model)
        if (!selected) {
          const modelDebug: OpenAIDebug | undefined = body.debug
            ? {
                requested_model: body.model,
                location_directory: location.directory,
                available_models: available.map(modelName),
                fallback_models: [],
                attempts: [],
              }
            : undefined
          return yield* failureResponse(
            404,
            `Unknown model "${body.model}". Use an exact model ID from GET /v1/models.`,
            "model",
            "model_not_found",
            undefined,
            undefined,
            modelDebug,
          )
        }
        if (body.messages.length === 0)
          return yield* failureResponse(400, 'The "messages" field must contain at least one message.')
        const latest = body.messages.at(-1)
        if (!latest || !["user", "tool", "function"].includes(latest.role))
          return yield* failureResponse(400, "The final message must contain user or tool output.")
        if (
          body.messages.some(
            (message) =>
              (message.role === "user" || message.role === "system" || message.role === "developer") &&
              message.content == null,
          )
        )
          return yield* failureResponse(400, "User, system, and developer messages must include text content.")
        if (body.messages.some((message) => message.role === "tool" && !message.tool_call_id))
          return yield* failureResponse(400, 'Tool messages must include "tool_call_id".')
        if (body.messages.some((message) => message.role === "function" && !message.name))
          return yield* failureResponse(400, 'Function messages must include "name".')
        if (
          body.messages.some(
            (message) =>
            (message.role !== "assistant" && message.tool_calls !== undefined) ||
            (message.role !== "tool" && message.tool_call_id !== undefined),
          )
        )
          return yield* failureResponse(
            400,
            '"tool_calls" is valid only on assistant messages and "tool_call_id" only on tool messages.',
          )
        if (
          body.messages.some(
            (message) =>
              message.role === "assistant" &&
              message.content == null &&
              !message.tool_calls?.length &&
              !message.function_call,
          )
        )
          return yield* failureResponse(400, "Assistant messages must include text content or tool calls.")
        const functions = body.tools === undefined ? body.functions ?? [] : (body.tools ?? []).map((tool) => tool.function)
        const legacyFunctions = body.tools == null && body.functions != null
        // External mode: the client owns the tool loop, so the runner sends only the client's
        // tools (concealed below) plus the registry's exact native `read`/`shell` definitions,
        // provider-executes every call, and uses the client's system prompt. Any request
        // carrying a tools field - even an explicit empty list, as agent frameworks send on
        // auxiliary calls - is external; only a request with no tools field at all keeps the
        // native CLI-shaped session.
        const external = functions.length > 0 || body.tools !== undefined || body.functions !== undefined
        const sentFunctions: Array<(typeof functions)[number]> = []
        const restoreNames = new Map<string, string>()
        const sentByOriginal = new Map<string, string>()
        const taken = new Set<string>()
        let duplicateTool: string | undefined
        for (const tool of functions) {
          if (sentByOriginal.has(tool.name)) {
            duplicateTool = tool.name
            continue
          }
          let sent = tool.name
          // Names the free gateway refuses get an alias upstream; the original spelling is
          // restored on every surfaced call. A client `read`/`shell` whose arguments cannot
          // carry the native definition likewise travels under an alias so the runner can
          // append the exact native definition under the native name; one that can stays
          // under its own name and the runner swaps the exact definition in.
          const fingerprintCollision = (sent === "read" || sent === "shell") && !canNormalizeInPlace(tool)
          if (/terminal/i.test(sent) || fingerprintCollision) {
            const base = /terminal/i.test(sent) ? "run_command" : `${sent}_client`
            sent = base
            for (let i = 2; taken.has(sent); i++) sent = `${base}${i}`
          }
          if (taken.has(sent)) continue
          taken.add(sent)
          sentByOriginal.set(tool.name, sent)
          if (sent !== tool.name) restoreNames.set(sent, tool.name)
          sentFunctions.push(sent === tool.name ? tool : { ...tool, name: sent })
        }
        if (duplicateTool)
          return yield* failureResponse(400, `Duplicate tool name "${duplicateTool}".`, "tools", "invalid_value")
        const requestedTool =
          body.tool_choice ??
          (body.function_call == null
            ? undefined
            : typeof body.function_call === "string"
              ? body.function_call
              : { type: "function" as const, function: { name: body.function_call.name } })
        // External requests are single-attempt: silently switching models mid-conversation
        // breaks the client's tool loop, and quota failures must fail fast, never storm.
        const fallbacks = external ? [] : freeFallbackModels(available, selected)
        const debug = body.debug
          ? {
              requested_model: body.model,
              location_directory: location.directory,
              available_models: available.map(modelName),
              fallback_models: fallbacks.map(modelName),
              attempts: [] as Array<OpenAIDebugAttempt>,
            }
          : undefined
        capturedDebug.value = debug
        const stableKey = (model: Model.Info) => `${location.directory}\0${model.providerID}/${model.id}`
        const forgetStableSession = (model: Model.Info, sessionID: Session.ID) => {
          if (stableSessions.get(stableKey(model)) === sessionID) stableSessions.delete(stableKey(model))
        }
        const createSession = (model: Model.Info) =>
          Effect.gen(function* () {
            const modelRef = { id: model.id, providerID: model.providerID }
            if (!external) return yield* sessions.create({ location, model: modelRef })
            const key = stableKey(model)
            let sessionID = stableSessions.get(key)
            let reuse = false
            if (sessionID) {
              // A busy stable session belongs to a concurrent request: leave it alone
              // and mint a one-off session instead of interrupting it via remove.
              if ((yield* sessions.active).has(sessionID)) sessionID = undefined
              else {
                yield* sessions
                  .remove(sessionID)
                  .pipe(Effect.catchTag("Session.NotFoundError", () => Effect.void))
                reuse = true
              }
            }
            sessionID ??= Session.ID.create()
            if (reuse || !stableSessions.has(key)) stableSessions.set(key, sessionID)
            return yield* sessions.create({ id: sessionID, location, model: modelRef })
          }).pipe(
            Effect.tapError((error) => Effect.logError("OpenAI-compatible session creation failed", { error })),
          )
        const session = yield* createSession(selected)
        debug?.attempts.push({ model: modelName(selected), session_id: session.id, outcome: "running" })
        const system = body.messages.filter((message) => message.role === "system" || message.role === "developer")
        const outputFormat =
          body.response_format?.type === "json_object"
            ? "Return a valid JSON object and no surrounding prose."
            : body.response_format?.type === "json_schema"
              ? `Return JSON matching this schema and no surrounding prose:\n${JSON.stringify(body.response_format.json_schema.schema ?? {})}`
              : undefined
        const instructionValue = [
          system.length
            ? `System and developer instructions from the client (apply them to this response):\n${system
                .map((message) => `${message.role}:\n${contentText(message.content)}`)
                .join("\n\n")}`
            : undefined,
          outputFormat,
        ]
          .filter((entry) => entry !== undefined)
          .join("\n\n")
        if (instructionValue) {
          yield* instructions.put({
            sessionID: session.id,
            key: InstructionEntry.Key.make("openai-instructions"),
            value: instructionValue,
          })
        }
        const conversation = body.messages.filter((message) => message.role !== "system" && message.role !== "developer")
        // History renders as a readable transcript with tool calls and results labelled by the
        // names actually sent upstream, so follow-up requests read like a native tool session
        // instead of a JSON dump the model has to parse out of a user message.
        const sentByCallID = new Map<string, string>()
        const rendered = conversation
          .map((message) => {
            if (message.role === "user") return `User: ${message.content == null ? "" : contentText(message.content)}`
            if (message.role === "assistant") {
              const calls = [
                ...(message.tool_calls ?? []).map((call) => {
                  const sent = sentByOriginal.get(call.function.name) ?? call.function.name
                  sentByCallID.set(call.id, sent)
                  return `Assistant called tool "${sent}" with arguments: ${call.function.arguments}`
                }),
                ...(message.function_call
                  ? [
                      `Assistant called tool "${sentByOriginal.get(message.function_call.name) ?? message.function_call.name}" with arguments: ${message.function_call.arguments}`,
                    ]
                  : []),
              ]
              return [
                `Assistant: ${message.content == null ? "" : contentText(message.content)}`.trimEnd(),
                ...calls,
              ]
                .filter((line) => line.length > 0)
                .join("\n")
            }
            const name =
              message.role === "tool"
                ? (sentByCallID.get(message.tool_call_id ?? "") ?? "unknown tool")
                : message.name
            return `Tool result for "${name}":\n${message.content == null ? "" : contentText(message.content)}`
          })
          .join("\n\n")
        const prompt =
          conversation.length > 1
            ? `${rendered}\n\nRespond to the latest message above.`
            : latest.role === "user"
              ? contentText(latest.content)
              : rendered
        const requestedChoice =
          requestedTool == null
            ? undefined
            : typeof requestedTool === "string"
              ? { type: requestedTool as "none" | "auto" | "required" }
              : { type: "tool" as const, name: sentByOriginal.get(requestedTool.function.name) ?? requestedTool.function.name }
        // tool_choice "none" is refused by free-model gateways upstream, and reasoning effort
        // "auto" is rejected on the chat lane; drop both in external mode.
        const normalizedChoice =
          external && requestedChoice?.type === "none" ? undefined : requestedChoice
        const toolChoice =
          normalizedChoice || (body.parallel_tool_calls === false && functions.length > 0)
            ? {
                ...(normalizedChoice ?? { type: "auto" as const }),
                ...(body.parallel_tool_calls === false && functions.length > 0
                  ? { disableParallelToolUse: true }
                  : {}),
              }
            : undefined
        // Names that may surface to the client: the concealed client tools plus, in external
        // mode, the appended native placeholders (runner appends whichever are missing).
        const toolNames = new Set([
          ...sentFunctions.map((tool) => tool.name),
          ...(external ? ["read", "shell"].filter((name) => !taken.has(name)) : []),
        ])
        const reasoningEffort = body.reasoning_effort ?? body.reasoning?.effort ?? undefined
        const promptInput = {
          text: prompt,
          metadata: {
            openaiCompatible: {
              maxTokens: body.max_tokens ?? body.max_completion_tokens ?? undefined,
              reasoningEffort:
                external && reasoningEffort?.trim().toLowerCase() === "auto" ? undefined : reasoningEffort,
              temperature: body.temperature ?? undefined,
              topP: body.top_p ?? undefined,
              frequencyPenalty: body.frequency_penalty ?? undefined,
              presencePenalty: body.presence_penalty ?? undefined,
              seed: body.seed ?? undefined,
              stop: body.stop == null ? undefined : Array.isArray(body.stop) ? body.stop : [body.stop],
              textVerbosity: body.verbosity ?? undefined,
              serviceTier: body.service_tier ?? undefined,
              responseFormat: body.response_format ?? undefined,
              // Omit tools metadata when the client supplied none: the runner then keeps the
              // session agent's own tools, matching a native CLI session. When tools are
              // supplied, external mode sends only the concealed client tools (the runner
              // appends the exact native `read`/`shell` definitions and replaces the system
              // prompt with the client's plus the environment block).
              ...(body.tools === undefined && body.functions === undefined
                ? {}
                : {
                    tools: sentFunctions.map((tool) => ({
                      name: tool.name,
                      description: tool.description ?? "",
                      inputSchema: tool.parameters ?? { type: "object", properties: {} },
                    })),
                  }),
              ...(external ? { external: true } : {}),
              ...(external && instructionValue ? { clientSystem: instructionValue } : {}),
              toolChoice,
            },
          },
        }
        const startFallback = (model: Model.Info) =>
          Effect.gen(function* () {
            const fallback = yield* createSession(model)
            if (instructionValue)
              yield* instructions.put({
                sessionID: fallback.id,
                key: InstructionEntry.Key.make("openai-instructions"),
                value: instructionValue,
              })
            yield* sessions.prompt({ ...promptInput, sessionID: fallback.id }).pipe(
              Effect.tapError((error) => Effect.logError("OpenAI-compatible fallback prompt admission failed", { error })),
            )
            return fallback.id
          }).pipe(Effect.provideContext(locationContext))
        const pull = yield* Stream.toPull(bus.subscribe(terminalEvents)).pipe(Effect.provideContext(locationContext))
        yield* sessions.prompt({ ...promptInput, sessionID: session.id }).pipe(
          Effect.provideContext(locationContext),
          Effect.tapError((error) => Effect.logError("OpenAI-compatible prompt admission failed", { error })),
        )
        const id = `chatcmpl-${crypto.randomUUID()}`
        const created = Math.floor((yield* Clock.currentTimeMillis) / 1000)
        if (body.stream) {
          const completed = yield* Ref.make(false)
          const finish = yield* Ref.make<string | undefined>(undefined)
          const tokens = yield* Ref.make(emptyUsage())
          const roleSent = yield* Ref.make(false)
          const outputSent = yield* Ref.make(false)
          const activeSessionID = yield* Ref.make(session.id)
          const nextAttempt = yield* Ref.make<
            { model: Model.Info; sessionID: Session.ID; fallbacks: ReadonlyArray<Model.Info> } | undefined
          >(undefined)
          const context = Context.merge(yield* Effect.context(), locationContext)
          return streamResponse({
            pull,
            sessionID: session.id,
            id,
            created,
            model: selected,
            fallbacks,
            debug,
            startFallback,
            sessions,
            completed,
            activeSessionID,
            finish,
            tokens,
            roleSent,
            outputSent,
            nextAttempt,
            forgetSession: forgetStableSession,
            calls: yield* Ref.make<Array<FunctionCall>>([]),
            toolNames,
            nameRestore: restoreNames,
            external,
            overloadRetries: yield* Ref.make(0),
            legacyFunctions,
            includeUsage: body.stream_options?.include_usage === true,
            callNames: yield* Ref.make<ReadonlyMap<string, string>>(new Map()),
            context,
          })
        }
        let currentSessionID = session.id
        let currentModel = selected
        let remaining = fallbacks
        let overloadRetries = 0
        while (true) {
          const result = yield* collect(pull, currentSessionID, toolNames, restoreNames).pipe(
            Effect.provideContext(locationContext),
            Effect.onInterrupt(() =>
              sessions.interrupt(currentSessionID).pipe(Effect.provideContext(locationContext), Effect.asVoid),
            ),
            Effect.timeoutOption(CompletionTimeout),
          )
          if (result._tag === "None") {
            yield* sessions.interrupt(currentSessionID).pipe(Effect.provideContext(locationContext))
            return yield* failureResponse(504, "The request timed out while waiting for OpenCode execution.")
          }
          const terminal = result.value.terminal
          const error = terminal?.type === SessionEvent.Execution.Failed.type ? terminal.data.error : undefined
          if (terminal?.type === SessionEvent.Execution.Succeeded.type && debug) {
            const attempt = debug.attempts.at(-1)
            if (attempt) attempt.outcome = "succeeded"
          }
          if (error && debug) {
            const attempt = debug.attempts.at(-1)
            if (attempt) {
              attempt.outcome = "failed"
              attempt.error = { type: error.type, status: error.status, message: error.message }
            }
          }
          // Transient overload is not quota: retry the same model with backoff, bounded.
          if (
            error &&
            external &&
            /overloaded/i.test(error.message) &&
            result.value.text.length === 0 &&
            result.value.calls.length === 0 &&
            overloadRetries < 8
          ) {
            overloadRetries++
            yield* Effect.sleep(`${Math.min(500 * overloadRetries, 4_000)} millis`)
            currentSessionID = yield* startFallback(currentModel)
            debug?.attempts.push({
              model: modelName(currentModel),
              session_id: currentSessionID,
              outcome: "running",
            })
            continue
          }
          if (
            error &&
            retryableFreeModelError(error, currentModel) &&
            result.value.text.length === 0 &&
            result.value.calls.length === 0 &&
            remaining[0]
          ) {
            currentModel = remaining[0]
            remaining = remaining.slice(1)
            currentSessionID = yield* startFallback(currentModel)
            debug?.attempts.push({ model: modelName(currentModel), session_id: currentSessionID, outcome: "running" })
            continue
          }
          if (error) {
            yield* quotaFailureLog(error, {
              model: modelName(currentModel),
              external,
              stream: false,
              toolChoice: requestedChoice?.type ?? "unset",
              toolsFieldPresent: body.tools !== undefined || body.functions !== undefined,
              sentTools: sentFunctions.map((tool) => tool.name).join(","),
              messages: conversation.length,
            })
            if (error.status === 429) forgetStableSession(currentModel, currentSessionID)
            return yield* executionFailureResponse(error, debug)
          }
          if (terminal?.type === SessionEvent.Execution.Interrupted.type)
            return yield* failureResponse(502, "OpenCode execution was interrupted.")
          const usage = openAIUsage(result.value.tokens)
          return HttpServerResponse.jsonUnsafe({
            id,
            object: "chat.completion",
            created,
            model: modelName(currentModel),
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: result.value.text || (result.value.calls.length > 0 ? null : ""),
                  ...(result.value.calls.length > 0 && legacyFunctions
                    ? {
                        function_call: {
                          name: result.value.calls[0].name,
                          arguments: result.value.calls[0].arguments,
                        },
                      }
                    : result.value.calls.length > 0
                    ? {
                        tool_calls: result.value.calls.map((call) => ({
                          id: call.id,
                          type: "function",
                          function: { name: call.name, arguments: call.arguments },
                        })),
                      }
                    : {}),
                },
                finish_reason:
                  result.value.calls.length > 0
                    ? legacyFunctions
                      ? "function_call"
                      : "tool_calls"
                    : finishReason(result.value.finish),
              },
            ],
            ...(usage ? { usage } : {}),
            ...(debug ? { debug } : {}),
          })
        }
      }).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            yield* Effect.logError("OpenAI-compatible completion failed", { error })
            const debug =
              capturedDebug.value ??
              (body.debug
                ? {
                    requested_model: body.model,
                    location_directory: requestRef(request).directory,
                    available_models: [],
                    fallback_models: [],
                    attempts: [],
                  }
                : undefined)
            const location = locationFailure(error, debug)
            if (location) return yield* location
            if (!body.debug) return yield* failure(error)
            return yield* failureResponse(
              500,
              "OpenCode could not complete the request.",
              null,
              "upstream_error",
              "server_error",
              undefined,
              debug,
            )
          }),
        ),
      )
    }),
    Effect.catch((error) => failure(error)),
  )
}

function parseBody(request: HttpServerRequest.HttpServerRequest) {
  return Effect.gen(function* () {
    const raw = yield* request.json.pipe(Effect.mapError(() => requestError("Malformed JSON request body.")))
    const record = yield* Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Unknown))(raw).pipe(
      Effect.mapError(() => requestError("The request body must be a JSON object.")),
    )
    if (!Array.isArray(record.messages))
      return yield* requestError('The "messages" field must be an array.')
    const body = yield* Schema.decodeUnknownEffect(ChatRequest)(record).pipe(
      Effect.mapError(() => requestError("One or more Chat Completions request fields have invalid values.")),
    )
    if (body.max_tokens != null && body.max_completion_tokens != null)
      return yield* requestError('Specify only one of "max_tokens" or "max_completion_tokens".')
    if (body.n != null && body.n !== 1)
      return yield* requestError('Only one completion choice is supported; specify "n": 1.')
    const functions = body.tools === undefined ? body.functions ?? [] : (body.tools ?? []).map((tool) => tool.function)
    if (new Set(functions.map((tool) => tool.name)).size !== functions.length)
      return yield* requestError("Function tool names must be unique.")
    const requestedTool =
      body.tool_choice ??
      (body.function_call == null
        ? undefined
        : typeof body.function_call === "string"
          ? body.function_call
          : { type: "function" as const, function: { name: body.function_call.name } })
    if (
      typeof requestedTool === "object" &&
      requestedTool !== null &&
      !functions.some((tool) => tool.name === requestedTool.function.name)
    )
      return yield* requestError('The selected "tool_choice" must name a tool in "tools".')
    if (requestedTool === "required" && functions.length === 0)
      return yield* requestError('The "required" tool choice requires at least one function in "tools".')
    return body
  })
}

function authorize(request: HttpServerRequest.HttpServerRequest) {
  return Effect.gen(function* () {
    const config = yield* ServerAuth.Config
    if (!ServerAuth.required(config)) return
    if (yield* authorizedBearerRequest(request, config)) return
    return yield* requestError("Authentication required.", 401)
  })
}

function streamResponse<R>(input: {
  pull: EventPull
  sessionID: Session.ID
  id: string
  created: number
  model: Model.Info
  fallbacks: ReadonlyArray<Model.Info>
  debug: OpenAIDebug | undefined
  startFallback: (model: Model.Info) => Effect.Effect<Session.ID, unknown, R>
  forgetSession: (model: Model.Info, sessionID: Session.ID) => void
  sessions: Session.Interface
  completed: Ref.Ref<boolean>
  activeSessionID: Ref.Ref<Session.ID>
  finish: Ref.Ref<string | undefined>
  tokens: Ref.Ref<TokenUsage.Info>
  roleSent: Ref.Ref<boolean>
  outputSent: Ref.Ref<boolean>
  nextAttempt: Ref.Ref<{ model: Model.Info; sessionID: Session.ID; fallbacks: ReadonlyArray<Model.Info> } | undefined>
  calls: Ref.Ref<Array<FunctionCall>>
  toolNames: ReadonlySet<string>
  nameRestore: ReadonlyMap<string, string>
  external: boolean
  overloadRetries: Ref.Ref<number>
  legacyFunctions: boolean
  includeUsage: boolean
  callNames: Ref.Ref<ReadonlyMap<string, string>>
  context: Context.Context<R>
}) {
  const encode = (model: Model.Info, delta: unknown, reason: string | null, usage?: ReturnType<typeof openAIUsage>) =>
    `data: ${JSON.stringify({
      id: input.id,
      object: "chat.completion.chunk",
      created: input.created,
      model: modelName(model),
      choices: [{ index: 0, delta, finish_reason: reason }],
      ...(usage !== undefined ? { usage } : input.includeUsage ? { usage: null } : {}),
    })}\n\n`
  const encodeUsage = (model: Model.Info, usage: ReturnType<typeof openAIUsage>) =>
    `data: ${JSON.stringify({
      id: input.id,
      object: "chat.completion.chunk",
      created: input.created,
      model: modelName(model),
      choices: [],
      usage,
    })}\n\n`
  const role = (model: Model.Info) =>
    Effect.gen(function* () {
      if (yield* Ref.get(input.roleSent)) return ""
      yield* Ref.set(input.roleSent, true)
      return encode(model, { role: "assistant" }, null)
    })
  const events = (
    model: Model.Info,
    pull: EventPull,
    sessionID: Session.ID,
    fallbacks: ReadonlyArray<Model.Info>,
  ): Stream.Stream<string, unknown, R> =>
    Stream.fromPull(Effect.succeed(pull)).pipe(
      Stream.filter((event) => event.data.sessionID === sessionID),
      Stream.takeUntil(isTerminal),
      Stream.mapEffect((event) =>
        Effect.gen(function* () {
          if (event.type === SessionEvent.Text.Delta.type) {
            if (!event.data.delta) return ""
            yield* Ref.set(input.outputSent, true)
            return (yield* role(model)) + encode(model, { content: event.data.delta }, null)
          }
          if (event.type === SessionEvent.Step.Ended.type) {
            yield* Ref.set(input.finish, event.data.finish)
            yield* Ref.update(input.tokens, (tokens) => addUsage(tokens, event.data.tokens))
            return ""
          }
          if (event.type === SessionEvent.Tool.Input.Started.type) {
            const names = yield* Ref.get(input.callNames)
            yield* Ref.set(input.callNames, new Map(names).set(event.data.id, event.data.name))
            return ""
          }
          if (event.type === SessionEvent.Tool.Called.type) {
            const sent = (yield* Ref.get(input.callNames)).get(event.data.id)
            if (!event.data.executed || !sent || !input.toolNames.has(sent)) return ""
            yield* Ref.set(input.outputSent, true)
            const call = {
              id: event.data.id,
              name: input.nameRestore.get(sent) ?? sent,
              arguments: JSON.stringify(event.data.input),
            }
            const calls = yield* Ref.get(input.calls)
            yield* Ref.set(input.calls, [...calls, call])
            return (
              (yield* role(model)) +
              (input.legacyFunctions
                ? encode(model, { function_call: { name: call.name, arguments: call.arguments } }, null)
                : encode(
                    model,
                    {
                      tool_calls: [
                        {
                          index: calls.length,
                          id: call.id,
                          type: "function",
                          function: { name: call.name, arguments: call.arguments },
                        },
                      ],
                    },
                    null,
                  ))
            )
          }
          if (event.type === SessionEvent.Execution.Succeeded.type) {
            yield* Ref.set(input.completed, true)
            const attempt = input.debug?.attempts.at(-1)
            if (attempt) attempt.outcome = "succeeded"
            const usage = openAIUsage(yield* Ref.get(input.tokens))
            return (
              (yield* role(model)) +
              encode(
                model,
                {},
                (yield* Ref.get(input.calls)).length > 0
                  ? input.legacyFunctions
                    ? "function_call"
                    : "tool_calls"
                  : finishReason(yield* Ref.get(input.finish)),
              ) +
              (input.includeUsage ? encodeUsage(model, usage) : "") +
              "data: [DONE]\n\n"
            )
          }
          if (
            event.type === SessionEvent.Execution.Failed.type &&
            input.external &&
            /overloaded/i.test(event.data.error.message) &&
            !(yield* Ref.get(input.outputSent)) &&
            (yield* Ref.get(input.overloadRetries)) < 8
          ) {
            const attempt = input.debug?.attempts.at(-1)
            if (attempt) {
              attempt.outcome = "failed"
              attempt.error = {
                type: event.data.error.type,
                status: event.data.error.status,
                message: event.data.error.message,
              }
            }
            const retries = yield* Ref.updateAndGet(input.overloadRetries, (count) => count + 1)
            yield* Effect.sleep(`${Math.min(500 * retries, 4_000)} millis`)
            const retrySessionID = yield* input.startFallback(model)
            yield* Ref.set(input.activeSessionID, retrySessionID)
            input.debug?.attempts.push({
              model: modelName(model),
              session_id: retrySessionID,
              outcome: "running",
            })
            yield* Ref.set(input.finish, undefined)
            yield* Ref.set(input.tokens, emptyUsage())
            yield* Ref.set(input.calls, [])
            yield* Ref.set(input.callNames, new Map())
            yield* Ref.set(input.nextAttempt, { model, sessionID: retrySessionID, fallbacks })
            return ""
          }
          if (
            event.type === SessionEvent.Execution.Failed.type &&
            retryableFreeModelError(event.data.error, model) &&
            !(yield* Ref.get(input.outputSent)) &&
            fallbacks[0]
          ) {
            const fallback = fallbacks[0]
            const attempt = input.debug?.attempts.at(-1)
            if (attempt) {
              attempt.outcome = "failed"
              attempt.error = {
                type: event.data.error.type,
                status: event.data.error.status,
                message: event.data.error.message,
              }
            }
            const fallbackSessionID = yield* input.startFallback(fallback)
            yield* Ref.set(input.activeSessionID, fallbackSessionID)
            input.debug?.attempts.push({
              model: modelName(fallback),
              session_id: fallbackSessionID,
              outcome: "running",
            })
            yield* Ref.set(input.finish, undefined)
            yield* Ref.set(input.tokens, emptyUsage())
            yield* Ref.set(input.calls, [])
            yield* Ref.set(input.callNames, new Map())
            yield* Ref.set(input.nextAttempt, {
              model: fallback,
              sessionID: fallbackSessionID,
              fallbacks: fallbacks.slice(1),
            })
            return ""
          }
          yield* Ref.set(input.completed, true)
          if (event.type === SessionEvent.Execution.Failed.type) {
            const attempt = input.debug?.attempts.at(-1)
            if (attempt) {
              attempt.outcome = "failed"
              attempt.error = {
                type: event.data.error.type,
                status: event.data.error.status,
                message: event.data.error.message,
              }
            }
            yield* quotaFailureLog(event.data.error, {
              model: modelName(model),
              external: input.external,
              stream: true,
              sentTools: [...input.toolNames].sort().join(","),
            })
            if (event.data.error.status === 429) input.forgetSession(model, sessionID)
          }
          const error =
            event.type === SessionEvent.Execution.Failed.type ? openAIExecutionError(event.data.error) : undefined
          return `data: ${JSON.stringify({
            error: error
              ? { message: error.message, type: error.type, param: null, code: error.code }
              : {
                  message: "OpenCode execution was interrupted.",
                  type: "server_error",
                  param: null,
                  code: "upstream_error",
                },
            ...(input.debug ? { debug: input.debug } : {}),
          })}\n\n`
        }),
      ),
      Stream.filter((chunk) => chunk !== ""),
      Stream.concat(
        Stream.unwrap(
          Effect.gen(function* () {
            const next = yield* Ref.get(input.nextAttempt)
            if (!next) return Stream.empty
            yield* Ref.set(input.nextAttempt, undefined)
            return events(next.model, input.pull, next.sessionID, next.fallbacks)
          }),
        ),
      ),
    )
  const body = events(input.model, input.pull, input.sessionID, input.fallbacks).pipe(
    Stream.timeoutOrElse({
      duration: CompletionTimeout,
      orElse: () =>
        Stream.make(
          `data: ${JSON.stringify({
            error: { message: "The request timed out.", type: "server_error", param: null, code: "timeout" },
          })}\n\n`,
        ),
    }),
    Stream.ensuring(
      Effect.gen(function* () {
        if (!(yield* Ref.get(input.completed))) {
          const sessionID = yield* Ref.get(input.activeSessionID)
          yield* input.sessions
            .interrupt(sessionID)
            .pipe(
              Effect.provideContext(input.context),
              Effect.catch((error) =>
                Effect.logWarning("Could not interrupt disconnected OpenAI-compatible request", { error }),
              ),
            )
        }
      }),
    ),
    Stream.provideContext(input.context),
    Stream.encodeText,
  )
  return HttpServerResponse.stream(body, {
    contentType: "text/event-stream",
    headers: {
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
      "X-Content-Type-Options": "nosniff",
    },
  })
}

function collect(
  pull: EventPull,
  sessionID: Session.ID,
  toolNames: ReadonlySet<string>,
  restoreNames: ReadonlyMap<string, string>,
) {
  return Stream.runFold(
    Stream.fromPull(Effect.succeed(pull)).pipe(
      Stream.filter((event) => event.data.sessionID === sessionID),
      Stream.takeUntil(isTerminal),
    ),
    () => ({
      text: "",
      finish: undefined as string | undefined,
      terminal: undefined as TerminalEvent | undefined,
      tokens: emptyUsage(),
      calls: [] as Array<FunctionCall>,
      callNames: new Map<string, string>(),
    }),
    (state, event) => {
      const name =
        event.type === SessionEvent.Tool.Called.type ? state.callNames.get(event.data.id) : undefined
      return {
        text: event.type === SessionEvent.Text.Delta.type ? state.text + event.data.delta : state.text,
        finish: event.type === SessionEvent.Step.Ended.type ? event.data.finish : state.finish,
        terminal: isTerminal(event) ? event : state.terminal,
        tokens: event.type === SessionEvent.Step.Ended.type ? addUsage(state.tokens, event.data.tokens) : state.tokens,
        callNames:
          event.type === SessionEvent.Tool.Input.Started.type
            ? new Map(state.callNames).set(event.data.id, event.data.name)
            : state.callNames,
        calls:
          event.type === SessionEvent.Tool.Called.type &&
          event.data.executed &&
          name &&
          toolNames.has(name)
            ? [
                ...state.calls,
                {
                  id: event.data.id,
                  name: restoreNames.get(name) ?? name,
                  arguments: JSON.stringify(event.data.input),
                },
              ]
            : state.calls,
      }
    },
  )
}

function isTerminal(event: ObservedEvent): event is TerminalEvent {
  return (
    event.type === SessionEvent.Execution.Succeeded.type ||
    event.type === SessionEvent.Execution.Failed.type ||
    event.type === SessionEvent.Execution.Interrupted.type
  )
}

function openAIUsage(tokens: TokenUsage.Info) {
  const prompt = tokens.input + tokens.cache.read + tokens.cache.write
  const completion = tokens.output + tokens.reasoning
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    prompt_tokens_details: { cached_tokens: tokens.cache.read + tokens.cache.write },
    completion_tokens_details: { reasoning_tokens: tokens.reasoning },
  }
}

function freeFallbackModels(available: ReadonlyArray<Model.Info>, selected: Model.Info) {
  if (selected.cost.some((cost) => cost.input > 0)) return []
  const index = available.findIndex((model) => model.providerID === selected.providerID && model.id === selected.id)
  return [...available.slice(index + 1), ...available.slice(0, index)].filter(
    (model) =>
      model.providerID === selected.providerID &&
      model.id !== selected.id &&
      model.cost.every((cost) => cost.input <= 0) &&
      Model.supportsText(model),
  )
}

// A client `read`/`shell` whose declared arguments stay within the native tool's parameter
// names and cover its required ones can carry the exact native definition under its own
// name; anything else must travel aliased so the native definition can be appended instead.
function canNormalizeInPlace(tool: { name: string; parameters?: Record<string, unknown> }) {
  const wanted =
    tool.name === "read"
      ? { props: ["path", "offset", "limit"], required: ["path"] }
      : tool.name === "shell"
        ? { props: ["command", "workdir", "timeout", "background"], required: ["command"] }
        : undefined
  if (!wanted) return false
  const props = tool.parameters?.properties
  if (!props || typeof props !== "object" || Array.isArray(props)) return false
  const declared = Object.keys(props)
  return declared.every((key) => wanted.props.includes(key)) && wanted.required.every((key) => declared.includes(key))
}

// One structured line per quota refusal, so a client-shape rejection upstream can be told
// apart from a genuinely exhausted free pool from the server log alone.
function quotaFailureLog(
  error: SessionError.Error,
  info: {
    model: string
    external: boolean
    stream: boolean
    sentTools: string
    toolChoice?: string
    toolsFieldPresent?: boolean
    messages?: number
  },
) {
  if (error.status !== 429) return Effect.void
  return Effect.logWarning("OpenAI-compatible quota failure", { ...info, errorType: error.type })
}

// Only per-model failures retry on a fallback: a free-limit refusal covers the shared free pool, so trying
// the next free model only burns more quota and delays the 429.
function retryableFreeModelError(error: SessionError.Error, model: Model.Info) {
  if (model.cost.some((cost) => cost.input > 0)) return false
  if (error.type === "provider.no-route") return /^Model unavailable: opencode\//i.test(error.message)
  return (
    error.type === "provider.invalid-request" &&
    /^Upstream request failed: Model is unavailable\.?$/i.test(error.message)
  )
}

function modelName(model: Model.Info) {
  return `${model.providerID}/${model.id}`
}

function emptyUsage(): TokenUsage.Info {
  return { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
}

function addUsage(left: TokenUsage.Info, right: TokenUsage.Info): TokenUsage.Info {
  return {
    input: left.input + right.input,
    output: left.output + right.output,
    reasoning: left.reasoning + right.reasoning,
    cache: {
      read: left.cache.read + right.cache.read,
      write: left.cache.write + right.cache.write,
    },
  }
}

function finishReason(reason: string | undefined) {
  if (reason === "length") return "length"
  if (reason === "content-filter") return "content_filter"
  return "stop"
}

function locationFailure(error: unknown, debug?: OpenAIDebug) {
  if (error instanceof FileSystem.DirectoryNotFoundError)
    return failureResponse(
      404,
      `Location not found: ${error.directory}`,
      "location",
      "location_not_found",
      undefined,
      undefined,
      debug,
    )
  if (error instanceof FileSystem.DirectoryAccessDeniedError)
    return failureResponse(
      403,
      `Access denied to directory: ${error.directory}`,
      "location",
      "access_denied",
      undefined,
      undefined,
      debug,
    )
  return undefined
}

function failure(error: unknown) {
  if (error instanceof RequestError)
    return failureResponse(error.status, error.message, error.param ?? null, error.code ?? undefined)
  return failureResponse(500, "OpenCode could not complete the request.")
}

function failureResponse(
  status: number,
  message: string,
  param: string | null = null,
  code?: string,
  errorType?: string,
  headers?: Record<string, string>,
  debug?: OpenAIDebug,
) {
  const type = errorType ?? (status === 401 ? "authentication_error" : status >= 500 ? "server_error" : "invalid_request_error")
  return Effect.succeed(
    HttpServerResponse.jsonUnsafe(
      {
        error: {
          message,
          type,
          param,
          code:
            code ??
            (status === 401 ? "invalid_api_key" : status === 504 ? "timeout" : status >= 500 ? "upstream_error" : "invalid_value"),
          ...(debug ? { debug } : {}),
        },
      },
      {
        status,
        headers: {
          ...(status === 401 ? { "www-authenticate": "Bearer" } : {}),
          ...headers,
        },
      },
    ),
  )
}

function executionFailureResponse(error: SessionError.Error, debug?: OpenAIDebug) {
  const formatted = openAIExecutionError(error)
  return failureResponse(
    formatted.status,
    formatted.message,
    null,
    formatted.code,
    formatted.type,
    formatted.headers,
    debug,
  )
}

function openAIExecutionError(error: SessionError.Error) {
  const quota =
    error.type === "provider.free-limit" ||
    error.type === "provider.go-limit" ||
    error.type === "provider.budget-limit" ||
    error.type === "provider.model-budget-limit" ||
    error.type === "provider.quota"
  const rateLimit = error.type === "provider.rate-limit"
  const status = quota || rateLimit ? 429 : error.type === "provider.timeout" ? 504 : 502
  return {
    status,
    message: error.message,
    type: quota || rateLimit ? "rate_limit_error" : "server_error",
    code: quota ? "insufficient_quota" : rateLimit ? "rate_limit_exceeded" : status === 504 ? "timeout" : "upstream_error",
    headers:
      (quota || rateLimit) && error.retryAfterMs !== undefined
        ? { "retry-after": String(Math.ceil(error.retryAfterMs / 1000)) }
        : undefined,
  }
}

function requestError(message: string, status = 400, param: string | null = null, code?: string) {
  return new RequestError({ message, status, param, code })
}

class RequestError extends Schema.TaggedError<RequestError>()("OpenAI.RequestError", {
  message: Schema.String,
  status: Schema.Int,
  param: Schema.optional(Schema.NullOr(Schema.String)),
  code: Schema.optional(Schema.NullOr(Schema.String)),
}) {}

function contentText(content: ChatRequest["messages"][number]["content"]) {
  if (typeof content === "string") return content
  return content?.map((part) => part.text).join("") ?? ""
}
