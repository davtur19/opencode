export * as SessionStep from "./step.js"

import { AI, AIError, type LLMRequest, type ToolCall } from "@opencode/ai/effect"
import type { Agent } from "@opencode/schema/agent"
import { Cause, Clock, Context, Data, Deferred, Effect, Exit, Fiber, Option, Result, Stream } from "effect"
import { SessionError } from "@opencode/schema/session-error"
import { Bus } from "../../bus.js"
import { Permission } from "../../permission.js"
import { Snapshot } from "../../snapshot.js"
import { Tool } from "../../tool.js"
import { ToolOutput } from "../../tool-output.js"
import { QuestionTool } from "../../tool/plugin/question.js"
import { StepFailedError } from "../error.js"
import { SessionEvent } from "../event.js"
import { SessionMessage } from "../message.js"
import { SessionModelRequest } from "../model-request.js"
import { SessionSchema } from "../schema.js"
import { SessionStore } from "../store.js"
import { legacyNames, toSessionError } from "../to-session-error.js"
import { SessionUsage } from "../usage.js"
import { SessionRunnerModel } from "./model.js"
import { createStreamEventPublisher } from "./publish-stream-event.js"
import { SessionRunnerRetry } from "./retry.js"

export type Outcome = Data.TaggedEnum<{
  Completed: { readonly needsContinuation: boolean; readonly cache?: { started: number; ttl?: string } }
  Retry: {
    readonly error: SessionError.Error
    readonly decision: SessionRunnerRetry.Decision
    readonly freshAssistant?: boolean
  }
  RecoverFull: {}
  Compacted: {}
  TrimMedia: {}
  RequireSignature: {}
  OutputLimit: { readonly needsContinuation: boolean }
}>
export const Outcome = Data.taggedEnum<Outcome>()

interface Input {
  readonly isLocationClosed: () => boolean
  /** Why the execution is being interrupted, once it is: `"user"` when someone stopped it. */
  readonly interruption?: () => "user" | "shutdown" | undefined
  /** Records that the step is about to stop the execution itself, so it settles as that stop rather than teardown. */
  readonly stopReason?: (reason: "user") => Effect.Effect<void>
  /** Whether a daemon ticket or, with `full_codemode`, a Code Mode handoff is in flight. */
  readonly handoffPrepared?: () => boolean
  readonly sessionID: SessionSchema.ID
  readonly assistantMessageID: SessionMessage.ID
  readonly agent: Agent.ID
  readonly model: SessionRunnerModel.Resolved
  readonly prepared: Omit<SessionModelRequest.Prepared, "event">
  /** Set when this attempt runs because an earlier one in the step scheduled a retry. */
  readonly retryAttempt?: number
  readonly retry: (
    cause: AIError,
    error: SessionError.Error,
    retry: boolean,
  ) => Effect.Effect<{ readonly retry: false } | SessionRunnerRetry.Decision>
  readonly recoverContinuation: boolean
  /** A tool whose successful call ends this turn without another model step. */
  readonly endsTurnTool?: string
  /** Final step of the agent's step allowance: refuse other tool calls and end the turn. */
  readonly lastStep?: boolean
  /** The runner owns compaction policy; the attempt invokes it only before durable output. */
  readonly recoverOverflow: Effect.Effect<boolean>
  /** Step-scoped so the stall watchdog counts silence that began in an earlier attempt. */
  readonly stall: { lastEventAt: number | undefined; attemptStartedAt: number | undefined }
  /** Tightens learned media bounds after a media-limit or payload-too-large rejection before durable output. */
  readonly recoverMedia?: (failure: AIError, request: LLMRequest) => Effect.Effect<boolean>
  /** Records that the route rejects empty thinking signatures, so the retry drops unsigned thinking. */
  readonly recoverSignature: Effect.Effect<boolean>
}

