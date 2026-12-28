import { spawn } from 'child_process'
import { existsSync } from 'fs'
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

/**
 * Stringify an input value for a shell environment variable.
 * Scalars keep their natural text form; objects/arrays become JSON so the
 * receiving program sees a stable, single-argument representation.
 */
function stringifyShellValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
  ) {
    return String(value)
  }
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/** Env var segment: uppercase, every non-alphanumeric byte becomes `_`. */
function sanitizeEnvSegment(name: string): string {
  return name.toUpperCase().replace(/[^A-Z0-9]/g, '_')
}

const SHELL_INPUT_PREFIX = 'AB_INPUT_'
const SHELL_STEP_PREFIX = 'AB_STEP_'

interface ShellInterpolation {
  command: string
  env: Record<string, string>
}

/**
 * Interpolate `{{inputs.x}}` and `{{steps.id.output}}` for a *shell* command
 * without ever splicing values into the command text.
 *
 * Each value is exported as an environment variable and the placeholder is
 * replaced by a double-quoted expansion (`"$AB_INPUT_X"`). Because the shell
 * expands variables after parsing, a value containing quotes, `;`, `$(...)`,
 * newlines or a literal `{{steps.x.output}}` is passed through verbatim as a
 * single argument and is never re-substituted or executed.
 *
 * Author-visible consequences (documented in README):
 * - `"{{inputs.x}}"` becomes `""$AB_INPUT_X""` - still a safe expansion.
 * - `'{{inputs.x}}'` becomes `'"$AB_INPUT_X"'` - single quotes suppress the
 *   expansion, so the author gets the literal text. Use double quotes (or no
 *   quotes) around placeholders.
 */
function interpolateForShell(
  command: string,
  inputs: InputValues,
  execution?: AbilityExecution
): ShellInterpolation {
  const env: Record<string, string> = {}

  // Assign a unique env name per input (sanitized names can collide).
  const inputEnvNames = new Map<string, string>()
  const usedInputNames = new Set<string>()
  for (const [name, value] of Object.entries(inputs)) {
    if (value === undefined) continue
    const base = SHELL_INPUT_PREFIX + sanitizeEnvSegment(name)
    let envName = base
    let suffix = 2
    while (usedInputNames.has(envName)) {
      envName = `${base}_${suffix++}`
    }
    usedInputNames.add(envName)
    inputEnvNames.set(name, envName)
    env[envName] = stringifyShellValue(value)
  }

  let interpolated = command.replace(/\{\{inputs\.(\w+)\}\}/g, (match, name: string) => {
    const envName = inputEnvNames.get(name)
    return envName ? `"$${envName}"` : match
  })

  if (execution) {
    const stepEnvNames = new Map<string, string>()
    const usedStepNames = new Set<string>()
    interpolated = interpolated.replace(
      /\{\{steps\.([A-Za-z0-9_-]+)\.output\}\}/g,
      (match, stepId: string) => {
        const existing = stepEnvNames.get(stepId)
        if (existing) return `"$${existing}"`
        const prior = execution.completedSteps.find((s) => s.stepId === stepId)
        if (!prior || prior.output === undefined) return match
        const base = SHELL_STEP_PREFIX + sanitizeEnvSegment(stepId) + '_OUTPUT'
        let envName = base
        let suffix = 2
        while (usedStepNames.has(envName)) {
          envName = `${base}_${suffix++}`
        }
        usedStepNames.add(envName)
        stepEnvNames.set(stepId, envName)
        env[envName] = prior.output.replace(/\s+$/, '')
        return `"$${envName}"`
      }
    )
  }

  return { command: interpolated, env }
}

/**
 * Detect an input value that a target program would parse as a command-line
 * flag (leading `-`/`--` followed by a letter). Numbers such as `-5` are
 * allowed. Returns the offending input name, or null.
 *
 * This is a mitigation, not a guarantee: values embedded inside a larger
 * argument (e.g. `--name={{inputs.x}}`) are not flags, and a program can still
 * interpret a positional value as an option. Authors should place `--` before
 * positional arguments when in doubt.
 */
