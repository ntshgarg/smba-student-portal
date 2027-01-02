/**
 * Canonical State-Machine Registry for SMBA Student Portal.
 *
 * All persisted domain lifecycles (`domain.ts`) and multi-phase client UI
 * workflows (`workflows.ts`) are defined and exported here so engineers and
 * AI agents can discover every state graph, allowed transition, and invariant
 * from one entry point.
 */

export * from "./core"
export * from "./domain"
export * from "./workflows"

import { ALL_DOMAIN_LIFECYCLE_MACHINES } from "./domain"
import { ALL_WORKFLOW_MACHINE_METADATA } from "./workflows"

export const STATE_MACHINE_REGISTRY = {
  domainLifecycles: ALL_DOMAIN_LIFECYCLE_MACHINES,
  uiWorkflows: ALL_WORKFLOW_MACHINE_METADATA,
} as const
