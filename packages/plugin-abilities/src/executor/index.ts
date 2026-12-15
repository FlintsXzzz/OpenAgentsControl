import { spawn } from 'child_process'
import type {
  Ability,
  Step,
  ScriptStep,
  AgentStep,
  SkillStep,
  ApprovalStep,
  WorkflowStep,
  AbilityExecution,
  StepResult,
  ExecutorContext,
  InputValues,
} from '../types/index.js'
import { validateInputs } from '../validator/index.js'

/**
 * Minimal Executor - Script Steps Only
 * 
 * Stripped down to prove core concept:
 * - Execute shell commands sequentially
 * - Track step results
 * - Validate exit codes
 * - Honor when conditions, on_failure, step callbacks, and
 *   {{steps.<id>.output}} interpolation in script commands
 * - Delegate agent/skill/approval/workflow steps to optional
 *   ExecutorContext registries when provided (fail clearly when absent)
 */

function generateExecutionId(): string {
  return `exec_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
}

function interpolateVariables(
  text: string,
  inputs: InputValues,
  execution?: AbilityExecution
): string {
  const withInputs = text.replace(/\{\{inputs\.(\w+)\}\}/g, (match, name) => {
    const value = inputs[name]
    return value !== undefined ? String(value) : match
  })
  if (!execution) return withInputs
  return withInputs.replace(
    /\{\{steps\.([A-Za-z0-9_-]+)\.output\}\}/g,
    (match, stepId) => {
      const prior = execution.completedSteps.find((s) => s.stepId === stepId)
      return prior?.output !== undefined ? prior.output.replace(/\s+$/, '') : match
    }
  )
}

/**
 * Evaluate a step `when` condition against resolved inputs.
 * Supports `inputs.<name>` (truthiness) and
 * `inputs.<name> <op> <literal>` with ==, !=, >, <, >=, <= and
 * string/number/boolean literals. Unsupported forms evaluate to
 * false (step skipped) with a warning, matching the safe default
 * of not running a step whose gate cannot be understood.
 */
function evaluateWhen(when: string, inputs: InputValues): boolean {
  const expr = when.trim()
  const bare = expr.match(/^inputs\.([A-Za-z0-9_]+)$/)
  if (bare) return Boolean(inputs[bare[1]])

  const cmp = expr.match(/^inputs\.([A-Za-z0-9_]+)\s*(==|!=|>=|<=|>|<)\s*(.+)$/)
  if (!cmp) {
    console.warn(`[abilities] Unsupported when condition '${when}', treating as false`)
    return false
  }
  const [, name, op, rawLiteral] = cmp
  const literalRaw = rawLiteral.trim()
  const quoted = literalRaw.match(/^"(.*)"$/) ?? literalRaw.match(/^'(.*)'$/)
  let literal: string | number | boolean
  if (quoted) {
    literal = quoted[1]
  } else if (literalRaw === 'true' || literalRaw === 'false') {
    literal = literalRaw === 'true'
  } else if (!Number.isNaN(Number(literalRaw))) {
    literal = Number(literalRaw)
  } else {
    literal = literalRaw
  }

  const value = inputs[name]
  const bothNumeric =
    (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value)))) &&
    typeof literal === 'number'
  if (bothNumeric) {
    const left = Number(value)
    const right = literal as number
    switch (op) {
      case '==': return left === right
      case '!=': return left !== right
      case '>': return left > right
      case '<': return left < right
      case '>=': return left >= right
      case '<=': return left <= right
      default: return false
    }
  }
  const left = String(value ?? '')
  const right = String(literal)
  switch (op) {
    case '==': return left === right
    case '!=': return left !== right
    case '>': return left > right
    case '<': return left < right
    case '>=': return left >= right
    case '<=': return left <= right
    default: return false
  }
}

async function runScript(
  command: string,
  options: { cwd?: string; env?: Record<string, string> }
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve) => {
    const proc = spawn('sh', ['-c', command], {
      cwd: options.cwd || process.cwd(),
      env: { ...process.env, ...options.env },
    })

    let stdout = ''
    let stderr = ''

    proc.stdout.on('data', (data) => {
      stdout += data.toString()
    })

    proc.stderr.on('data', (data) => {
      stderr += data.toString()
    })

    proc.on('close', (code) => {
      resolve({ stdout, stderr, exitCode: code ?? 1 })
    })

    proc.on('error', (error) => {
      resolve({ stdout, stderr: error.message, exitCode: 1 })
    })
  })
}

async function executeScriptStep(
  step: ScriptStep,
  execution: AbilityExecution,
  ctx: ExecutorContext
): Promise<StepResult> {
  const startedAt = Date.now()

  const command = interpolateVariables(step.run, execution.inputs, execution)

  console.log(`[abilities] Executing: ${command}`)

  try {
    const result = await runScript(command, {
      cwd: step.cwd || ctx.cwd,
      env: { ...ctx.env, ...step.env },
    })

    // Validate exit code if specified
    let failed = false
    let error: string | undefined

    if (step.validation?.exit_code !== undefined && result.exitCode !== step.validation.exit_code) {
      failed = true
      error = `Exit code ${result.exitCode}, expected ${step.validation.exit_code}`
    }

    return {
      stepId: step.id,
      status: failed ? 'failed' : 'completed',
      output: result.stdout || result.stderr,
      error,
      startedAt,
      completedAt: Date.now(),
      duration: Date.now() - startedAt,
    }
  } catch (err) {
    return {
      stepId: step.id,
      status: 'failed',
      error: err instanceof Error ? err.message : String(err),
      startedAt,
      completedAt: Date.now(),
      duration: Date.now() - startedAt,
    }
  }
}

const CONTEXT_OUTPUT_LIMIT = 4000

function buildContextBlock(step: Step, execution: AbilityExecution): string {
  const wanted = step.needs?.length ? new Set(step.needs) : null
  const entries: string[] = []

  for (const result of execution.completedSteps) {
    if (wanted && !wanted.has(result.stepId)) continue
    const output = result.output ?? ''
    if (!output) continue

    const source = execution.ability.steps.find((s) => s.id === result.stepId)
    if (source?.type === 'agent' && source.summarize) {
      const lines = output.split('\n')
      if (lines.length > 10) {
        const shown = lines.slice(0, 3).join('\n')
        entries.push(
          `- ${result.stepId}:\nOutput Summary:\n${shown}\n... (${lines.length - 3} lines omitted)`
        )
        continue
      }
    }

    const clipped =
      output.length > CONTEXT_OUTPUT_LIMIT
        ? `${output.slice(0, CONTEXT_OUTPUT_LIMIT)}\n[... truncated ...]`
        : output
    entries.push(`- ${result.stepId}:\n${clipped}`)
  }

  if (!entries.length) return ''
  return `Context from prior steps:\n${entries.join('\n')}`
}

function makeResult(
  stepId: string,
  startedAt: number,
  status: StepResult['status'],
  output?: string,
  error?: string
): StepResult {
  return { stepId, status, output, error, startedAt, completedAt: Date.now(), duration: Date.now() - startedAt }
}

async function executeAgentStep(
  step: AgentStep,
  execution: AbilityExecution,
  ctx: ExecutorContext
): Promise<StepResult> {
  const startedAt = Date.now()
  if (!ctx.agents) {
    return makeResult(step.id, startedAt, 'failed', undefined, 'Agent execution not available')
  }
  const interpolated = interpolateVariables(step.prompt, execution.inputs, execution)
  const contextBlock = buildContextBlock(step, execution)
  const prompt = contextBlock ? `${contextBlock}\n\n${interpolated}` : interpolated
  try {
    const output = await ctx.agents.call({ agent: step.agent, prompt })
    return makeResult(step.id, startedAt, 'completed', output)
  } catch (err) {
    return makeResult(step.id, startedAt, 'failed', undefined, err instanceof Error ? err.message : String(err))
  }
}

async function executeSkillStep(
  step: SkillStep,
  execution: AbilityExecution,
  ctx: ExecutorContext
): Promise<StepResult> {
  const startedAt = Date.now()
  if (!ctx.skills) {
    return makeResult(step.id, startedAt, 'failed', undefined, 'Skill execution not available')
  }
  try {
    const output = await ctx.skills.load(step.skill)
    return makeResult(step.id, startedAt, 'completed', output)
  } catch (err) {
    return makeResult(step.id, startedAt, 'failed', undefined, err instanceof Error ? err.message : String(err))
  }
}

async function executeApprovalStep(
  step: ApprovalStep,
  execution: AbilityExecution,
  ctx: ExecutorContext
): Promise<StepResult> {
  const startedAt = Date.now()
  if (!ctx.approval) {
    return makeResult(step.id, startedAt, 'failed', undefined, 'Approval not available')
  }
  try {
    const prompt = interpolateVariables(step.prompt, execution.inputs, execution)
    const approved = await ctx.approval.request({
      prompt,
      options: step.options?.map((option) => option.value),
    })
    return approved
      ? makeResult(step.id, startedAt, 'completed', 'Approved')
      : makeResult(step.id, startedAt, 'failed', 'Rejected', 'Approval rejected')
  } catch (err) {
    return makeResult(step.id, startedAt, 'failed', undefined, err instanceof Error ? err.message : String(err))
  }
}

async function executeWorkflowStep(
  step: WorkflowStep,
  execution: AbilityExecution,
  ctx: ExecutorContext
): Promise<StepResult> {
  const startedAt = Date.now()
  if (!ctx.abilities) {
    return makeResult(step.id, startedAt, 'failed', undefined, 'Workflow execution not available')
  }
  const child = ctx.abilities.get(step.workflow)
  if (!child) {
    return makeResult(step.id, startedAt, 'failed', undefined, `Ability '${step.workflow}' not found`)
  }

  const resolvedInputs: InputValues = {}
  for (const [key, value] of Object.entries(step.inputs ?? {})) {
    resolvedInputs[key] =
      typeof value === 'string' ? interpolateVariables(value, execution.inputs, execution) : value
  }

  try {
    const nested = await ctx.abilities.execute(child, resolvedInputs)
    if (nested.status === 'completed') {
      return makeResult(step.id, startedAt, 'completed', `Workflow '${step.workflow}' completed successfully`)
    }
    return makeResult(
      step.id,
      startedAt,
      'failed',
      undefined,
      `Workflow '${step.workflow}' failed: ${nested.error ?? nested.status}`
    )
  } catch (err) {
    return makeResult(step.id, startedAt, 'failed', undefined, err instanceof Error ? err.message : String(err))
  }
}

function buildExecutionOrder(steps: Step[]): Step[] {
  const result: Step[] = []
  const completed = new Set<string>()
  const remaining = [...steps]

  while (remaining.length > 0) {
    const next = remaining.find((step) => {
      if (!step.needs || step.needs.length === 0) return true
      return step.needs.every((dep) => completed.has(dep))
    })

    if (!next) {
      console.error('[abilities] Unable to resolve step order - circular dependency?')
      break
    }

    result.push(next)
    completed.add(next.id)
    remaining.splice(remaining.indexOf(next), 1)
  }

  return result
}

export interface ExecuteAbilityHooks {
  /** Called synchronously with the live execution object before step 1 runs. */
  onExecutionCreated?: (execution: AbilityExecution) => void
}

export async function executeAbility(
  ability: Ability,
  inputs: InputValues,
  ctx: ExecutorContext,
  hooks?: ExecuteAbilityHooks
): Promise<AbilityExecution> {
  // Validate inputs
  const inputErrors = validateInputs(ability, inputs)
  if (inputErrors.length > 0) {
    return {
      id: generateExecutionId(),
      ability,
      inputs,
      status: 'failed',
      currentStep: null,
      currentStepIndex: -1,
      completedSteps: [],
      pendingSteps: ability.steps,
      startedAt: Date.now(),
      completedAt: Date.now(),
      error: `Input validation failed: ${inputErrors.map((e) => e.message).join(', ')}`,
    }
  }

  // Apply defaults
  const resolvedInputs: InputValues = { ...inputs }
  if (ability.inputs) {
    for (const [name, def] of Object.entries(ability.inputs)) {
      if (resolvedInputs[name] === undefined && def.default !== undefined) {
        resolvedInputs[name] = def.default
      }
    }
  }

  // Build execution order based on dependencies
  const orderedSteps = buildExecutionOrder(ability.steps)

  const execution: AbilityExecution = {
    id: generateExecutionId(),
    ability,
    inputs: resolvedInputs,
    status: 'running',
    currentStep: null,
    currentStepIndex: -1,
    completedSteps: [],
    pendingSteps: [...orderedSteps],
    startedAt: Date.now(),
  }

  hooks?.onExecutionCreated?.(execution)

  // Execute steps sequentially
  for (let i = 0; i < orderedSteps.length; i++) {
    // Cancellation is cooperative between steps: a manager may set
    // status='cancelled' on the live execution object while a step runs.
    if (execution.status === 'cancelled') {
      execution.currentStep = null
      execution.completedAt ??= Date.now()
      return execution
    }

    const step = orderedSteps[i]
    execution.currentStep = step
    execution.currentStepIndex = i

    if (step.when && !evaluateWhen(step.when, resolvedInputs)) {
      const skippedAt = Date.now()
      execution.completedSteps.push({
        stepId: step.id,
        status: 'skipped',
        startedAt: skippedAt,
        completedAt: skippedAt,
        duration: 0,
      })
      execution.pendingSteps = execution.pendingSteps.filter((s) => s.id !== step.id)
      continue
    }

    console.log(`[abilities] Step ${i + 1}/${orderedSteps.length}: ${step.id}`)

    // on_failure: 'retry' re-executes the step after a failure, up to
    // max_retries retries (default 1, per the ability step reference), so the
    // total attempt count is 1 + max_retries.
    const maxAttempts = step.on_failure === 'retry' ? 1 + (step.max_retries ?? 1) : 1

    let result: StepResult
    for (let attempt = 1; ; attempt++) {
      ctx.onStepStart?.(step)

      switch (step.type) {
        case 'script':
          result = await executeScriptStep(step, execution, ctx)
          break
        case 'agent':
          result = await executeAgentStep(step, execution, ctx)
          break
        case 'skill':
          result = await executeSkillStep(step, execution, ctx)
          break
        case 'approval':
          result = await executeApprovalStep(step, execution, ctx)
          break
        case 'workflow':
          result = await executeWorkflowStep(step, execution, ctx)
          break
        default:
          result = {
            stepId: (step as unknown as { id: string }).id,
            status: 'failed',
            error: `Unsupported step type '${(step as unknown as { type: string }).type}' in minimal executor`,
            startedAt: Date.now(),
            completedAt: Date.now(),
            duration: 0,
          }
      }

      if (result.status !== 'failed') break
      ctx.onStepFail?.(step, result)
      if (step.on_failure !== 'retry' || attempt >= maxAttempts) break
    }
    execution.completedSteps.push(result)
    execution.pendingSteps = execution.pendingSteps.filter((s) => s.id !== step.id)

    if (result.status === 'failed') {
      if (step.on_failure === 'continue') {
        continue
      }
      execution.status = 'failed'
      execution.error = result.error
      execution.completedAt = Date.now()
      return execution
    }
    ctx.onStepComplete?.(step, result)
  }

  if (execution.status === 'cancelled') {
    execution.currentStep = null
    execution.completedAt ??= Date.now()
    return execution
  }

  execution.status = 'completed'
  execution.currentStep = null
  execution.completedAt = Date.now()

  return execution
}

export function formatExecutionResult(execution: AbilityExecution): string {
  const lines: string[] = []

  lines.push(`Ability: ${execution.ability.name}`)
  lines.push(`Status: ${execution.status === 'completed' ? '✅ Complete' : '❌ Failed'}`)

  if (execution.error) {
    lines.push(`Error: ${execution.error}`)
  }

  lines.push('')
  lines.push('Steps:')

  for (const result of execution.completedSteps) {
    const icon = result.status === 'completed' ? '✅' : '❌'
    const duration = result.duration ? ` (${(result.duration / 1000).toFixed(1)}s)` : ''
    lines.push(`  ${icon} ${result.stepId}${duration}`)
    if (result.error) {
      lines.push(`     Error: ${result.error}`)
    }
  }

  const totalDuration = execution.completedAt
    ? ((execution.completedAt - execution.startedAt) / 1000).toFixed(1)
    : 'N/A'
  lines.push('')
  lines.push(`Duration: ${totalDuration}s`)

  return lines.join('\n')
}
