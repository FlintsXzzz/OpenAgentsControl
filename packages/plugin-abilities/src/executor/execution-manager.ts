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
export class ExecutionManager {
  private activeExecution: AbilityExecution | null = null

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
    const execution = await executeAbility(ability, inputs, ctx, {
      onExecutionCreated: (live) => {
        this.activeExecution = live
      },
    })

    if (this.activeExecution === execution) {
      this.activeExecution = null
    }

    return execution
  }

  getActive(): AbilityExecution | null {
    return this.activeExecution
  }

  /** Single-flight manager: returns the active execution if it matches `id`. */
  get(executionId?: string): AbilityExecution | null {
    if (!this.activeExecution) return null
    if (executionId !== undefined && this.activeExecution.id !== executionId) return null
    return this.activeExecution
  }

  cancelActive(): boolean {
    if (!this.activeExecution || this.activeExecution.status !== 'running') {
      return false
    }
    // Cooperative: the executor checks status between steps and stops.
    // The currently running script step itself is not killed.
    this.activeExecution.status = 'cancelled'
    this.activeExecution.error = 'Cancelled by user'
    this.activeExecution.completedAt = Date.now()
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
  }
}