function findFlagLikeInput(step: ScriptStep, inputs: InputValues): string | null {
  const names = new Set<string>()
  for (const match of step.run.matchAll(/\{\{inputs\.(\w+)\}\}/g)) {
    if (match[1]) names.add(match[1])
  }
  for (const name of names) {
    const value = inputs[name]
    if (typeof value !== 'string') continue
    if (/^--?[a-zA-Z]/.test(value) && !/^-\d+(\.\d+)?$/.test(value)) return name
  }
  return null
}

/**
 * Parse a step/ability timeout duration (`'30s'`, `'5m'`, `'1h'`, `'500ms'`,
 * `'1h30m'`) into milliseconds. A bare number is treated as milliseconds.
 * Returns undefined for absent or unparseable values.
 */
function parseTimeout(value?: string): number | undefined {
  if (!value) return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  // Digit runs are bounded so a pathological string cannot trigger
  // polynomial backtracking (js/polynomial-redos); no real timeout
  // needs more than 15 digits.
  if (/^\d{1,15}(\.\d{1,15})?$/.test(trimmed)) return Number(trimmed)

  const unitMs: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }
  const pattern = /(\d{1,15}(?:\.\d{1,15})?)(ms|s|m|h)/g
  let total = 0
  let consumed = ''
  let match: RegExpExecArray | null
  while ((match = pattern.exec(trimmed)) !== null) {
    total += Number(match[1]) * unitMs[match[2]]
    consumed += match[0]
  }
  if (consumed !== trimmed || total <= 0) {
    console.warn(`[abilities] Unsupported timeout '${value}', ignoring`)
    return undefined
  }
  return total
}

/**
 * Race a step against its timeout. `onTimeout` runs when the timer fires so
 * callers can abort in-flight work (e.g. kill a spawned script). The timer is
 * always cleared; the losing promise stays handled by the race.
 */
