import type { Ability, AbilityExecution, ExecutorContext } from '../types/index.js'
import { executeAbility } from './index.js'

/**
 * Minimal ExecutionManager
 * 
 * Simplified to track SINGLE execution at a time.
 * No session management, no cleanup timers, no multi-execution.
 * 
 * This is the bare minimum to test the core concept.
 */
const MAX_EXECUTION_HISTORY = 50

export class ExecutionManager {
  private activeExecution: AbilityExecution | null = null
  private activeAbort: AbortController | null = null
  private history = new Map<string, AbilityExecution>()

  async execute(
    ability: Ability,
    inputs: Record<string, unknown>,
    ctx: ExecutorContext
  ): Promise<AbilityExecution> {
    // Block concurrent executions
    if (this.activeExecution && this.activeExecution.status === 'running') {
      throw new Error(`Already executing ability: ${this.activeExecution.ability.name}`)
    }

    console.log(`[abilities] Starting execution: ${ability.name}`)

    // Track the live execution object from the moment the executor
    // creates it, so getActive()/get()/cancel() work *during* a run
    // (plugin tool-blocking and sdk status/waitFor polling rely on it).
    // Previously the execution was only recorded after completion,
    // when activeExecution was immediately cleared again.
    let live: AbilityExecution | null = null
    try {
      const execution = await executeAbility(ability, inputs, ctx, {
        onExecutionCreated: (created) => {
          live = created
          this.activeExecution = created
        },
        onStepController: (controller) => {
          this.activeAbort = controller
        },
      })

      this.history.set(execution.id, execution)
      while (this.history.size > MAX_EXECUTION_HISTORY) {
        const oldest = this.history.keys().next().value
        if (oldest === undefined) break
        this.history.delete(oldest)
      }

      return execution
    } finally {
      // Always release the slot, even if the executor throws before or
      // after creating the live execution (previously a throw left the
      // manager stuck 'running' forever).
      if (this.activeExecution === live) {
        this.activeExecution = null
      }
      this.activeAbort = null
    }
  }

  getActive(): AbilityExecution | null {
    return this.activeExecution
  }

  /**
   * Single-flight manager: with no id, returns the active execution;
   * with an id, returns the active one if it matches, otherwise the
   * retained completed execution with that id (history capped at 50).
   */
  get(executionId?: string): AbilityExecution | null {
    if (this.activeExecution && (executionId === undefined || this.activeExecution.id === executionId)) {
      return this.activeExecution
    }
    if (executionId === undefined) return null
    return this.history.get(executionId) ?? null
  }

  /** Completed executions retained in history, oldest first. */
  list(): AbilityExecution[] {
    return [...this.history.values()]
  }

  cancelActive(): boolean {
    if (!this.activeExecution || this.activeExecution.status !== 'running') {
      return false
    }
    // Mark cancelled for cooperative checks between steps, then abort the
    // in-flight step. Script steps kill their process group on abort, so a
    // long-running command stops promptly instead of running to completion.
    this.activeExecution.status = 'cancelled'
    this.activeExecution.error = 'Cancelled by user'
    this.activeExecution.completedAt = Date.now()
    this.activeAbort?.abort()
    this.activeAbort = null
    this.activeExecution = null
    return true
  }

  cancel(executionId?: string): boolean {
    if (executionId !== undefined && this.activeExecution?.id !== executionId) {
      return false
    }
    return this.cancelActive()
  }

  /**
   * The minimal manager tracks one global execution with no session
   * ownership, so any session deletion cancels the active execution.
   * Returns whether an execution was cancelled.
   */
  onSessionDeleted(_sessionId: string): boolean {
    return this.cancelActive()
  }

  cleanup(): void {
    this.activeExecution = null
    this.history.clear()
  }
}