const TOOLS_INTERRUPTED = { type: "aborted", message: "Tool execution interrupted" } as const
const STEP_INTERRUPTED = { type: "aborted", message: "Step interrupted" } as const
const RESULT_MISSING = { type: "tool.result-missing", message: "Provider did not return a tool result" } as const
const DOOM_LOOP_THRESHOLD = 3
const DOOM_LOOP_MESSAGES = 16
const DOOM_LOOP_MARKER = { doomLoop: "warn" } as const
const DOOM_LOOP_STOP = "Doom loop repeated after warning. Stopping this turn."
const STALL_TIMEOUT_MS = 90 * 1000
const STALL_CHECK_INTERVAL_MS = 5 * 1000
// Silence before the first provider event is a slow time to first token, not a stalled stream:
// reasoning models can legitimately stay quiet for minutes. Generous, but finite, so a dead
// provider still fails the attempt instead of idling until the transport's idle timeout.
const TTFT_TIMEOUT_MS = 10 * 60 * 1000
// Mistral Vibe answers with large contexts and can take a while before its first token, but a
// dead request should not hold a step for ten minutes. These match the Vibe adapter's watchdog;
// they stay scoped to the Mistral wire so other providers keep the broader budget above.
const MISTRAL_TTFT_TIMEOUT_MS = 90 * 1000
const MISTRAL_STALL_TIMEOUT_MS = 180 * 1000
// A tool (often an MCP server) that never returns is a different hang: no step event covers it.
// Builds and test suites are legitimately silent for a long time, so this window is generous.
const MISTRAL_TOOL_GAP_TIMEOUT_MS = 10 * 60 * 1000
const stallLimit = (mistral: boolean, pending: boolean, sawEvent: boolean) => {
  if (pending) return MISTRAL_TOOL_GAP_TIMEOUT_MS
  if (mistral) return sawEvent ? MISTRAL_STALL_TIMEOUT_MS : MISTRAL_TTFT_TIMEOUT_MS
  return sawEvent ? STALL_TIMEOUT_MS : TTFT_TIMEOUT_MS
}
const doomLoopWarning = (name: string) =>
  `Doom loop detected: the same ${name} tool call was repeated with identical input. Do not repeat it — change your approach, arguments, or use a different tool. The turn continues after this warning.`

