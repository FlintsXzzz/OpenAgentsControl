import type { Ability, ExecutorContext, Step, StepResult } from './types/index.js'
import { executeAbility } from './executor/index.js'

/**
 * Shared plumbing for the two plugin entrypoints.
 *
 * `plugin.ts` is the rich, instruction-driven entrypoint (agent bindings,
 * toasts, per-step tool policies); `opencode-plugin.ts` is the minimal
 * OpenCode adapter. Both need the same always-allowed tool list and the
 * same executor-context wiring, which live here.
 */

// Read-only/status tools that are safe during any step type.
// `ability.cancel` is deliberately NOT here: cancelling mid-step is only
// allowed where the step's own policy permits it (e.g. approval steps), so a
// script step cannot be cancelled through the very tool channel it blocks.
export const READ_ONLY_ALLOWED_TOOLS = [
  'ability.list',
  'ability.status',
  'read',
  'glob',
  'grep',
]

// The instruction-driven entrypoint additionally always allows TODO and
// LSP inspection tools. opencode-plugin.ts deliberately keeps the narrower
// read-only set above, so its tool-blocking behavior is unchanged.
export const ALWAYS_ALLOWED_TOOLS = [
  ...READ_ONLY_ALLOWED_TOOLS,
  'todoread',
  'lsp_hover',
  'lsp_diagnostics',
  'lsp_document_symbols',
]

export interface ExecutorContextHooks {
  onStepStart?: (step: Step) => void
  onStepComplete?: (step: Step, result: StepResult) => void
  onStepFail?: (step: Step, result: StepResult) => void
}

export interface ExecutorContextOptions {
  cwd: string
  getAbility: (name: string) => Ability | undefined
  hooks?: ExecutorContextHooks
}

/**
 * Build the ExecutorContext shared by both entrypoints.
 *
 * agents/skills/approval are deliberately NOT wired: the agent flow in
 * both entrypoints is the tool-blocking instruction path, and
 * executor-internal calls with placeholder stubs would fake-complete
 * those steps. Leaving them undefined makes such steps fail clearly.
 */
export function buildExecutorContext(options: ExecutorContextOptions): ExecutorContext {
  return {
    cwd: options.cwd,
    env: {},
    // Workflow steps resolve/execute sibling abilities through this
    // registry, rebuilding the same context for the nested execution.
    abilities: {
      get: options.getAbility,
      execute: async (ability, inputs) =>
        executeAbility(ability, inputs, buildExecutorContext(options)),
    },
    onStepStart: options.hooks?.onStepStart,
    onStepComplete: options.hooks?.onStepComplete,
    onStepFail: options.hooks?.onStepFail,
  }
}
