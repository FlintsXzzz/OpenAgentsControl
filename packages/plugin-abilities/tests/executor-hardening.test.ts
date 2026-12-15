import { describe, expect, it, beforeEach, afterEach } from 'bun:test'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { executeAbility } from '../src/executor/index.js'
import type { Ability, ExecutorContext } from '../src/types/index.js'

const createMockContext = (): ExecutorContext => ({
  cwd: process.cwd(),
  env: {},
})

describe('step timeout', () => {
  it('fails a step that exceeds its timeout', async () => {
    const ability: Ability = {
      name: 'timeout-fail',
      description: 'Step exceeds timeout',
      steps: [{ id: 'slow', type: 'script', run: 'sleep 2', timeout: '100ms' }],
    }

    const startedAt = Date.now()
    const result = await executeAbility(ability, {}, createMockContext())
    const elapsed = Date.now() - startedAt

    expect(result.status).toBe('failed')
    expect(result.completedSteps[0].status).toBe('failed')
    expect(result.completedSteps[0].error).toContain('timed out after 100ms')
    // The execution did not wait for `sleep 2`.
    expect(elapsed).toBeLessThan(1500)
  })

  it('completes a step within its timeout', async () => {
    const ability: Ability = {
      name: 'timeout-pass',
      description: 'Step finishes in time',
      steps: [{ id: 'quick', type: 'script', run: 'echo quick', timeout: '5s' }],
    }

    const result = await executeAbility(ability, {}, createMockContext())

    expect(result.status).toBe('completed')
    expect(result.completedSteps[0].output).toContain('quick')
  })

  it('retries a timed-out step when on_failure is retry', async () => {
    let starts = 0
    const ctx = createMockContext()
    ctx.onStepStart = () => { starts++ }

    const ability: Ability = {
      name: 'timeout-retry',
      description: 'Timeout then retry',
      steps: [
        {
          id: 'slow',
          type: 'script',
          run: 'sleep 2',
          timeout: '100ms',
          on_failure: 'retry',
          max_retries: 1,
        },
      ],
    }

    const result = await executeAbility(ability, {}, ctx)

    expect(result.status).toBe('failed')
    expect(starts).toBe(2)
    expect(result.completedSteps[0].error).toContain('timed out')
  })

  it('ignores an unparseable timeout', async () => {
    const ability: Ability = {
      name: 'timeout-invalid',
      description: 'Bad timeout string',
      steps: [{ id: 'ok', type: 'script', run: 'echo ok', timeout: 'soon' }],
    }

    const result = await executeAbility(ability, {}, createMockContext())

    expect(result.status).toBe('completed')
  })
})

describe('ability-level timeout', () => {
  it('applies settings.timeout when the step omits timeout', async () => {
    const ability: Ability = {
      name: 'ability-timeout',
      description: 'Ability-level timeout',
      settings: { timeout: '100ms' },
      steps: [{ id: 'slow', type: 'script', run: 'sleep 2' }],
    }

    const startedAt = Date.now()
    const result = await executeAbility(ability, {}, createMockContext())
    const elapsed = Date.now() - startedAt

    expect(result.status).toBe('failed')
    expect(result.completedSteps[0].status).toBe('failed')
    expect(result.completedSteps[0].error).toContain('timed out after 100ms')
    expect(elapsed).toBeLessThan(1500)
  })

  it('lets the step-level timeout override the ability setting', async () => {
    const ability: Ability = {
      name: 'step-timeout-override',
      description: 'Step timeout wins',
      settings: { timeout: '100ms' },
      steps: [{ id: 'medium', type: 'script', run: 'sleep 0.3', timeout: '5s' }],
    }

    const result = await executeAbility(ability, {}, createMockContext())

    expect(result.status).toBe('completed')
    expect(result.completedSteps[0].status).toBe('completed')
  })
})