/** Captures Location-scoped dependencies without introducing another service or execution loop. */
export const make = Effect.gen(function* () {
  const bus = yield* Bus.Service
  const llm = yield* AI.Service
  const snapshots = yield* Snapshot.Service
  const toolOutput = yield* ToolOutput.Service
  const store = yield* SessionStore.Service
  const permission = yield* Permission.Service

  const attempt = Effect.fn("SessionStep.attempt")(function* (input: Input) {
    // The start snapshot only has to exist before local tools run, which cannot happen before Step.Started,
    // so it is captured while the provider request is in flight instead of delaying it.
    const pendingStartSnapshot = yield* snapshots.capture().pipe(Effect.forkScoped)
    const started = yield* Clock.currentTimeMillis
    let firstOutputAt: number | undefined
    const modelAttributes = {
      "gen_ai.provider.name": input.model.ref.providerID,
      "gen_ai.request.model": input.model.ref.id,
    }
    yield* Effect.annotateCurrentSpan({
      ...modelAttributes,
      "gen_ai.agent.name": input.agent,
      ...(input.retryAttempt === undefined ? {} : { "opencode.retry.attempt": input.retryAttempt }),
    })
    const metadataKey = input.model.model.api.metadataKey ?? input.model.model.provider
    const publisher = createStreamEventPublisher(bus, {
      sessionID: input.sessionID,
      assistantMessageID: input.assistantMessageID,
      agent: input.agent,
      model: input.model.ref,
      credentialID: input.model.credentialID,
      metadataKey,
      pendingSnapshot: Fiber.join(pendingStartSnapshot),
      started,
    })
    let endsTurn = false
    const toolRuns: Array<{
      readonly call: ToolCall
      readonly fiber: Fiber.Fiber<void, Permission.DeclinedError | QuestionTool.CancelledError>
      readonly cancel: Cancel
    }> = []
    const interruptTools = Effect.suspend(() => Fiber.interruptAll(toolRuns.map((run) => run.fiber)))
    // A prior deny strike is derived from the projected warning, so it survives retries and restarts.
    const doom = { blocked: false }
    const gateDoomLoop = Effect.fn("SessionStep.gateDoomLoop")(function* (call: ToolCall) {
      const messages = yield* store
        .messages({ sessionID: input.sessionID, order: "desc", limit: DOOM_LOOP_MESSAGES })
        .pipe(Effect.catchTag("Session.MessageDecodeError", () => Effect.succeed(undefined)))
      // Undecodable history must not fail tool calls; without history there is nothing to detect.
      if (messages === undefined) return
      const boundary = messages.findIndex((message) => message.type === "user")
      const content = messages
        .slice(0, boundary === -1 ? undefined : boundary)
        .reverse()
        .flatMap((message) => (message.type === "assistant" ? message.content : []))
      if (!doomLoopDetected(content, call)) return
      const warned = doomLoopWarned(content)
      yield* permission
        .assert({
          action: "doom_loop",
          resources: [call.name],
          save: [call.name],
          metadata: { tool: call.name },
          sessionID: input.sessionID,
          agent: input.agent,
          source: { type: "tool", messageID: input.assistantMessageID, id: call.id },
        })
        .pipe(
          // Two strikes: deny warns the model and keeps the turn alive; a repeat stops the turn.
          Effect.catchTag("Permission.BlockedError", () =>
            Effect.gen(function* () {
              if (warned) {
                doom.blocked = true
                return yield* new Tool.Error({ message: DOOM_LOOP_STOP })
              }
              return yield* new Tool.Error({ message: doomLoopWarning(call.name), metadata: DOOM_LOOP_MARKER })
            }),
          ),
          // A rejection tunnels as a defect so tools cannot catch it; recover it here as the typed
          // decline SessionModelRequest.executeTool expects to classify.
          Effect.catchCauseFilter(
            (cause) => {
              const decline = cause.reasons.flatMap((r) =>
                Cause.isDieReason(r) && r.defect instanceof Permission.DeclinedError ? [r.defect] : [],
              )[0]
              return decline ? Result.succeed(decline) : Result.fail(cause)
            },
            (decline) => Effect.fail(decline),
          ),
          // Mirror the tool boundary: every other permission failure becomes a model-visible tool error.
          Effect.mapError((error) =>
            error instanceof Tool.Error || error instanceof Permission.DeclinedError
              ? error
              : new Tool.Error({ message: error instanceof globalThis.Error ? error.message : String(error) }),
          ),
        )
    })
    // A user's stop asks each tool awaiting `cancel` to stop and settle its own call, and interrupts every other
    // tool. A tool that does not settle in time is interrupted too. Teardown interrupts every tool.
    const stopTools = Effect.suspend(() => {
      // A reloaded Location still serves the steps that borrow it, so its tools can stop on their own too.
      const user = input.interruption?.() === "user"
      const immediate = toolRuns.flatMap((run) => (user && run.cancel.trigger() ? [] : [run.fiber]))
      return Fiber.interruptAll(immediate).pipe(
        Effect.andThen(Fiber.awaitAll(toolRuns.map((run) => run.fiber)).pipe(Effect.timeoutOption(COOPERATIVE_STOP))),
        Effect.flatMap((settled) => (Option.isSome(settled) ? Effect.void : interruptTools)),
      )
    })
    // A daemon ticket, or with full_codemode a planned Code Mode handoff that issued no ticket: either leaves the
    // interrupted step as a crash would for the next server to settle.
    const handingOff = () => input.handoffPrepared?.() === true
    const executeTool = (call: ToolCall, cancel: Cancel) => {
      if (input.lastStep && call.name !== input.endsTurnTool)
        return new Tool.Error({ message: "Tools are disabled on the last step." })
      if (input.prepared.request.toolChoice?.type === "none")
        return new Tool.Error({ message: "Tools are disabled after the maximum agent steps" })
      return gateDoomLoop(call).pipe(
        Effect.andThen(
          input.prepared.executeTool({
            sessionID: input.sessionID,
            agent: input.agent,
            messageID: input.assistantMessageID,
            call,
            progress: (update) => publisher.progress(call.id, update),
            cancel: cancel.effect,
          }),
        ),
      )
    }

    // Provider and tool fibers retain per-source order without a shared writer queue.
    // A local execution starts only after its Tool.Called publication completes.
    // Read to the end, not just the finish event, so the next request can reuse this response.
    // The span covers only the provider stream, so model time separates from tools, which run in this consumer.
    const providerStream = llm.stream(input.prepared.request, input.prepared.options).pipe(
      Stream.provideContext(input.prepared.context ?? Context.empty()),
      Stream.withSpan("LLM.stream", { attributes: modelAttributes }),
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          input.stall.lastEventAt = yield* Clock.currentTimeMillis
          if (publisher.providerFailed()) return
          // Wait here, where cancellation still works, rather than inside the uninterruptible publish.
          if (!publisher.hasStarted()) yield* Fiber.join(pendingStartSnapshot)
          yield* publisher.publish(event)
          if (firstOutputAt === undefined && publisher.outputStarted()) firstOutputAt = yield* Clock.currentTimeMillis
          if (event.type !== "tool-call" || event.providerExecuted) return
          const cancel = makeCancel()
          toolRuns.push({
            call: event,
            cancel,
            fiber: yield* Effect.uninterruptibleMask((restore) =>
              restore(executeTool(event, cancel)).pipe(
                Effect.flatMap(toolOutput.truncate),
                Effect.flatMap((outcome) => {
                  if (input.endsTurnTool !== undefined && event.name === input.endsTurnTool) endsTurn = true
                  return publisher.toolExecution(event.id, event.name, outcome)
                }),
                // A failed tool's message reaches the model like its output does, so it gets the same limits.
                Effect.catchTag("Tool.Error", (error) =>
                  toolOutput.truncate({ content: [{ type: "text", text: error.message }] }).pipe(
                    Effect.flatMap((bounded) =>
                      publisher.failTool(
                        event.id,
                        {
                          ...toSessionError(error),
                          message: bounded.content
                            .flatMap((item) => (item.type === "text" ? [item.text] : []))
                            .join("\n"),
                        },
                        error.metadata,
                      ),
                    ),
                    Effect.asVoid,
                  ),
                ),
              ),
            ).pipe(Effect.forkScoped),
          })
        }),
      ),
      Effect.ensuring(publisher.flush()),
    )

    // The fork's stall watchdog: a provider stream that goes silent — no events, no error —
    // never fails on its own, so the step hangs until the user stops it. Silence while a tool
    // call is pending is a long local or hosted execution idling the stream by design: other
    // wires skip it, while Mistral gives it the longer tool-gap budget. The failure shares the
    // incomplete-stream classification, so recovery reuses the established retry and continuation
    // paths instead of the fork's TransientTurnError.
    const mistral = input.model.model.api.name === "mistral-chat"
    const watchdog = Effect.gen(function* () {
      while (true) {
        yield* Effect.sleep(STALL_CHECK_INTERVAL_MS)
        const pending = publisher.hasPendingTools()
        // Other wires leave a running tool alone; it owns its own progress and timeout.
        if (pending && !mistral) continue
        // No event in this attempt yet: silence counts from the attempt start against the slower
        // TTFT budget. Once any event has arrived (in this or an earlier attempt), silence counts
        // from the last event against the tight stall budget, which also keeps a retry whose
        // predecessor went silent from paying the attempt budget again. A pending tool on the
        // Mistral wire uses the longer tool-gap budget instead.
        const sawEvent = input.stall.lastEventAt !== undefined
        const base = input.stall.lastEventAt ?? input.stall.attemptStartedAt
        if (base === undefined) continue
        if ((yield* Clock.currentTimeMillis) - base >= stallLimit(mistral, pending, sawEvent))
          return yield* new AIError({
            reason: new AIError.Provider({
              message: "The provider response went silent without completing.",
              problem: "incomplete-stream",
            }),
          })
      }
    })

    // Keep the final tool and Step events uninterruptible, even when the work itself is cancelled.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        input.stall.attemptStartedAt = yield* Clock.currentTimeMillis
        const stream = yield* restore(Effect.raceFirst(providerStream, watchdog)).pipe(Effect.exit)
        const streamFailure = Option.getOrUndefined(Exit.findErrorOption(stream))
        const streamDefect =
          Exit.isFailure(stream) && Cause.hasDies(stream.cause) ? Cause.squash(stream.cause) : undefined
        const streamInterrupted = Exit.hasInterrupts(stream)
        // Cancelled before the start snapshot existed: record nothing, as when the capture preceded the request.
        if (
          Exit.isFailure(stream) &&
          streamInterrupted &&
          !publisher.hasStarted() &&
          !pendingStartSnapshot.pollUnsafe()
        )
          return yield* Effect.failCause(stream.cause)
        if (publisher.hasStarted()) yield* publisher.streamed()
        if (streamInterrupted) yield* stopTools
        const fibers = toolRuns.map((run) => run.fiber)
        // Waiting for every tool hides a failure behind a sibling that keeps running, so a decline would leave the
        // step waiting for that sibling instead of stopping it. Watch for the first failure and stop the rest. During a
        // handoff an interrupt-only exit is not a failure: a tool that already saved its work ends that way, and
        // stopping its siblings would take them down mid-save. Outside one, it fails the step as it always has.
        const joined =
          fibers.length === 0
            ? yield* restore(
                Effect.succeed<Array<Exit.Exit<void, Permission.DeclinedError | QuestionTool.CancelledError>>>([]),
              ).pipe(Effect.exit)
            : yield* restore(
                Effect.raceAll([
                  Fiber.awaitAll(fibers),
                  Effect.raceAll(
                    fibers.map((fiber) =>
                      Fiber.await(fiber).pipe(
                        Effect.flatMap((exit) =>
                          Exit.isFailure(exit) && !(handingOff() && Cause.hasInterruptsOnly(exit.cause))
                            ? Effect.void
                            : Effect.never,
                        ),
                      ),
                    ),
                  ).pipe(Effect.andThen(stopTools), Effect.andThen(Fiber.awaitAll(fibers))),
                ]),
              ).pipe(Effect.exit)
        if (!streamInterrupted && Exit.isFailure(joined) && fibers.length > 0) yield* stopTools
        // Read each tool's exit once all have ended, so what they raised while stopping (a decline, a defect) counts.
        const exits = fibers.length === 0 ? [] : Exit.isSuccess(joined) ? joined.value : yield* Fiber.awaitAll(fibers)
        const tools = classifyToolExits(exits, toolRuns, Exit.hasInterrupts(joined))
        // A server handing its process daemon or Code Mode scripts over leaves the step as a crash would: unsettled
        // calls and no step end. The next server settles them when the Session resumes, and takes over the shell
        // commands still running for them. Any other interrupt settles the calls here.
        if (
          (streamInterrupted || tools.interrupted) &&
          tools.declines.length === 0 &&
          input.interruption?.() !== "user" &&
          handingOff()
        )
          return yield* Effect.interrupt

        const recorded = publisher.record()
        if (
          !recorded.outputStarted &&
          streamFailure instanceof AIError &&
          (streamFailure.reason._tag === "MediaLimit" || streamFailure.reason._tag === "PayloadTooLarge") &&
          input.recoverMedia !== undefined &&
          (yield* restore(input.recoverMedia(streamFailure, input.prepared.request)))
        ) {
          yield* Effect.logWarning("provider rejected request media; trimming older media and retrying", {
            sessionID: input.sessionID,
            model: input.model.ref,
            kind: legacyNames(streamFailure.reason).kind,
            message: streamFailure.message,
          })
          return Outcome.TrimMedia()
        }

        if (
          !recorded.outputStarted &&
          streamFailure instanceof AIError &&
          (streamFailure.reason._tag === "ContextOverflow" || streamFailure.reason._tag === "PayloadTooLarge") &&
          (yield* restore(input.recoverOverflow))
        ) {
          yield* Effect.logWarning("provider rejected the request as too long; compacting", {
            sessionID: input.sessionID,
            model: input.model.ref,
            kind: legacyNames(streamFailure.reason).kind,
            message: streamFailure?.message,
          })
          return Outcome.Compacted()
        }

        if (
          !recorded.outputStarted &&
          streamFailure instanceof AIError &&
          streamFailure.reason._tag === "InvalidReasoning" &&
          sendsEmptySignature(input.prepared.request, metadataKey) &&
          (yield* restore(input.recoverSignature))
        ) {
          yield* Effect.logWarning("provider rejected thinking with an empty signature; requiring signatures", {
            sessionID: input.sessionID,
            provider: input.model.ref.providerID,
            model: input.model.ref.id,
          })
          return Outcome.RequireSignature()
        }
        const contentFiltered =
          Exit.isSuccess(stream) && recorded.finish?.finish === "content-filter" ? recorded.failure : undefined
        const unknownFinish =
          Exit.isSuccess(stream) && recorded.finish?.finish === "unknown"
            ? new AIError({
                reason: new AIError.Provider({
                  message: "The provider response ended with an unknown finish reason.",
                  problem: "incomplete-stream",
                }),
              })
            : undefined
        const contentFilterFailure = contentFiltered
          ? new AIError({ reason: new AIError.ContentFilter({ message: contentFiltered.message }) })
          : undefined
        const llmFailure =
          (streamFailure instanceof AIError ? streamFailure : undefined) ?? unknownFinish ?? contentFilterFailure
        const llmError =
          contentFiltered ??
          (llmFailure && !recorded.providerFailed ? toSessionError(llmFailure) : undefined) ??
          // The publisher dies on an invariant violation in provider data, such as a repeated tool call id.
          // Settle the assistant and its tools with that defect before the cause leaves the step.
          (streamDefect !== undefined && recorded.outputStarted ? toSessionError(streamDefect) : undefined)
        const tokens = recorded.finish?.usage
        yield* Effect.annotateCurrentSpan({
          ...(firstOutputAt === undefined ? {} : { "opencode.llm.first_output_ms": firstOutputAt - started }),
          ...(recorded.finish === undefined ? {} : { "gen_ai.response.finish_reasons": [recorded.finish.finish] }),
          ...(tokens?.inputTokens === undefined ? {} : { "gen_ai.usage.input_tokens": tokens.inputTokens }),
          ...(tokens?.outputTokens === undefined ? {} : { "gen_ai.usage.output_tokens": tokens.outputTokens }),
          ...(tokens?.cacheReadInputTokens === undefined
            ? {}
            : { "gen_ai.usage.cache_read.input_tokens": tokens.cacheReadInputTokens }),
          ...(tokens?.cacheWriteInputTokens === undefined
            ? {}
            : { "gen_ai.usage.cache_creation.input_tokens": tokens.cacheWriteInputTokens }),
          ...(llmFailure === undefined ? {} : { "error.type": legacyNames(llmFailure.reason).tag }),
        })
        if (
          input.recoverContinuation &&
          llmFailure?.reason._tag === "Network" &&
          (llmFailure.reason.recovery === "retry-full" || llmFailure.reason.recovery === "rotate-and-retry-full") &&
          !recorded.outputStarted
        )
          return Outcome.RecoverFull()
        const retry =
          llmFailure &&
          llmError &&
          llmFailure.reason._tag !== "ContextOverflow" &&
          llmFailure.reason._tag !== "PayloadTooLarge" &&
          llmFailure.reason._tag !== "MediaLimit"
            ? yield* restore(
                input.retry(
                  llmFailure,
                  llmError,
                  llmFailure.isRetryable || (recorded.outputStarted && isInterruptedStream(llmFailure)),
                ),
              )
            : undefined
        if (llmError && retry?.retry && !recorded.outputStarted) {
          // Retry state projects onto the existing assistant, even before it has produced output.
          yield* publisher.startAssistant()
          return Outcome.Retry({ error: llmError, decision: retry })
        }
        if (llmError) yield* publisher.failAssistant(llmError)

        for (const decline of tools.declines)
          yield* publisher.failTool(decline.call.id, {
            type: "aborted",
            message: input.isLocationClosed()
              ? "Interaction cancelled because the location shut down"
              : decline.reason._tag === "QuestionTool.CancelledError"
                ? decline.reason.message
                : "The user declined this tool call",
          })
        const interrupted = tools.declines.length > 0 || streamInterrupted || tools.interrupted
        const toolFailure = interrupted
          ? TOOLS_INTERRUPTED
          : tools.failure !== undefined
            ? toSessionError(Cause.squash(tools.failure))
            : recorded.providerFailed
              ? TOOLS_INTERRUPTED
              : undefined
        if (toolFailure) yield* publisher.failUnsettledTools(toolFailure)
        if (interrupted) yield* publisher.failAssistant(STEP_INTERRUPTED)

        // Parsers may leave unfinished calls without an execution event. Skip when the provider already
        // failed the step (e.g. content-filter, which also sets llmError), since tools were settled above.
        if (!recorded.providerFailed && (llmError || Exit.isSuccess(stream))) {
          const missing = yield* publisher.failUnsettledTools(RESULT_MISSING, "hosted")
          if (missing && !llmError && !recorded.finish) yield* publisher.failAssistant(RESULT_MISSING)
          yield* publisher.failIncompleteTools()
        }

        const record = publisher.record()
        if (record.finish || record.failure) {
          const startSnapshot = yield* Fiber.join(pendingStartSnapshot)
          // No local tool ran, so the step changed no files: its start tree is also its end tree.
          // Skip the second capture and diff, which serialize per repository.
          const snapshot = toolRuns.length === 0 ? startSnapshot : yield* snapshots.capture()
          const files =
            toolRuns.length === 0
              ? snapshot === undefined
                ? undefined
                : []
              : startSnapshot && snapshot
                ? startSnapshot === snapshot
                  ? []
                  : yield* snapshots
                      .files({ from: startSnapshot, to: snapshot })
                      .pipe(Effect.orElseSucceed(() => undefined))
                : undefined
          const usage = record.finish ? SessionUsage.record(record.finish.usage, input.model.cost) : undefined
          if (usage) yield* Effect.annotateCurrentSpan("opencode.usage.cost_usd", usage.cost)
          if (record.failure) yield* publisher.publishStepFailure({ ...usage, snapshot, files })
          if (record.finish && usage && !record.failure)
            yield* bus.publish(SessionEvent.Step.Ended, {
              sessionID: input.sessionID,
              assistantMessageID: yield* publisher.startAssistant(),
              finish: record.finish.finish,
              rawFinish: record.finish.rawFinish,
              native: record.finish.native,
              ...usage,
              snapshot,
              files,
            })
        }

        if (llmError && retry?.retry && tools.declines.length === 0 && !tools.interrupted)
          return Outcome.Retry({ error: llmError, decision: retry, freshAssistant: true })

        if (Exit.isFailure(stream)) return yield* Effect.failCause(stream.cause)
        if (tools.declines.length > 0) {
          if (input.isLocationClosed()) return Outcome.Completed({ needsContinuation: true })
          // A decline is the user stopping the turn, not a shutdown: it must release the claim, not resume on restart.
          if (input.stopReason) yield* input.stopReason("user")
          return yield* Effect.interrupt
        }
        if (tools.interrupted && tools.failure) return yield* Effect.failCause(tools.failure)
        if (tools.interrupted && Exit.isFailure(joined)) return yield* Effect.failCause(joined.cause)
        if (record.failure) return yield* new StepFailedError({ error: record.failure })
        const needsContinuation =
          !endsTurn &&
          !input.lastStep &&
          input.prepared.request.toolChoice?.type !== "none" &&
          record.needsContinuation &&
          !doom.blocked
        if (record.finish?.finish === "length") return Outcome.OutputLimit({ needsContinuation })
        return Outcome.Completed({
          needsContinuation,
          cache: { started, ttl: SessionUsage.cacheTTL(record.finish?.usage, metadataKey) },
        })
      }),
    )
  }, Effect.scoped)

  return { attempt }
})

