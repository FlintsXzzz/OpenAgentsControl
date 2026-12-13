/**
 * Abilities System - Minimal Type Definitions
 * 
 * Stripped down to essentials for testing core concept:
 * - Full step union mirroring the validator schema (the minimal
 *   executor currently runs script steps only)
 * - Single execution tracking
 * - No session management
 */

// ─────────────────────────────────────────────────────────────
// INPUT TYPES
// ─────────────────────────────────────────────────────────────

export type InputType = 'string' | 'number' | 'boolean' | 'array' | 'object'

export interface InputDefinition {
  type: InputType
  required?: boolean
  default?: unknown
  description?: string
  pattern?: string
  enum?: string[]
  minLength?: number
  maxLength?: number
  min?: number
  max?: number
}

export type InputValues = Record<string, unknown>

// ─────────────────────────────────────────────────────────────
// STEP TYPES (mirrors the validator StepSchema discriminated union)
// ─────────────────────────────────────────────────────────────

export interface StepValidation {
  exit_code?: number
  stdout_contains?: string
  stderr_contains?: string
  file_exists?: string
}

export interface BaseStep {
  id: string
  description?: string
  needs?: string[]
  when?: string
  timeout?: string
  on_failure?: 'stop' | 'continue' | 'retry' | 'ask'
  max_retries?: number
}

export interface ScriptStep extends BaseStep {
  type: 'script'
  run: string
  cwd?: string
  env?: Record<string, string>
  validation?: StepValidation
}

export interface AgentStep extends BaseStep {
  type: 'agent'
  agent: string
  prompt: string
  context?: string[]
  summarize?: boolean | string
}

export interface SkillStep extends BaseStep {
  type: 'skill'
  skill: string
  inputs?: Record<string, unknown>
}

export interface ApprovalOption {
  label: string
  value: string
}

export interface ApprovalStep extends BaseStep {
  type: 'approval'
  prompt: string
  options?: ApprovalOption[]
}

export interface WorkflowStep extends BaseStep {
  type: 'workflow'
  workflow: string
  inputs?: Record<string, unknown>
}

export type Step = ScriptStep | AgentStep | SkillStep | ApprovalStep | WorkflowStep

// ─────────────────────────────────────────────────────────────
// ABILITY DEFINITION
// ─────────────────────────────────────────────────────────────

export interface AbilityTriggers {
  keywords?: string[]
  patterns?: string[]
}

export type AbilityEnforcement = 'strict' | 'normal' | 'loose'
export type AbilityOnFailure = 'stop' | 'continue' | 'retry' | 'ask'
export type AbilityApprovalMode = 'plan' | 'checkpoint' | 'none'

export interface AbilitySettings {
  timeout?: string
  parallel?: boolean
  enforcement?: AbilityEnforcement
  approval?: AbilityApprovalMode
  on_failure?: AbilityOnFailure
}

export interface AbilityHooks {
  before?: string[]
  after?: string[]
}

export interface Ability {
  name: string
  description: string
  version?: string
  triggers?: AbilityTriggers
  inputs?: Record<string, InputDefinition>
  steps: Step[]
  settings?: AbilitySettings
  hooks?: AbilityHooks
  compatible_agents?: string[]
  exclusive_agent?: string
  _meta?: {
    filePath: string
    directory: string
    loadedAt?: number
  }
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
