// Record what a provider harness does during a conversation's turns, and play
// a recording back in place of the provider.
//
// Where this sits. A provider harness (Codex, Claude Code, Cursor) runs in its
// own worker process. It receives provider messages, hands them to its event
// normalizer, and passes the normalizer's canonical events to the turn's sink,
// which sends them to the main process. From there on everything is the path a
// user's chat takes: sequencing, the journal, the fan-out to the host renderer,
// the relay to the chat page, the reducers and the transcript.
//
// A recording holds both sides of the normalizer: every call the harness made
// on it (the provider messages, with their timing) and every call it made on
// the sink. A replay runs in the same worker. It feeds the recorded provider
// messages to the *current* normalizer and sends what that produces, so a
// change to a normalizer changes the replayed stream the way it would change a
// live one. Where the harness passed a call's result on whole, the replay sends
// whatever the current normalizer returns for that call, so events a changed
// normalizer adds are replayed too. Events the harness produced without the
// normalizer, or changed after it, are sent as they were recorded. The result
// says how many events took each route, and counts any output of the current
// normalizer that the replay had no place for.
//
// What a replay leaves out is the provider process, the model and the tools:
// no command runs and no page is touched.
//
// Evaluation and development builds only (`INSPECTOR_AGENT_HARNESS=1`).
import { appendFileSync, createReadStream, existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { createInterface, type Interface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

import type { AgentEvent } from '@inspector/chat-core'
import type { BrowserShellChatEndPayload } from '@shared/chat/contracts'
import type {
  RuntimeAgentCanonicalEventInput,
  RuntimeAgentConversationTitleUpdate,
  RuntimeAgentTurnSink,
} from './types.ts'

export const TURN_RECORDING_FORMAT = 'radius.chat-turn-recording'
export const TURN_RECORDING_VERSION = 1

export interface TurnRecordingHeader {
  format: typeof TURN_RECORDING_FORMAT
  version: typeof TURN_RECORDING_VERSION
  recordedAt: string
  /** Where the recording came from when this recorder did not make it. */
  origin?: string
}

/** Where a recorded event came from: output `index` of call `seq` on a normalizer. */
export type RecordedEventSource = [normalizer: string, seq: number, index: number]

/**
 * Every output of call `seq` on a normalizer, `count` of them when recorded:
 * the harness passed the call's result to the sink whole, so a replay sends
 * the whole of what the current normalizer returns.
 */
export type RecordedCallOutputs = { all: [normalizer: string, seq: number]; count: number }

/** An event as recorded: a reference to a normalizer's output, a call's whole output, or the event itself. */
export type RecordedEvent = { from: RecordedEventSource } | RecordedCallOutputs | { event: RuntimeAgentCanonicalEventInput }

/** One thing that happened, `at` milliseconds after the recording began. */
export type TurnRecordingEntry = { at: number } & (
  | { call: 'turn.start'; extensionId: string; provider: string; modelId: string | null; userText: string }
  | { call: 'normalizer.new'; normalizer: string; kind: string; args: unknown[] }
  | {
      call: 'normalizer.call'; normalizer: string; seq: number; method: string; args: unknown[]
      /** How many events the call returned. Absent in recordings made before this was kept. */
      outputs?: number
      /** The harness sends this method's result to the sink whole, including when it was empty here. */
      forward?: true
    }
  | { call: 'emitCanonicalEvents'; events: RecordedEvent[]; modelId: string }
  | { call: 'emitEvent'; event: AgentEvent; modelId: string }
  | { call: 'updateConversationTitle'; update: RuntimeAgentConversationTitleUpdate }
  | { call: 'authFallback'; message: string }
  | { call: 'end'; payload: BrowserShellChatEndPayload }
)

export interface TurnRecordingConfig {
  /** Directory that receives one recording per conversation. */
  recordDir: string | null
  /** Recording played in place of the provider. */
  replayPath: string | null
  /** 2 plays a recording in half its recorded time. */
  replaySpeed: number
}

/**
 * Recording and replay are refused outside evaluation and development builds:
 * a replayed turn never reaches a model, which no user should be able to
 * switch on, and a recording holds a conversation in plain text.
 */
export function turnRecordingConfig(env: NodeJS.ProcessEnv = process.env): TurnRecordingConfig {
  const off: TurnRecordingConfig = { recordDir: null, replayPath: null, replaySpeed: 1 }
  if (env.INSPECTOR_AGENT_HARNESS !== '1') return off
  const speed = Number(env.RADIUS_CHAT_TURN_REPLAY_SPEED)
  return {
    recordDir: env.RADIUS_CHAT_TURN_RECORD_DIR?.trim() || null,
    replayPath: env.RADIUS_CHAT_TURN_REPLAY?.trim() || null,
    replaySpeed: Number.isFinite(speed) && speed > 0 ? speed : 1,
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/**
 * The provider message a verbatim event came from, reduced to the ids the main
 * process reads back from it (the Codex command-output archive). The rest
 * repeats the event's own content.
 */
function recordableRaw(raw: unknown): unknown {
  const source = record(raw)
  if (!source) return undefined
  const params = record(source.params)
  const item = record(params?.item)
  return {
    ...(typeof source.method === 'string' ? { method: source.method } : {}),
    ...(typeof source.__adapter === 'string' ? { __adapter: source.__adapter } : {}),
    ...(params ? { params: {
      ...(typeof params.threadId === 'string' ? { threadId: params.threadId } : {}),
      ...(typeof params.turnId === 'string' ? { turnId: params.turnId } : {}),
      ...(typeof params.itemId === 'string' ? { itemId: params.itemId } : {}),
      ...(typeof item?.id === 'string' ? { item: { id: item.id } } : {}),
    } } : {}),
  }
}

function verbatimEvent(input: RuntimeAgentCanonicalEventInput): RuntimeAgentCanonicalEventInput {
  if (input.raw === undefined) return input
  const raw = recordableRaw(input.raw)
  const { raw: _raw, ...rest } = input
  return raw === undefined ? rest : { ...rest, raw }
}

export interface ConversationRecorderOptions {
  file: string
  now?: () => number
  log?: (message: string) => void
}

/**
 * Appends one conversation's turns to a file. Writes are synchronous so the
 * order on disk is the order things happened in, across the normalizer and the
 * sink; recording is not a mode anything is measured in.
 */
export class ConversationRecorder {
  private readonly now: () => number
  private readonly log: (message: string) => void
  private readonly startedAt: number
  /** Where an event came from, and how many events its call returned (0 when not all of them were events). */
  private readonly outputs = new WeakMap<object, { from: RecordedEventSource; of: number }>()
  private failed = false
  private normalizers = 0

  constructor(private readonly options: ConversationRecorderOptions) {
    this.now = options.now ?? Date.now
    this.log = options.log ?? ((message: string) => process.stderr.write(`${message}\n`))
    this.startedAt = this.now()
    try {
      mkdirSync(path.dirname(options.file), { recursive: true, mode: 0o700 })
      if (!existsSync(options.file)) {
        const header: TurnRecordingHeader = { format: TURN_RECORDING_FORMAT, version: TURN_RECORDING_VERSION, recordedAt: new Date(this.startedAt).toISOString() }
        appendFileSync(options.file, `${JSON.stringify(header)}\n`, { mode: 0o600 })
      }
    } catch (error) {
      this.stop(error)
    }
  }

  private stop(error: unknown): void {
    if (this.failed) return
    this.failed = true
    this.log(`[chat-turn-recording] stopped: ${error instanceof Error ? error.message : String(error)}`)
  }

  private write(entry: Record<string, unknown>): boolean {
    if (this.failed) return false
    try {
      appendFileSync(this.options.file, `${JSON.stringify({ at: Math.max(0, this.now() - this.startedAt), ...entry })}\n`)
      return true
    } catch (error) {
      this.stop(error)
      return false
    }
  }

  /** The same sink, with every call on it recorded first. */
  turnSink(sink: RuntimeAgentTurnSink, turn: { extensionId: string; provider: string; modelId: string | null; userText: string }): RuntimeAgentTurnSink {
    this.write({ call: 'turn.start', ...turn })
    return {
      ...(sink.readyForSteer ? { readyForSteer: () => sink.readyForSteer?.() } : {}),
      ...(sink.reportDiagnostic ? { reportDiagnostic: (signal) => sink.reportDiagnostic?.(signal) } : {}),
      emitEvent: (event, modelId) => {
        this.write({ call: 'emitEvent', event, modelId })
        sink.emitEvent(event, modelId)
      },
      ...(sink.emitCanonicalEvents ? { emitCanonicalEvents: (events, modelId) => {
        this.write({ call: 'emitCanonicalEvents', events: this.recordedEvents(events), modelId })
        sink.emitCanonicalEvents?.(events, modelId)
      } } : {}),
      ...(sink.updateConversationTitle ? { updateConversationTitle: (update) => {
        this.write({ call: 'updateConversationTitle', update })
        sink.updateConversationTitle?.(update)
      } } : {}),
      end: (payload) => {
        this.write({ call: 'end', payload })
        sink.end(payload)
      },
    }
  }

  /**
   * Events on their way to the sink, as references where they are a
   * normalizer's output. A run that is exactly one call's whole output, in
   * order, is recorded as that ("all of call N"), not as its separate indexes.
   */
  private recordedEvents(events: RuntimeAgentCanonicalEventInput[]): RecordedEvent[] {
    const recorded: RecordedEvent[] = []
    for (let position = 0; position < events.length;) {
      const source = this.outputs.get(events[position])
      if (!source) {
        recorded.push({ event: verbatimEvent(events[position]) })
        position += 1
        continue
      }
      const [normalizer, seq, index] = source.from
      const whole = index === 0 && source.of > 0 && position + source.of <= events.length
        && Array.from({ length: source.of }, (_, offset) => this.outputs.get(events[position + offset])?.from)
          .every((from, offset) => from?.[0] === normalizer && from[1] === seq && from[2] === offset)
      if (whole) {
        recorded.push({ all: [normalizer, seq], count: source.of })
        position += source.of
      } else {
        recorded.push({ from: source.from })
        position += 1
      }
    }
    return recorded
  }

  /**
   * The same normalizer, with every call the harness makes on it recorded and
   * its outputs remembered, so an event later seen at the sink can be recorded
   * as "output N of that call" instead of as content.
   * @param forwards Methods whose result the harness sends to the sink whole.
   *   A replay then also sends events the current normalizer returns from a
   *   call that returned none when recorded.
   */
  normalizer<T extends object>(kind: string, args: unknown[], instance: T, forwards: readonly string[] = []): T {
    const id = `${kind}-${++this.normalizers}-${this.startedAt.toString(36)}`
    // Arguments that do not survive JSON cannot be replayed; such a
    // normalizer's events are then recorded as content.
    let replayable = this.write({ call: 'normalizer.new', normalizer: id, kind, args })
    let seq = 0
    const write = (entry: Record<string, unknown>) => this.write(entry)
    const outputs = this.outputs
    return new Proxy(instance, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown
        if (typeof value !== 'function' || typeof property !== 'string') return value
        return (...callArgs: unknown[]) => {
          const callSeq = seq++
          // Copied before the call, which may change its arguments, and
          // written after it, with how many events it returned.
          let recordedArgs: unknown[] | null = null
          if (replayable) {
            try {
              recordedArgs = JSON.parse(JSON.stringify(callArgs)) as unknown[]
            } catch {
              replayable = false
            }
          }
          let result: unknown
          let failure: { error: unknown } | null = null
          try {
            result = (value as (...inner: unknown[]) => unknown).apply(target, callArgs)
          } catch (error) {
            failure = { error }
          }
          if (recordedArgs) {
            const produced = failure ? [] : Array.isArray(result) ? result : [result]
            const events = produced.filter((output) => record(output)).length
            replayable = write({
              call: 'normalizer.call', normalizer: id, seq: callSeq, method: property, args: recordedArgs, outputs: events,
              ...(forwards.includes(property) ? { forward: true } : {}),
            })
            if (replayable) {
              const of = events === produced.length ? events : 0
              produced.forEach((output, index) => {
                if (record(output)) outputs.set(output as object, { from: [id, callSeq, index], of })
              })
            }
          }
          if (failure) throw failure.error
          return result
        }
      },
    })
  }
}

const recorders = new Map<string, ConversationRecorder>()
let latestRecorder: ConversationRecorder | null = null

function recordingFile(dir: string, conversationId: string): string {
  return path.join(dir, `${conversationId.replace(/[^A-Za-z0-9._-]/g, '_')}.jsonl`)
}

/** The recorder for a conversation in this process, when recording is on. */
export function conversationRecorder(
  conversationId: string,
  config: TurnRecordingConfig = turnRecordingConfig(),
  /** File name without extension; the conversation id by default. */
  fileStem: string = conversationId,
): ConversationRecorder | null {
  if (!config.recordDir) return null
  let recorder = recorders.get(conversationId)
  if (!recorder) {
    recorder = new ConversationRecorder({ file: recordingFile(config.recordDir, fileStem) })
    recorders.set(conversationId, recorder)
  }
  latestRecorder = recorder
  return recorder
}

/**
 * Called where a harness creates its normalizer. Returns the instance itself
 * unless a recording is in progress.
 * @param ids Ids the conversation may be known by at that point (chat id,
 *   conversation id). A worker serves one conversation's turn at a time, so
 *   when none matches the recorder of the turn that just started is used.
 * @param forwards Methods whose result the harness sends to the sink whole
 *   (see `ConversationRecorder.normalizer`).
 */
export function recordNormalizer<T extends object>(
  kind: string,
  ids: Array<string | undefined>,
  args: unknown[],
  instance: T,
  forwards: readonly string[] = [],
): T {
  if (recorders.size === 0) return instance
  const recorder = ids.map((id) => (id ? recorders.get(id) : undefined)).find(Boolean) ?? latestRecorder
  return recorder ? recorder.normalizer(kind, args, instance, forwards) : instance
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/

/**
 * A copy of recorded data with its clock times moved to the replay's clock.
 *
 * Provider messages and events carry absolute times (`startedAtMs`,
 * `completedAtMs`, ISO strings). The transcript mixes them with the times the
 * replayed events are stamped with, so left alone a tool would read "worked
 * for 21 hours": the distance between the recording and the replay.
 * @param retime Maps a recorded epoch-millisecond time to the replay's, or
 *   returns null for a number that is not a time from the recording.
 */
export function retimeRecorded<T>(value: T, retime: (epochMs: number) => number | null): T {
  if (typeof value === 'number') {
    const moved = retime(value)
    return (moved === null ? value : Math.round(moved)) as T
  }
  if (typeof value === 'string') {
    if (value.length > 30 || !ISO_TIME.test(value)) return value
    const moved = retime(Date.parse(value))
    return (moved === null ? value : new Date(moved).toISOString()) as T
  }
  if (Array.isArray(value)) {
    let changed = false
    const next = value.map((item) => { const moved = retimeRecorded(item, retime); if (moved !== item) changed = true; return moved })
    return (changed ? next : value) as T
  }
  if (value && typeof value === 'object') {
    let next: Record<string, unknown> | null = null
    for (const [key, item] of Object.entries(value)) {
      const moved = retimeRecorded(item, retime)
      if (moved !== item) (next ??= { ...(value as Record<string, unknown>) })[key] = moved
    }
    return (next ?? value) as T
  }
  return value
}

/** Builds a provider's current normalizer from its recorded constructor arguments. */
export type ReplayNormalizerFactory = (args: unknown[]) => object

export interface TurnReplayResult {
  calls: number
  /** Events produced by the current normalizer from recorded provider messages. */
  normalizedEvents: number
  /** Events sent as recorded. */
  verbatimEvents: number
  normalizerCalls: number
  /** Normalizer calls that threw, and recorded outputs the current normalizer no longer produces. */
  normalizerErrors: number
  missingOutputs: number
  /** Events the current normalizer returns that the recorded one did not, sent like the rest of their call. */
  addedEvents: number
  /**
   * Events the current normalizer returns that the recorded one did not, and
   * that were not sent: the harness did not pass that call's result on whole,
   * so the recording does not say what it would do with them.
   */
  unplacedOutputs: number
  /** Normalizer calls recorded before output counts were kept; added events cannot be seen for them. */
  untrackedCalls: number
  ended: boolean
  stopped: boolean
}

export interface ConversationReplayOptions {
  file: string
  /** Loads the factory for a normalizer kind (`codex`, `claude-code`). */
  normalizerFactory: (kind: string) => Promise<ReplayNormalizerFactory | null>
  speed?: number
  now?: () => number
  /** Waits `ms`, or less when `signal` aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<unknown>
  log?: (message: string) => void
}

/**
 * Plays a recording's turns in order, one per `replayTurn` call. The file is
 * read as it is played, so a long recording is never held in memory (that
 * memory would be the replay's, not the chat's).
 */
export class ConversationReplay {
  private readonly lines: Interface
  private readonly iterator: AsyncIterator<string>
  private readonly normalizers = new Map<string, object | null>()
  private readonly outputs = new Map<string, unknown[]>()
  /** By call: events the current normalizer returned beyond the recorded count, not sent so far. */
  private readonly unplaced = new Map<string, number>()
  private readonly now: () => number
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<unknown>
  private readonly speed: number
  private readonly log: (message: string) => void
  private headerRead = false
  private recordedBase = Number.NaN
  private retime: (epochMs: number) => number | null = () => null
  private pending: TurnRecordingEntry | null = null

  constructor(private readonly options: ConversationReplayOptions) {
    this.lines = createInterface({ input: createReadStream(options.file, 'utf8'), crlfDelay: Infinity })
    this.iterator = this.lines[Symbol.asyncIterator]()
    this.now = options.now ?? Date.now
    this.sleep = options.sleep ?? ((ms: number, signal?: AbortSignal) => delay(ms, undefined, { signal }).catch(() => {}))
    this.speed = options.speed && options.speed > 0 ? options.speed : 1
    this.log = options.log ?? ((message: string) => process.stderr.write(`${message}\n`))
  }

  close(): void {
    this.lines.close()
  }

  private async next(): Promise<TurnRecordingEntry | null> {
    if (this.pending) {
      const entry = this.pending
      this.pending = null
      return entry
    }
    for (;;) {
      const { value, done } = await this.iterator.next()
      if (done) return null
      if (!value) continue
      const parsed = JSON.parse(value) as TurnRecordingEntry | TurnRecordingHeader
      if (!this.headerRead) {
        const header = parsed as TurnRecordingHeader
        if (header.format !== TURN_RECORDING_FORMAT || header.version !== TURN_RECORDING_VERSION) {
          throw new Error(`${this.options.file} is not a version ${TURN_RECORDING_VERSION} chat turn recording`)
        }
        this.headerRead = true
        this.recordedBase = Date.parse(header.recordedAt)
        continue
      }
      return this.retimed(parsed as TurnRecordingEntry)
    }
  }

  /** The entry with the clock times in its content (never its own fields) moved to the replay's clock. */
  private retimed(entry: TurnRecordingEntry): TurnRecordingEntry {
    const retime = (epochMs: number) => this.retime(epochMs)
    switch (entry.call) {
      case 'normalizer.new':
      case 'normalizer.call':
        return { ...entry, args: retimeRecorded(entry.args, retime) }
      case 'emitCanonicalEvents':
        return { ...entry, events: entry.events.map((recorded) => ('event' in recorded ? { event: retimeRecorded(recorded.event, retime) } : recorded)) }
      case 'emitEvent':
        return { ...entry, event: retimeRecorded(entry.event, retime) }
      default:
        return entry
    }
  }

  /**
   * @param send The turn's sink, once there is one: a call whose result the
   *   harness forwards whole, and that returned nothing when recorded, has no
   *   recorded emit to carry what the current normalizer returns.
   */
  private async applyNormalizerEntry(
    entry: TurnRecordingEntry,
    result: TurnReplayResult,
    send?: (events: RuntimeAgentCanonicalEventInput[]) => void,
  ): Promise<void> {
    if (entry.call === 'normalizer.new') {
      const factory = await this.options.normalizerFactory(entry.kind)
      try {
        this.normalizers.set(entry.normalizer, factory ? factory(entry.args) : null)
      } catch (error) {
        result.normalizerErrors += 1
        this.normalizers.set(entry.normalizer, null)
        this.log(`[chat-turn-replay] could not create the ${entry.kind} normalizer: ${error instanceof Error ? error.message : String(error)}`)
      }
      return
    }
    if (entry.call !== 'normalizer.call') return
    const instance = this.normalizers.get(entry.normalizer) as Record<string, unknown> | null | undefined
    const method = instance?.[entry.method]
    if (!instance || typeof method !== 'function') {
      result.normalizerErrors += 1
      return
    }
    result.normalizerCalls += 1
    try {
      const output = (method as (...args: unknown[]) => unknown).apply(instance, entry.args)
      const key = `${entry.normalizer}:${entry.seq}`
      const produced = Array.isArray(output) ? output : [output]
      this.outputs.set(key, produced)
      if (entry.outputs === undefined) {
        result.untrackedCalls += 1
        return
      }
      const events = produced.filter((item) => record(item)) as RuntimeAgentCanonicalEventInput[]
      if (events.length <= entry.outputs) return
      if (entry.forward && entry.outputs === 0 && send) {
        send(events)
        result.normalizedEvents += events.length
        result.addedEvents += events.length
        return
      }
      // Sent later if the recorded emit is the call's whole output.
      this.unplaced.set(key, events.length - entry.outputs)
    } catch (error) {
      result.normalizerErrors += 1
      this.log(`[chat-turn-replay] ${entry.method} failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Play the next recorded turn into `sink`.
   * @param isActive False once the turn was cancelled; the replay then stops.
   * @param signal Aborted to stop the replay without waiting for the next recorded call.
   * @returns null when the recording has no further turn.
   */
  async replayTurn(sink: RuntimeAgentTurnSink, isActive: () => boolean = () => true, signal?: AbortSignal): Promise<TurnReplayResult | null> {
    const result: TurnReplayResult = {
      calls: 0, normalizedEvents: 0, verbatimEvents: 0, normalizerCalls: 0, normalizerErrors: 0, missingOutputs: 0,
      addedEvents: 0, unplacedOutputs: 0, untrackedCalls: 0, ended: false, stopped: false,
    }
    // However the turn ends, what was left unsent is reported with it.
    const settle = (): TurnReplayResult => {
      for (const count of this.unplaced.values()) result.unplacedOutputs += count
      this.unplaced.clear()
      return result
    }
    // Up to this turn's start: a session-scoped normalizer can be created, and
    // used, before the turn's sink exists.
    let turnStart: TurnRecordingEntry | null = null
    for (;;) {
      const entry = await this.next()
      if (!entry) return null
      if (entry.call === 'turn.start') { turnStart = entry; break }
      await this.applyNormalizerEntry(entry, result)
    }
    const recordedStart = turnStart.at
    const startedAt = this.now()
    let modelId = turnStart.modelId ?? ''
    const send = (events: RuntimeAgentCanonicalEventInput[]) => sink.emitCanonicalEvents?.(events, modelId)
    // From here on, a time recorded during this turn lands at the same point
    // of the replayed turn. Only numbers from around the recording are times.
    const recordedTurnStart = this.recordedBase + recordedStart
    this.retime = (epochMs) => (Number.isFinite(this.recordedBase) && epochMs > this.recordedBase - 3_600_000 && epochMs < this.recordedBase + 7 * 86_400_000
      ? startedAt + (epochMs - recordedTurnStart) / this.speed
      : null)
    for (;;) {
      const entry = await this.next()
      if (!entry) break
      if (entry.call === 'turn.start') { this.pending = entry; break }
      const wait = startedAt + (entry.at - recordedStart) / this.speed - this.now()
      if (wait > 0) await this.sleep(wait, signal)
      if (signal?.aborted || !isActive()) { result.stopped = true; return settle() }
      result.calls += 1
      switch (entry.call) {
        case 'normalizer.new':
        case 'normalizer.call':
          await this.applyNormalizerEntry(entry, result, send)
          break
        case 'emitCanonicalEvents': {
          modelId = entry.modelId
          const events: RuntimeAgentCanonicalEventInput[] = []
          for (const recorded of entry.events) {
            if ('event' in recorded) {
              // Stamped when replayed, as a live harness's events are.
              const { createdAt: _recordedAt, ...event } = recorded.event
              events.push(event)
              result.verbatimEvents += 1
              continue
            }
            if ('all' in recorded) {
              // The harness sent this call's result whole: so does the replay,
              // whether the current normalizer returns more events or fewer.
              const key = `${recorded.all[0]}:${recorded.all[1]}`
              const current = (this.outputs.get(key) ?? []).filter((item) => record(item)) as RuntimeAgentCanonicalEventInput[]
              events.push(...current)
              result.normalizedEvents += current.length
              if (current.length < recorded.count) result.missingOutputs += recorded.count - current.length
              else result.addedEvents += current.length - recorded.count
              this.unplaced.delete(key)
              continue
            }
            const [normalizer, seq, index] = recorded.from
            const output = this.outputs.get(`${normalizer}:${seq}`)?.[index]
            if (record(output)) {
              events.push(output as RuntimeAgentCanonicalEventInput)
              result.normalizedEvents += 1
            } else {
              result.missingOutputs += 1
            }
          }
          if (events.length > 0) sink.emitCanonicalEvents?.(events, entry.modelId)
          break
        }
        case 'emitEvent':
          result.verbatimEvents += 1
          sink.emitEvent({ ...entry.event, timestampMs: undefined }, entry.modelId)
          break
        case 'updateConversationTitle':
          sink.updateConversationTitle?.(entry.update)
          break
        case 'authFallback':
          // Retired from RuntimeAgentTurnSink; keep as a no-op when replaying older recordings.
          break
        case 'end':
          result.ended = true
          this.outputs.clear()
          sink.end(entry.payload)
          return settle()
      }
    }
    // A recording cut short (the recorded app died mid-turn) still has to end
    // the replayed turn, or the page would wait forever.
    if (isActive()) {
      result.ended = true
      sink.end({ ok: true })
    }
    return settle()
  }
}

const replays = new Map<string, ConversationReplay>()

/** The replay for a conversation in this process: its turns are consumed in order. */
export function conversationReplay(conversationId: string, options: ConversationReplayOptions): ConversationReplay {
  let replay = replays.get(conversationId)
  if (!replay) {
    replay = new ConversationReplay(options)
    replays.set(conversationId, replay)
  }
  return replay
}

export interface TurnInterception {
  extension: { id: string; provider: string }
  chatId: string
  requestId: string
  modelId: string | null
  userText: string
  /** The turn's real sink. */
  sink: RuntimeAgentTurnSink
  /** False once the turn is no longer the one in progress; a replay then stops at its next recorded call. */
  isActive?: () => boolean
  normalizerFactory: ConversationReplayOptions['normalizerFactory']
  config?: TurnRecordingConfig
  log?: (message: string) => void
  /** Called when a replayed turn is over, however it ended. */
  onReplaySettled?: () => void
}

// Turns being replayed in this process, by request id.
const replayedTurns = new Map<string, AbortController>()

/**
 * Stop a turn this process is replaying, as Stop does for a running harness.
 * The turn ends as aborted without waiting for its next recorded call.
 * @returns false when this process is not replaying that turn.
 */
export function stopReplayedTurn(requestId: string): boolean {
  const controller = replayedTurns.get(requestId)
  if (!controller) return false
  controller.abort()
  return true
}

/**
 * The one place a turn is recorded or replaced by a replay, called by
 * whichever process is about to start the harness: the provider worker for
 * Codex and Cursor, the main process for Claude Code, which runs there.
 * @returns the sink to start the harness with, or null when the turn is being
 *   replayed from a recording and the harness must not be started.
 */
export function interceptTurn(turn: TurnInterception): RuntimeAgentTurnSink | null {
  const config = turn.config ?? turnRecordingConfig()
  const log = turn.log ?? ((message: string) => process.stderr.write(`${message}\n`))
  if (config.replayPath) {
    const replay = conversationReplay(turn.chatId, { file: config.replayPath, speed: config.replaySpeed, normalizerFactory: turn.normalizerFactory, log })
    const stop = new AbortController()
    replayedTurns.set(turn.requestId, stop)
    void replay.replayTurn(turn.sink, turn.isActive, stop.signal).then((result) => {
      log(`[chat-turn-replay] ${JSON.stringify({ requestId: turn.requestId, extensionId: turn.extension.id, ...(result ?? { noTurnLeft: true }) })}`)
      if (!result) turn.sink.end({ ok: false, reason: 'error', message: 'The turn recording has no further turn to replay.' })
      else if (result.stopped) turn.sink.end({ ok: false, reason: 'aborted' })
    }, (error: unknown) => {
      turn.sink.end({ ok: false, reason: 'error', message: `Turn replay failed: ${error instanceof Error ? error.message : String(error)}` })
    }).finally(() => {
      if (replayedTurns.get(turn.requestId) === stop) replayedTurns.delete(turn.requestId)
      turn.onReplaySettled?.()
    })
    return null
  }
  const recorder = conversationRecorder(turn.chatId, config, `${turn.chatId}.${turn.extension.id}`)
  return recorder
    ? recorder.turnSink(turn.sink, { extensionId: turn.extension.id, provider: turn.extension.provider, modelId: turn.modelId, userText: turn.userText })
    : turn.sink
}