/**
 * The window the fork checked on the third tool-call event: the call being executed plus the two
 * preceding turn parts are identical tool calls with settled input. Anchoring on the executing call
 * keeps concurrent tool fibers from detecting each other's parts.
 */
const doomLoopDetected = (content: readonly SessionMessage.AssistantContent[], call: ToolCall) => {
  const self = content.findIndex((item) => item.type === "tool" && item.id === call.id)
  if (self < DOOM_LOOP_THRESHOLD - 1) return false
  const input = JSON.stringify(call.input)
  return content
    .slice(self - (DOOM_LOOP_THRESHOLD - 1), self + 1)
    .every(
      (item) =>
        item.type === "tool" &&
        item.state.status !== "streaming" &&
        item.name === call.name &&
        JSON.stringify(item.state.input) === input,
    )
}

/** A strike already happened in this turn when the projected warning carries its marker. */
const doomLoopWarned = (content: readonly SessionMessage.AssistantContent[]) =>
  content.some(
    (item) => item.type === "tool" && item.state.status === "error" && item.state.metadata?.doomLoop === "warn",
  )

// Thinking the route streamed with an empty signature goes back the same way unless config requires signatures.
const sendsEmptySignature = (request: LLMRequest, key: string) =>
  request.model.compatibility?.requireSignature === undefined &&
  request.messages.some(
    (message) =>
      message.role === "assistant" &&
      message.content.some(
        (part) => part.type === "reasoning" && part.text.trim() !== "" && part.native?.[key]?.signature === "",
      ),
  )