async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => void
): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<{ timedOut: true }>((resolve) => {
    timer = setTimeout(() => {
      onTimeout()
      resolve({ timedOut: true })
    }, timeoutMs)
  })
  try {
    return await Promise.race([
      promise.then((value) => ({ timedOut: false as const, value })),
      timeout,
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function interpolateVariables(
  text: string,
  inputs: InputValues,
  execution?: AbilityExecution
): string {
  const withInputs = text.replace(/\{\{inputs\.(\w+)\}\}/g, (match, name) => {
    const value = inputs[name]
    if (value === undefined) return match
    // Non-shell contexts (prompts, validation paths, workflow inputs,
    // context blocks) keep the raw textual value. Shell commands use
    // interpolateForShell instead, which never splices values into text.
    return String(value)
  })
  // {{steps.<id>.output}} is generated by the executor itself, never by the
  // user, so it is intentionally left unquoted (it may expand to a command
  // fragment the ability author asked for).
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

  // Parse `inputs.<name> <op> <literal>` in linear time (no backtracking regex).
  const cmp = (() => {
    const prefix = 'inputs.'
    if (!expr.startsWith(prefix)) return null
    let i = prefix.length
    const nameStart = i
    while (i < expr.length && /[A-Za-z0-9_]/.test(expr[i])) i++
    const name = expr.slice(nameStart, i)
    if (!name) return null
    while (i < expr.length && /\s/.test(expr[i])) i++
    const two = expr.slice(i, i + 2)
    let op: string | null = null
    if (two === '==' || two === '!=' || two === '>=' || two === '<=') {
      op = two
      i += 2
    } else if (expr[i] === '>' || expr[i] === '<') {
      op = expr[i]
      i += 1
    }
    if (!op) return null
    while (i < expr.length && /\s/.test(expr[i])) i++
    const rawLiteral = expr.slice(i)
    if (!rawLiteral || rawLiteral.includes('\n')) return null
    return { name, op, rawLiteral }
  })()
  // A literal that itself starts with an operator character means the
  // expression was mis-parsed (e.g. `inputs.x === "y"` matching `==` then
  // `= "y"`). Treat it as unsupported instead of silently comparing
  // against a bogus string.
  if (!cmp || /^[=!<>]/.test(cmp.rawLiteral.trim())) {
    console.warn(`[abilities] Unsupported when condition '${when}', treating as false`)
    return false
  }
  const { name, op, rawLiteral } = cmp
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
  options: {
    cwd?: string
    env?: Record<string, string>
    signal?: AbortSignal
  }
): Promise<{ stdout: string; stderr: string; exitCode: number; killed?: boolean }> {
  return new Promise((resolve) => {
    // detached: the shell leads its own process group so an abort can kill
    // the whole tree (sh plus any grandchildren), not just the shell.
    const proc = spawn('sh', ['-c', command], {
      cwd: options.cwd || process.cwd(),
      env: { ...process.env, ...options.env },
      detached: true,
    })

    let stdout = ''
    let stderr = ''
    let settled = false
    let killed = false

    const finish = (result: { stdout: string; stderr: string; exitCode: number }) => {
      if (settled) return
      settled = true
      options.signal?.removeEventListener('abort', onAbort)
      resolve({ ...result, killed })
    }

    const kill = () => {
      if (killed) return
      killed = true
      try {
        // Negative pid targets the process group created by `detached`.
        if (proc.pid !== undefined) process.kill(-proc.pid, 'SIGKILL')
      } catch {
        try {
          proc.kill('SIGKILL')
        } catch {
          // Process already gone.
        }
      }
    }

    const onAbort = () => kill()

    if (options.signal) {
      if (options.signal.aborted) kill()
      else options.signal.addEventListener('abort', onAbort, { once: true })
    }

    proc.stdout.on('data', (data) => {
      stdout += data.toString()
    })

    proc.stderr.on('data', (data) => {
      stderr += data.toString()
    })

    proc.on('close', (code) => {
      finish({ stdout, stderr, exitCode: code ?? 1 })
    })

    proc.on('error', (error) => {
      finish({ stdout, stderr: error.message, exitCode: 1 })
    })
  })
}

/**
 * Project-sourced abilities may contain arbitrary shell. Script steps from
 * them require explicit trust: either the operator opts in with
 * `OPENCODE_ABILITIES_TRUST_PROJECT=1`, or the embedding application supplies
 * an approval handler and the user approves this execution. Without either,
 * the step fails closed (SDK users with no approval handler included).
 *
 * Returns an error message, or null when the step may run.
 */
async function ensureProjectScriptTrust(
  step: ScriptStep,
  execution: AbilityExecution,
  ctx: ExecutorContext
): Promise<string | null> {
  if (execution.ability.source !== 'project') return null
  if (process.env.OPENCODE_ABILITIES_TRUST_PROJECT === '1') return null

  if (!ctx.approval) {
    return (
      "project ability not trusted: set OPENCODE_ABILITIES_TRUST_PROJECT=1 " +
      'or provide an approval handler'
    )
  }

  try {
    const approved = await ctx.approval.request({
      prompt: `Project ability '${execution.ability.name}' wants to run script step '${step.id}'. Approve script execution?`,
      options: ['approve', 'deny'],
    })
    return approved ? null : 'project ability not trusted (approval denied)'
  } catch (err) {
    return `project ability not trusted (approval failed: ${
      err instanceof Error ? err.message : String(err)
    })`
  }
}

async function executeScriptStep(
  step: ScriptStep,
  execution: AbilityExecution,
  ctx: ExecutorContext,
  signal?: AbortSignal
): Promise<StepResult> {
  const startedAt = Date.now()

  const flagInput = findFlagLikeInput(step, execution.inputs)
  if (flagInput) {
    return makeResult(
      step.id,
      startedAt,
      'failed',
      undefined,
      `Input '${flagInput}' appears to be a flag`
    )
  }

  const trustError = await ensureProjectScriptTrust(step, execution, ctx)
  if (trustError) {
    return makeResult(step.id, startedAt, 'failed', undefined, trustError)
  }

  // Values are passed via the environment, never spliced into the command.
  const { command, env: interpolationEnv } = interpolateForShell(
    step.run,
    execution.inputs,
    execution
  )

  console.log(`[abilities] Executing: ${command}`)

  try {
    const result = await runScript(command, {
      cwd: step.cwd || ctx.cwd,
      env: { ...ctx.env, ...step.env, ...interpolationEnv },
      signal,
    })

    const failures: string[] = []

    if (step.validation?.exit_code !== undefined && result.exitCode !== step.validation.exit_code) {
      failures.push(`Exit code ${result.exitCode}, expected ${step.validation.exit_code}`)
    }
    if (
      step.validation?.stdout_contains !== undefined &&
      !result.stdout.includes(step.validation.stdout_contains)
    ) {
      failures.push(`stdout did not contain '${step.validation.stdout_contains}'`)
    }
    if (
      step.validation?.stderr_contains !== undefined &&
      !result.stderr.includes(step.validation.stderr_contains)
    ) {
      failures.push(`stderr did not contain '${step.validation.stderr_contains}'`)
    }
    if (step.validation?.file_exists !== undefined) {
      const expectedPath = interpolateVariables(
        step.validation.file_exists,
        execution.inputs,
        execution
      )
      if (!existsSync(expectedPath)) {
        failures.push(`File '${expectedPath}' does not exist`)
      }
    }

    return {
      stepId: step.id,
      status: failures.length ? 'failed' : 'completed',
      output: result.stdout || result.stderr,
      error: failures.length ? failures.join('; ') : undefined,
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

/**
 * Strip C0 control characters (except tab and newline) and DEL from
 * untrusted step output. Keeps the text readable while removing terminal
 * escapes / control sequences that could disguise injected instructions.
 */
function stripControlChars(text: string): string {
  return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
}

/**
 * Wrap prior step output in explicit delimiters so an agent consuming the
 * context block can tell untrusted data from its own instructions.
 */
function wrapUntrustedStepOutput(stepId: string, body: string): string {
  return `<<<UNTRUSTED_STEP_OUTPUT ${stepId}>>>\n${body}\n<<<END_UNTRUSTED_STEP_OUTPUT ${stepId}>>>`
}

function buildContextBlock(step: Step, execution: AbilityExecution): string {
  const wanted = step.needs?.length ? new Set(step.needs) : null
  const entries: string[] = []

  for (const result of execution.completedSteps) {
    if (wanted && !wanted.has(result.stepId)) continue
    const output = result.output ?? ''
    if (!output) continue

    const safeOutput = stripControlChars(output)

    const source = execution.ability.steps.find((s) => s.id === result.stepId)
    if (source?.type === 'agent' && source.summarize) {
      const lines = safeOutput.split('\n')
      if (lines.length > 10) {
        const shown = lines.slice(0, 3).join('\n')
        entries.push(
          wrapUntrustedStepOutput(
            result.stepId,
            `Output Summary:\n${shown}\n... (${lines.length - 3} lines omitted)`
          )
        )
        continue
      }
    }

    const clipped =
      safeOutput.length > CONTEXT_OUTPUT_LIMIT
        ? `${safeOutput.slice(0, CONTEXT_OUTPUT_LIMIT)}\n[... truncated ...]`
        : safeOutput
    entries.push(wrapUntrustedStepOutput(result.stepId, clipped))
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
  /**
   * Called with the current step's AbortController when a step starts, and
   * with null when it settles. Lets an execution manager abort in-flight work
   * (script steps kill their process group on abort).
   */
  onStepController?: (controller: AbortController | null) => void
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

    // on_failure resolution: step-level wins, then ability settings, then 'stop'.
    // 'retry' re-executes the step after a failure, up to max_retries retries
    // (default 1, per the ability step reference), so the total attempt count
    // is 1 + max_retries.
    const effectiveOnFailure = step.on_failure ?? ability.settings?.on_failure ?? 'stop'
    const maxAttempts = effectiveOnFailure === 'retry' ? 1 + (step.max_retries ?? 1) : 1
    // Timeout resolution mirrors on_failure: step-level wins, then ability settings.
    const timeoutMs = parseTimeout(step.timeout ?? ability.settings?.timeout)

    let result: StepResult
    for (let attempt = 1; ; attempt++) {
      const attemptStartedAt = Date.now()
      ctx.onStepStart?.(step)

      const controller = new AbortController()
      hooks?.onStepController?.(controller)
      const dispatch = (async (): Promise<StepResult> => {
        switch (step.type) {
          case 'script':
            return executeScriptStep(step, execution, ctx, controller.signal)
          case 'agent':
            return executeAgentStep(step, execution, ctx)
          case 'skill':
            return executeSkillStep(step, execution, ctx)
          case 'approval':
            return executeApprovalStep(step, execution, ctx)
          case 'workflow':
            return executeWorkflowStep(step, execution, ctx)
          default:
            return {
              stepId: (step as unknown as { id: string }).id,
              status: 'failed',
              error: `Unsupported step type '${(step as unknown as { type: string }).type}' in minimal executor`,
              startedAt: attemptStartedAt,
              completedAt: Date.now(),
              duration: 0,
            }
        }
      })()

      if (timeoutMs !== undefined) {
        const outcome = await withTimeout(dispatch, timeoutMs, () => controller.abort())
        if (outcome.timedOut) {
          // Script steps are killed via the abort signal; other step types
          // cannot be cancelled and finish in the background, but the
          // execution no longer waits on them.
          result = {
            stepId: step.id,
            status: 'failed',
            error: `Step timed out after ${timeoutMs}ms`,
            startedAt: attemptStartedAt,
            completedAt: Date.now(),
            duration: Date.now() - attemptStartedAt,
          }
        } else {
          result = outcome.value
        }
      } else {
        result = await dispatch
      }
      hooks?.onStepController?.(null)

      if (result.status !== 'failed') break
      ctx.onStepFail?.(step, result)
      if (effectiveOnFailure !== 'retry' || attempt >= maxAttempts) break
    }
    execution.completedSteps.push(result)
    execution.pendingSteps = execution.pendingSteps.filter((s) => s.id !== step.id)

    // A manager may have cancelled (and aborted) the live execution while
    // this step ran. Preserve the cancelled status instead of overwriting it
    // with the aborted step's failure. Read through a widened local because
    // the loop's earlier cancel check narrows the type.
    const statusAfterStep: string = execution.status
    if (statusAfterStep === 'cancelled') {
      execution.currentStep = null
      execution.completedAt ??= Date.now()
      return execution
    }

    if (result.status === 'failed') {
      if (effectiveOnFailure === 'continue') {
        continue
      }
      if (effectiveOnFailure === 'ask') {
        if (!ctx.approval) {
          // Loud failure: 'ask' without an approval channel must never
          // silently degrade to 'stop'.
          result.error = 'on_failure ask requires an approval handler'
        } else {
          let approved = false
          try {
            approved = await ctx.approval.request({
              prompt: `Step '${step.id}' failed: ${result.error ?? 'unknown error'}. Continue?`,
            })
          } catch (err) {
            result.error = `on_failure ask approval failed: ${err instanceof Error ? err.message : String(err)}`
          }
          // Approved grants continuation (mirrors approval steps); denied
          // falls through to the normal failure path.
          if (approved) continue
        }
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
  if (execution.ability.version) {
    lines.push(`Version: ${execution.ability.version}`)
  }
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
