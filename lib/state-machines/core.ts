/**
 * Zero-dependency explicit state-machine primitives shared across domain
 * persistence services (server) and interactive UI workflows (client).
 *
 * Two complementary abstractions cover every stateful lifecycle in the portal:
 * - `defineLifecycleMachine`: finite-state transition tables for persisted
 *   domain entities, with runtime guards (`canTransition`, `assertTransition`)
 *   and graph introspection (`describeGraph`).
 * - `defineWorkflowMachine`: discriminated-union state machines for rich UI
 *   and async workflows, where each state carries only the data valid in that
 *   state so impossible flag combinations cannot be constructed.
 */

export function assertNever(value: never, context = "Unexpected state"): never {
  throw new Error(`${context}: ${JSON.stringify(value)}`)
}

export class InvalidStateTransitionError<
  State extends string = string,
  Event extends string = string,
> extends Error {
  readonly machineId: string
  readonly from: State
  readonly event: Event
  readonly allowedEvents: readonly Event[]

  constructor({
    allowedEvents,
    event,
    from,
    machineId,
    message,
  }: {
    allowedEvents: readonly Event[]
    event: Event
    from: State
    machineId: string
    message?: string
  }) {
    const allowedSummary = allowedEvents.length ? allowedEvents.join(", ") : "none (terminal state)"
    super(
      message
        ?? `Invalid state transition in "${machineId}": cannot apply "${event}" from "${from}" (allowed: ${allowedSummary}).`,
    )
    this.name = "InvalidStateTransitionError"
    this.machineId = machineId
    this.from = from
    this.event = event
    this.allowedEvents = allowedEvents
  }
}

export type TransitionTable<State extends string, Event extends string> = Readonly<
  Record<State, Readonly<Partial<Record<Event, State>>>>
>

export type LifecycleMachineSpec<State extends string, Event extends string> = {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly states: readonly State[]
  readonly initialState: State
  readonly terminalStates: readonly State[]
  readonly transitions: TransitionTable<State, Event>
  readonly invariants: readonly string[]
}

export type LifecycleGraphEdge<State extends string = string, Event extends string = string> = {
  readonly from: State
  readonly event: Event
  readonly to: State
}

export type LifecycleGraphDescription<
  State extends string = string,
  Event extends string = string,
> = {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly states: readonly State[]
  readonly initialState: State
  readonly terminalStates: readonly State[]
  readonly edges: readonly LifecycleGraphEdge<State, Event>[]
  readonly invariants: readonly string[]
}

export type LifecycleMachine<State extends string, Event extends string> =
  LifecycleMachineSpec<State, Event> & {
    readonly allowedEvents: (from: State) => readonly Event[]
    readonly assertTransition: (from: State, event: Event, message?: string) => State
    readonly canTransition: (from: State, event: Event) => boolean
    readonly describeGraph: () => LifecycleGraphDescription<State, Event>
    readonly isTerminal: (state: State) => boolean
    readonly nextState: (from: State, event: Event) => State | null
  }

export function defineLifecycleMachine<
  const State extends string,
  const Event extends string,
>(spec: LifecycleMachineSpec<State, Event>): LifecycleMachine<State, Event> {
  const terminalSet = new Set<State>(spec.terminalStates)

  function allowedEvents(from: State): readonly Event[] {
    const outgoing = spec.transitions[from]
    if (!outgoing) return []
    return Object.keys(outgoing) as Event[]
  }

  function nextState(from: State, event: Event): State | null {
    const outgoing = spec.transitions[from]
    if (!outgoing || !Object.prototype.hasOwnProperty.call(outgoing, event)) return null
    return outgoing[event] ?? null
  }

  function canTransition(from: State, event: Event): boolean {
    return nextState(from, event) !== null
  }

  function assertTransition(from: State, event: Event, message?: string): State {
    const target = nextState(from, event)
    if (target === null) {
      throw new InvalidStateTransitionError({
        allowedEvents: allowedEvents(from),
        event,
        from,
        machineId: spec.id,
        message,
      })
    }
    return target
  }

  function isTerminal(state: State): boolean {
    return terminalSet.has(state)
  }

  function describeGraph(): LifecycleGraphDescription<State, Event> {
    const edges: LifecycleGraphEdge<State, Event>[] = []
    for (const from of spec.states) {
      const outgoing = spec.transitions[from]
      if (!outgoing) continue
      for (const [event, to] of Object.entries(outgoing) as Array<[Event, State | undefined]>) {
        if (to !== undefined) {
          edges.push({ event, from, to })
        }
      }
    }
    return {
      description: spec.description,
      edges,
      id: spec.id,
      initialState: spec.initialState,
      invariants: spec.invariants,
      name: spec.name,
      states: spec.states,
      terminalStates: spec.terminalStates,
    }
  }

  return {
    ...spec,
    allowedEvents,
    assertTransition,
    canTransition,
    describeGraph,
    isTerminal,
    nextState,
  }
}

export type WorkflowState = { readonly kind: string }
export type WorkflowEvent = { readonly type: string }

export type WorkflowMachineMetadata = {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly states: readonly string[]
  readonly invariants: readonly string[]
}

export type WorkflowMachineSpec<
  State extends WorkflowState,
  Event extends WorkflowEvent,
> = {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly states: readonly State["kind"][]
  readonly invariants: readonly string[]
  readonly reduce: (state: State, event: Event) => State
}

export type WorkflowMachine<
  State extends WorkflowState,
  Event extends WorkflowEvent,
> = WorkflowMachineSpec<State, Event> & {
  readonly describe: () => WorkflowMachineMetadata
  readonly transition: (state: State, event: Event) => State
}

export function defineWorkflowMachine<
  State extends WorkflowState,
  Event extends WorkflowEvent,
>(spec: WorkflowMachineSpec<State, Event>): WorkflowMachine<State, Event> {
  return {
    ...spec,
    describe: () => ({
      description: spec.description,
      id: spec.id,
      invariants: spec.invariants,
      name: spec.name,
      states: spec.states,
    }),
    transition: (state, event) => spec.reduce(state, event),
  }
}