describe('script validation fields', () => {
  it('passes when stdout contains the expected substring', async () => {
    const ability: Ability = {
      name: 'stdout-pass',
      description: 'stdout matches',
      steps: [
        { id: 's', type: 'script', run: 'echo hello world', validation: { stdout_contains: 'hello' } },
      ],
    }

    const result = await executeAbility(ability, {}, createMockContext())
    expect(result.status).toBe('completed')
  })

  it('fails when stdout does not contain the expected substring', async () => {
    const ability: Ability = {
      name: 'stdout-fail',
      description: 'stdout mismatch',
      steps: [
        { id: 's', type: 'script', run: 'echo hello', validation: { stdout_contains: 'goodbye' } },
      ],
    }

    const result = await executeAbility(ability, {}, createMockContext())
    expect(result.status).toBe('failed')
    expect(result.completedSteps[0].error).toContain("stdout did not contain 'goodbye'")
  })

  it('passes when stderr contains the expected substring', async () => {
    const ability: Ability = {
      name: 'stderr-pass',
      description: 'stderr matches',
      steps: [
        { id: 's', type: 'script', run: 'echo warning >&2', validation: { stderr_contains: 'warning' } },
      ],
    }

    const result = await executeAbility(ability, {}, createMockContext())
    expect(result.status).toBe('completed')
  })

  it('fails when stderr does not contain the expected substring', async () => {
    const ability: Ability = {
      name: 'stderr-fail',
      description: 'stderr mismatch',
      steps: [
        { id: 's', type: 'script', run: 'echo ok', validation: { stderr_contains: 'error' } },
      ],
    }

    const result = await executeAbility(ability, {}, createMockContext())
    expect(result.status).toBe('failed')
    expect(result.completedSteps[0].error).toContain("stderr did not contain 'error'")
  })

  it('checks file_exists with input interpolation', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'validation-file-'))
    try {
      const existing = path.join(tmpDir, 'exists.txt')
      await fs.writeFile(existing, 'x')

      const ability: Ability = {
        name: 'file-exists',
        description: 'file_exists check',
        inputs: { file: { type: 'string', required: true } },
        steps: [
          { id: 's', type: 'script', run: 'echo ok', validation: { file_exists: '{{inputs.file}}' } },
        ],
      }

      const pass = await executeAbility(ability, { file: existing }, createMockContext())
      expect(pass.status).toBe('completed')

      const fail = await executeAbility(
        ability,
        { file: path.join(tmpDir, 'missing.txt') },
        createMockContext()
      )
      expect(fail.status).toBe('failed')
      expect(fail.completedSteps[0].error).toContain('does not exist')
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })
})

describe('ability-level on_failure', () => {
  let tmpDir: string
  let attemptMarker: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ability-onfailure-'))
    attemptMarker = path.join(tmpDir, 'attempted')
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('applies settings.on_failure when the step omits on_failure', async () => {
    const ability: Ability = {
      name: 'ability-retry',
      description: 'Ability-level retry',
      settings: { on_failure: 'retry' },
      steps: [
        {
          id: 'flaky',
          type: 'script',
          run: `if [ -f ${attemptMarker} ]; then echo recovered; else touch ${attemptMarker}; exit 1; fi`,
          validation: { exit_code: 0 },
          max_retries: 1,
        },
      ],
    }

    const result = await executeAbility(ability, {}, createMockContext())

    expect(result.status).toBe('completed')
    expect(result.completedSteps[0].status).toBe('completed')
    expect(result.completedSteps[0].output?.trim()).toBe('recovered')
  })

  it('lets step-level on_failure override the ability setting', async () => {
    let starts = 0
    const ctx = createMockContext()
    ctx.onStepStart = () => { starts++ }

    const ability: Ability = {
      name: 'step-override',
      description: 'Step overrides ability retry',
      settings: { on_failure: 'retry' },
      steps: [
        {
          id: 'boom',
          type: 'script',
          run: 'exit 1',
          validation: { exit_code: 0 },
          on_failure: 'stop',
          max_retries: 3,
        },
      ],
    }

    const result = await executeAbility(ability, {}, ctx)

    expect(result.status).toBe('failed')
    expect(starts).toBe(1)
  })
})

