"use client"

import { useState } from "react"

import type {
  WorkflowEvent,
  WorkflowMachine,
  WorkflowState,
} from "@/lib/state-machines/core"

/**
 * React binding for any pure `WorkflowMachine`.
 *
 * Built exclusively on `useState` + functional updater so:
 * 1. Concurrent async settlements always transition against the freshest state.
 * 2. `send` is referentially stable for the lifetime of the component (since
 *    React guarantees `setState` identity stability and machines are static).
 * 3. It stays 100% compatible with every hook-stubbed Vitest test in the repo.
 */
export function useWorkflowMachine<
  State extends WorkflowState,
  Event extends WorkflowEvent,
>(
  machine: WorkflowMachine<State, Event>,
  initialState: State,
): readonly [state: State, send: (event: Event) => void]
export function useWorkflowMachine<
  State extends WorkflowState,
  Event extends WorkflowEvent,
>(
  machine: WorkflowMachine<State, Event>,
  initialState: () => State,
): readonly [state: State, send: (event: Event) => void]
export function useWorkflowMachine<
  State extends WorkflowState,
  Event extends WorkflowEvent,
>(
  machine: WorkflowMachine<State, Event>,
  initialState: State | (() => State),
): readonly [state: State, send: (event: Event) => void] {
  const [state, setState] = useState<State>(initialState)
  const [send] = useState(() => (event: Event) => {
    setState((current) => machine.reduce(current, event))
  })

  return [state, send] as const
}