const isInterruptedStream = (failure: AIError) => {
  if (failure.reason._tag === "Provider") return failure.reason.problem === "incomplete-stream"
  if (failure.reason._tag === "Network" || failure.reason._tag === "Timeout") return failure.reason.operation === "read"
  return false
}

/** Tool.Error settles in each fiber; only user declines remain in the typed error channel. */
const classifyToolExits = (
  exits: ReadonlyArray<Exit.Exit<void, Permission.DeclinedError | QuestionTool.CancelledError>>,
  runs: ReadonlyArray<{ readonly call: ToolCall }>,
  // The step was interrupted while it waited for its tools.
  interruptedWhileWaiting: boolean,
) => {
  const declines = exits.flatMap((exit, index) =>
    Exit.isFailure(exit)
      ? exit.cause.reasons.flatMap((reason) =>
          Cause.isFailReason(reason) ? [{ call: runs[index].call, reason: reason.error }] : [],
        )
      : [],
  )
  const causes = exits.flatMap((exit) => (Exit.isFailure(exit) ? [exit.cause] : []))
  const failure = causes
    .flatMap((cause) => {
      if (Cause.hasInterrupts(cause)) return []
      const reasons = cause.reasons.filter(Cause.isDieReason)
      return reasons.length > 0 ? [Cause.fromReasons<never>(reasons)] : []
    })
    .at(0)
  return { interrupted: interruptedWhileWaiting || causes.some(Cause.hasInterrupts), declines, failure }
}

// How long a user's stop waits for the tools it asked to stop before interrupting them.
const COOPERATIVE_STOP = "5 seconds"

type Cancel = ReturnType<typeof makeCancel>

/**
 * A tool call's `cancel`. `trigger` completes it, and reports whether the tool was awaiting it, so would stop on its
 * own; a tool that was not is interrupted instead.
 */
export const makeCancel = () => {
  let listeners = 0
  let cancelled = false
  const gate = Deferred.makeUnsafe<void>()
  return {
    effect: Effect.suspend(() => {
      if (cancelled) return Effect.void
      listeners++
      return Deferred.await(gate).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            listeners--
          }),
        ),
      )
    }),
    trigger: () => {
      cancelled = true
      if (listeners === 0) return false
      Deferred.doneUnsafe(gate, Exit.void)
      return true
    },
  }
}