describe("on_failure 'ask'", () => {
  it('fails loudly without an approval handler', async () => {
    const ability: Ability = {
      name: 'ask-no-handler',
      description: 'Ask without approval channel',
      steps: [
        { id: 'boom', type: 'script', run: 'exit 1', validation: { exit_code: 0 }, on_failure: 'ask' },
      ],
    }

    const result = await executeAbility(ability, {}, createMockContext())

    expect(result.status).toBe('failed')
    expect(result.error).toContain('ask requires an approval handler')
  })

  it('continues when the approval handler approves', async () => {
    let asked = ''
    const ctx = createMockContext()
    ctx.approval = {
      async request(options) {
        asked = options.prompt
        return true
      },
    }

    const ability: Ability = {
      name: 'ask-approved',
      description: 'Ask approved',
      steps: [
        { id: 'boom', type: 'script', run: 'exit 1', validation: { exit_code: 0 }, on_failure: 'ask' },
        { id: 'after', type: 'script', run: 'echo after' },
      ],
    }

    const result = await executeAbility(ability, {}, ctx)

    expect(result.status).toBe('completed')
    expect(result.completedSteps.map((s) => [s.stepId, s.status])).toEqual([
      ['boom', 'failed'],
      ['after', 'completed'],
    ])
    expect(asked).toContain('boom')
  })

  it('stops when the approval handler denies', async () => {
    const ctx = createMockContext()
    ctx.approval = { async request() { return false } }

    const ability: Ability = {
      name: 'ask-denied',
      description: 'Ask denied',
      steps: [
        { id: 'boom', type: 'script', run: 'exit 1', validation: { exit_code: 0 }, on_failure: 'ask' },
        { id: 'after', type: 'script', run: 'echo after' },
      ],
    }

    const result = await executeAbility(ability, {}, ctx)

    expect(result.status).toBe('failed')
    expect(result.completedSteps).toHaveLength(1)
    expect(result.completedSteps[0].status).toBe('failed')
  })
})

describe('when conditions', () => {
  it('skips and warns when the when expression is unsupported', async () => {
    const warnings: string[] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }
    try {
      const ability: Ability = {
        name: 'unsupported-when',
        description: 'Unsupported when expression',
        steps: [
          {
            id: 'gated',
            type: 'script',
            run: 'echo should-not-run',
            when: 'inputs.env =~ "prod"',
          },
        ],
      }

      const result = await executeAbility(ability, { env: 'prod' }, createMockContext())

      expect(result.status).toBe('completed')
      expect(result.completedSteps[0].status).toBe('skipped')
      expect(warnings.some((w) => w.includes("Unsupported when condition 'inputs.env =~"))).toBe(true)
    } finally {
      console.warn = originalWarn
    }
  })

  it('warns when an operator is mis-parsed as part of the literal', async () => {
    const warnings: string[] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }
    try {
      const ability: Ability = {
        name: 'triple-equals',
        description: 'Triple equals is not supported',
        steps: [{ id: 'gated', type: 'script', run: 'echo nope', when: 'inputs.env === "prod"' }],
      }

      const result = await executeAbility(ability, { env: 'prod' }, createMockContext())

      expect(result.completedSteps[0].status).toBe('skipped')
      expect(warnings.some((w) => w.includes('Unsupported when condition'))).toBe(true)
    } finally {
      console.warn = originalWarn
    }
  })

  it('does not warn for supported when expressions', async () => {
    const warnings: string[] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }
    try {
      const ability: Ability = {
        name: 'supported-when',
        description: 'Supported when expression',
        steps: [{ id: 'gated', type: 'script', run: 'echo ran', when: 'inputs.env == "prod"' }],
      }

      const result = await executeAbility(ability, { env: 'prod' }, createMockContext())

      expect(result.completedSteps[0].status).toBe('completed')
      expect(warnings.filter((w) => w.includes('Unsupported when'))).toHaveLength(0)
    } finally {
      console.warn = originalWarn
    }
  })
})

describe('shell injection hardening', () => {
  it('keeps a malicious input as one literal argument', async () => {
    const pwned = path.join(os.tmpdir(), `pwned-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    const payload = `x; touch ${pwned}`

    const ability: Ability = {
      name: 'injection',
      description: 'Injection attempt',
      inputs: { payload: { type: 'string', required: true } },
      steps: [{ id: 'echo', type: 'script', run: 'echo {{inputs.payload}}' }],
    }

    const result = await executeAbility(ability, { payload }, createMockContext())

    expect(result.status).toBe('completed')
    expect(result.completedSteps[0].output?.trim()).toBe(payload)
    await expect(fs.access(pwned)).rejects.toThrow()
  })

  it('still renders numeric and boolean inputs in commands', async () => {
    const ability: Ability = {
      name: 'primitive-inputs',
      description: 'Numbers and booleans',
      inputs: {
        count: { type: 'number', required: true },
        enabled: { type: 'boolean', required: true },
      },
      steps: [{ id: 'echo', type: 'script', run: 'echo {{inputs.count}} {{inputs.enabled}}' }],
    }

    const result = await executeAbility(ability, { count: 42, enabled: true }, createMockContext())

    expect(result.status).toBe('completed')
    expect(result.completedSteps[0].output?.trim()).toBe('42 true')
  })
})
