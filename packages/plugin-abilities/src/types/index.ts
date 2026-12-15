/**
 * Abilities System - Minimal Type Definitions
 * 
 * Stripped down to essentials for testing core concept:
 * - Full step union mirroring the validator schema (the minimal
 *   executor currently runs script steps only)
 * - Single execution tracking
 * - No session management
 */

import type { z } from 'zod'
import type {
  AbilitySchema,
  AgentStepSchema,
  ApprovalOptionSchema,
  ApprovalStepSchema,
  BaseStepSchema,
  InputDefinitionSchema,
  ScriptStepSchema,
  SettingsSchema,
  SkillStepSchema,
  StepSchema,
  TriggersSchema,
  ValidationConfigSchema,
  WorkflowStepSchema,
} from '../schema/step.js'

// ─────────────────────────────────────────────────────────────
// INPUT TYPES
// ─────────────────────────────────────────────────────────────

export type InputDefinition = z.infer<typeof InputDefinitionSchema>
export type InputType = InputDefinition['type']

export type InputValues = Record<string, unknown>

// ─────────────────────────────────────────────────────────────
// STEP TYPES (mirrors the validator StepSchema discriminated union)
// ─────────────────────────────────────────────────────────────

export type StepValidation = z.infer<typeof ValidationConfigSchema>
export type BaseStep = z.infer<typeof BaseStepSchema>
export type ScriptStep = z.infer<typeof ScriptStepSchema>
export type AgentStep = z.infer<typeof AgentStepSchema>
export type SkillStep = z.infer<typeof SkillStepSchema>
export type ApprovalOption = z.infer<typeof ApprovalOptionSchema>
export type ApprovalStep = z.infer<typeof ApprovalStepSchema>
export type WorkflowStep = z.infer<typeof WorkflowStepSchema>
export type Step = z.infer<typeof StepSchema>

// ─────────────────────────────────────────────────────────────
// ABILITY DEFINITION
// ─────────────────────────────────────────────────────────────

export type AbilityTriggers = z.infer<typeof TriggersSchema>

export type AbilitySettings = z.infer<typeof SettingsSchema>
export type AbilityEnforcement = NonNullable<AbilitySettings['enforcement']>
export type AbilityOnFailure = NonNullable<AbilitySettings['on_failure']>

// The schema describes the on-disk YAML; `_meta` and `source` are attached
// by the loader at load time (after validation, so the zod schema's
// strip-unknown-keys behavior does not remove them).
export type Ability = z.infer<typeof AbilitySchema> & {
  _meta?: {
    filePath: string
    directory: string
    loadedAt?: number
  }
  /** Where the ability was loaded from. Project abilities may run shell. */
  source?: 'project' | 'global'
}

// ─────────────────────────────────────────────────────────────
// EXECUTION TYPES
// ─────────────────────────────────────────────────────────────

export type ExecutionStatus = 'running' | 'completed' | 'failed' | 'cancelled'
export type StepStatus = 'completed' | 'failed' | 'skipped'

export interface StepResult {
  stepId: string
  status: StepStatus
  output?: string
  error?: string
  startedAt: number
  completedAt: number
  duration: number
}

export interface AbilityExecution {
  id: string
  ability: Ability
  inputs: InputValues
  status: ExecutionStatus
  currentStep: Step | null
  currentStepIndex: number
  completedSteps: StepResult[]
  pendingSteps: Step[]
  startedAt: number
  completedAt?: number
  error?: string
}

// ─────────────────────────────────────────────────────────────
// VALIDATION TYPES
// ─────────────────────────────────────────────────────────────

export interface ValidationError {
  path: string
  message: string
  code?: string
}

export interface ValidationResult {
  valid: boolean
  errors: ValidationError[]
  ability?: Ability
}

// ─────────────────────────────────────────────────────────────
// LOADER TYPES
// ─────────────────────────────────────────────────────────────

export interface LoaderOptions {
  projectDir?: string
  globalDir?: string
  includeGlobal?: boolean
}

export interface LoadedAbility {
  ability: Ability
  filePath: string
  source: 'project' | 'global'
}

// ─────────────────────────────────────────────────────────────
// EXECUTOR TYPES
// ─────────────────────────────────────────────────────────────

export interface AgentExecutor {
  call(options: { agent: string; prompt: string }): Promise<string>
  background(options: { agent: string; prompt: string }): Promise<string>
}

export interface SkillExecutor {
  load(name: string): Promise<string>
}

export interface ApprovalExecutor {
  request(options: { prompt: string; options?: string[] }): Promise<boolean>
}

export interface AbilityRegistry {
  get(name: string): Ability | undefined
  execute(ability: Ability, inputs: InputValues): Promise<AbilityExecution>
}

export interface ExecutorContext {
  cwd: string
  env: Record<string, string>
  agents?: AgentExecutor
  skills?: SkillExecutor
  approval?: ApprovalExecutor
  abilities?: AbilityRegistry
  onStepStart?: (step: Step) => void
  onStepComplete?: (step: Step, result: StepResult) => void
  onStepFail?: (step: Step, result: StepResult) => void
}
