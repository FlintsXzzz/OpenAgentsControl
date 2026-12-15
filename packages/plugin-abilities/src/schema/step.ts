import { z } from 'zod'

/**
 * Canonical zod schemas for ability definitions.
 *
 * This is the single source of truth for the shape of an ability: the
 * validator parses YAML with these schemas, and `types/index.ts` derives
 * the public TypeScript types from them (`z.infer`). Keeping both in one
 * place prevents the type definitions and the runtime validation from
 * drifting apart.
 */

export const InputDefinitionSchema = z.object({
  type: z.enum(['string', 'number', 'boolean', 'array', 'object']),
  required: z.boolean().optional(),
  default: z.unknown().optional(),
  description: z.string().optional(),
  pattern: z.string().optional(),
  enum: z.array(z.string()).optional(),
  minLength: z.number().optional(),
  maxLength: z.number().optional(),
  min: z.number().optional(),
  max: z.number().optional(),
})

export const ValidationConfigSchema = z.object({
  exit_code: z.number().optional(),
  stdout_contains: z.string().optional(),
  stderr_contains: z.string().optional(),
  file_exists: z.string().optional(),
})

export const BaseStepSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/, 'Step ID must be lowercase alphanumeric with hyphens'),
  description: z.string().optional(),
  needs: z.array(z.string()).optional(),
  when: z.string().optional(),
  timeout: z.string().optional(),
  on_failure: z.enum(['stop', 'continue', 'retry', 'ask']).optional(),
  max_retries: z.number().optional(),
})

export const ScriptStepSchema = BaseStepSchema.extend({
  type: z.literal('script'),
  run: z.string().min(1, 'Script command is required'),
  cwd: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  validation: ValidationConfigSchema.optional(),
})

export const AgentStepSchema = BaseStepSchema.extend({
  type: z.literal('agent'),
  agent: z.string().min(1, 'Agent name is required'),
  prompt: z.string().min(1, 'Prompt is required'),
  context: z.array(z.string()).optional(),
  summarize: z.union([z.boolean(), z.string()]).optional(),
})

export const SkillStepSchema = BaseStepSchema.extend({
  type: z.literal('skill'),
  skill: z.string().min(1, 'Skill name is required'),
  inputs: z.record(z.string(), z.unknown()).optional(),
})

export const ApprovalOptionSchema = z.object({
  label: z.string(),
  value: z.string(),
})

export const ApprovalStepSchema = BaseStepSchema.extend({
  type: z.literal('approval'),
  prompt: z.string().min(1, 'Approval prompt is required'),
  options: z.array(ApprovalOptionSchema).optional(),
})

export const WorkflowStepSchema = BaseStepSchema.extend({
  type: z.literal('workflow'),
  workflow: z.string().min(1, 'Workflow name is required'),
  inputs: z.record(z.string(), z.unknown()).optional(),
})

export const StepSchema = z.discriminatedUnion('type', [
  ScriptStepSchema,
  AgentStepSchema,
  SkillStepSchema,
  ApprovalStepSchema,
  WorkflowStepSchema,
])

export const TriggersSchema = z.object({
  keywords: z.array(z.string()).optional(),
  patterns: z.array(z.string()).optional(),
})

export const SettingsSchema = z.object({
  timeout: z.string().optional(),
  parallel: z.boolean().optional(),
  enforcement: z.enum(['strict', 'normal', 'loose']).optional(),
  approval: z.enum(['plan', 'checkpoint', 'none']).optional(),
  on_failure: z.enum(['stop', 'continue', 'retry', 'ask']).optional(),
})

export const HooksSchema = z.object({
  before: z.array(z.string()).optional(),
  after: z.array(z.string()).optional(),
})

export const AbilitySchema = z.object({
  name: z.string().regex(
    /^[a-z0-9-/]+$/,
    'Name must be lowercase alphanumeric with hyphens and slashes'
  ),
  description: z.string().min(1, 'Description is required'),
  version: z.string().optional(),
  triggers: TriggersSchema.optional(),
  inputs: z.record(z.string(), InputDefinitionSchema).optional(),
  steps: z.array(StepSchema).min(1, 'At least one step is required'),
  settings: SettingsSchema.optional(),
  hooks: HooksSchema.optional(),
  compatible_agents: z.array(z.string()).optional(),
  exclusive_agent: z.string().optional(),
})
