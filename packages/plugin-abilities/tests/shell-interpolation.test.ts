import { beforeEach, describe, expect, it } from 'bun:test'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { executeAbility } from '../src/executor/index.js'
import type { Ability, ExecutorContext } from '../src/types/index.js'

const ctx = (): ExecutorContext => ({ cwd: process.cwd(), env: {} })

const tmpPath = (label: string) =>
  path.join(os.tmpdir(), `${label}-${Date.now()}-${Math.random().toString(36).slice(2)}`)

describe('shell interpolation via environment', () => {
  it('does not execute command substitution in a double-quoted placeholder', async () => {
    const pwned = tmpPath('pwned-subst')
    const payload = `$(touch ${pwned})`

    const ability: Ability = {
      name: 'subst',
      description: 'Command substitution payload',
      inputs: { payload: { type: 'string', required: true } },
      steps: [{ id: 'echo', type: 'script', run: 'echo "{{inputs.payload}}"' }],
    }

    const result = await executeAbility(ability, { payload }, ctx())

    expect(result.status).toBe('completed')
    expect(result.completedSteps[0].output?.trim()).toBe(payload)
    await expect(fs.access(pwned)).rejects.toThrow()
  })

  it('keeps an unquoted `; touch` payload literal', async () => {
    const pwned = tmpPath('pwned-semicolon')
    const payload = `x; touch ${pwned}`

    const ability: Ability = {
      name: 'semicolon',
      description: 'Semicolon payload',
      inputs: { payload: { type: 'string', required: true } },
      steps: [{ id: 'echo', type: 'script', run: 'echo {{inputs.payload}}' }],
    }

    const result = await executeAbility(ability, { payload }, ctx())

    expect(result.status).toBe('completed')
    expect(result.completedSteps[0].output?.trim()).toBe(payload)
    await expect(fs.access(pwned)).rejects.toThrow()
  })

  it('does not execute second-order payloads from a prior step output', async () => {
    const pwned = tmpPath('pwned-chain')
    const payload = `; touch ${pwned}`

    const ability: Ability = {
      name: 'chain',
      description: 'Step output re-used as a command fragment',
      inputs: { payload: { type: 'string', required: true } },
      steps: [
        // Bare placeholder -> fully quoted expansion, so the payload keeps
        // its spaces. (Inside author quotes it would be `""$VAR""`, which
        // sh word-splits; see the README note.)
        { id: 'first', type: 'script', run: 'printf %s {{inputs.payload}}' },
        { id: 'second', type: 'script', run: 'echo {{steps.first.output}}', needs: ['first'] },
      ],
    }

    const result = await executeAbility(ability, { payload }, ctx())

    expect(result.status).toBe('completed')
    expect(result.completedSteps[1].output?.trim()).toBe(payload)
    await expect(fs.access(pwned)).rejects.toThrow()
  })

  it('never re-substitutes a placeholder that appears inside an input value', async () => {
    const ability: Ability = {
      name: 'literal-placeholder',
      description: 'Input value looks like a step placeholder',
      inputs: { literal: { type: 'string', required: true } },
      steps: [
        { id: 'first', type: 'script', run: 'echo SECRET' },
        { id: 'second', type: 'script', run: 'echo "{{inputs.literal}}"', needs: ['first'] },
      ],
    }

    const result = await executeAbility(ability, { literal: '{{steps.first.output}}' }, ctx())

    expect(result.status).toBe('completed')
    expect(result.completedSteps[1].output?.trim()).toBe('{{steps.first.output}}')
  })

  it('preserves single quotes, newlines and spaces in a value', async () => {
    const payload = "it's a 'quoted'\nsecond line"
    const ability: Ability = {
      name: 'odd-value',
      description: 'Quotes and newlines',
      inputs: { payload: { type: 'string', required: true } },
      // Bare placeholder: the substitution is a fully quoted expansion, so
      // quotes, spaces and newlines in the value survive verbatim.
      steps: [{ id: 'echo', type: 'script', run: 'printf %s {{inputs.payload}}' }],
    }

    const result = await executeAbility(ability, { payload }, ctx())

    expect(result.status).toBe('completed')
    expect(result.completedSteps[0].output).toBe(payload)
  })

  it('pins the documented single-quote behavior: the placeholder stays literal', async () => {
    // README documents that single quotes suppress the expansion: the author
    // sees the literal `"$AB_INPUT_X"` text, not the value. Pin it so a future
    // change to this behavior is a deliberate decision, not an accident.
    const ability: Ability = {
      name: 'single-quoted-placeholder',
      description: 'Single quotes suppress interpolation',
      inputs: { x: { type: 'string', required: true } },
      steps: [{ id: 'echo', type: 'script', run: "echo '{{inputs.x}}'" }],
    }

    const result = await executeAbility(ability, { x: 'hello' }, ctx())

    expect(result.status).toBe('completed')
    expect(result.completedSteps[0].output?.trim()).toBe('"$AB_INPUT_X"')
  })

  it('does not expand backslashes, `$VAR` or backticks inside a value', async () => {
    const payload = 'path\\to\\file $HOME `not-executed`'
    const ability: Ability = {
      name: 'literal-metachars',
      description: 'Shell metacharacters stay literal',
      inputs: { payload: { type: 'string', required: true } },
      steps: [{ id: 'echo', type: 'script', run: 'printf %s {{inputs.payload}}' }],
    }

    const result = await executeAbility(ability, { payload }, ctx())

    expect(result.status).toBe('completed')
    expect(result.completedSteps[0].output).toBe(payload)
  })

  it('serializes object and array inputs as JSON', async () => {
    const obj = { a: 1, b: 'two' }
    const arr = [1, 'two', false]
    const ability: Ability = {
      name: 'structured-inputs',
      description: 'Object and array inputs',
      inputs: {
        obj: { type: 'object', required: true },
        arr: { type: 'array', required: true },
      },
      steps: [{ id: 'echo', type: 'script', run: "printf '%s|%s' {{inputs.obj}} {{inputs.arr}}" }],
    }

    const result = await executeAbility(ability, { obj, arr }, ctx())

    expect(result.status).toBe('completed')
    expect(result.completedSteps[0].output).toBe(
      `${JSON.stringify(obj)}|${JSON.stringify(arr)}`
    )
  })

  it('passes step output containing quotes and newlines through env intact', async () => {
    const ability: Ability = {
      name: 'step-output-odd',
      description: 'Prior step output with quotes and newlines',
      steps: [
        { id: 'first', type: 'script', run: `printf "it's a \\"quoted\\" line\\nsecond line"` },
        { id: 'second', type: 'script', run: 'printf %s {{steps.first.output}}', needs: ['first'] },
      ],
    }

    const result = await executeAbility(ability, {}, ctx())

    expect(result.status).toBe('completed')
    expect(result.completedSteps[1].output).toBe('it\'s a "quoted" line\nsecond line')
  })

  it('disambiguates env names when sanitized input names collide', async () => {
    const ability: Ability = {
      name: 'collision',
      description: 'Case-differing input names',
      inputs: {
        foo: { type: 'string', required: true },
        Foo: { type: 'string', required: true },
      },
      steps: [{ id: 'echo', type: 'script', run: 'echo "{{inputs.foo}} {{inputs.Foo}}"' }],
    }

    const result = await executeAbility(ability, { foo: 'lower', Foo: 'upper' }, ctx())

    expect(result.status).toBe('completed')
    expect(result.completedSteps[0].output?.trim()).toBe('lower upper')
  })
})

describe('flag-like script inputs', () => {
  it('rejects an input that looks like a flag', async () => {
    const ability: Ability = {
      name: 'flag',
      description: 'Flag-like input',
      inputs: { value: { type: 'string', required: true } },
      steps: [{ id: 'echo', type: 'script', run: 'echo {{inputs.value}}' }],
    }

    const result = await executeAbility(ability, { value: '-rf' }, ctx())

    expect(result.status).toBe('failed')
    expect(result.completedSteps[0].error).toContain('appears to be a flag')
  })

  it('allows negative numeric inputs', async () => {
    const ability: Ability = {
      name: 'negative',
      description: 'Negative number is not a flag',
      inputs: { value: { type: 'number', required: true } },
      steps: [{ id: 'echo', type: 'script', run: 'echo {{inputs.value}}' }],
    }

    const result = await executeAbility(ability, { value: -5 }, ctx())

    expect(result.status).toBe('completed')
    expect(result.completedSteps[0].output?.trim()).toBe('-5')
  })
})

describe('project ability script trust', () => {
  // Other test files set the trust env at import time; start each trust
  // test from an explicit untrusted state.
  beforeEach(() => {
    delete process.env.OPENCODE_ABILITIES_TRUST_PROJECT
  })

  const scriptAbility = (source: 'project' | 'global'): Ability => ({
    name: `sourced-${source}`,
    description: `Script from ${source}`,
    source,
    steps: [{ id: 'echo', type: 'script', run: 'echo ran' }],
  })

  const withTrust = async <T>(fn: () => Promise<T>): Promise<T> => {
    const previous = process.env.OPENCODE_ABILITIES_TRUST_PROJECT
    process.env.OPENCODE_ABILITIES_TRUST_PROJECT = '1'
    try {
      return await fn()
    } finally {
      if (previous === undefined) delete process.env.OPENCODE_ABILITIES_TRUST_PROJECT
      else process.env.OPENCODE_ABILITIES_TRUST_PROJECT = previous
    }
  }

  it('fails closed for a project script without trust or approval', async () => {
    const result = await executeAbility(scriptAbility('project'), {}, ctx())

    expect(result.status).toBe('failed')
    expect(result.completedSteps[0].error).toContain('project ability not trusted')
  })

  it('runs a project script when the trust env var is set', async () => {
    const result = await withTrust(() => executeAbility(scriptAbility('project'), {}, ctx()))

    expect(result.status).toBe('completed')
    expect(result.completedSteps[0].output?.trim()).toBe('ran')
  })

  it('asks the approval handler and runs when approved', async () => {
    let asked = ''
    const context = ctx()
    context.approval = {
      async request(options) {
        asked = options.prompt
        return true
      },
    }

    const result = await executeAbility(scriptAbility('project'), {}, context)

    expect(result.status).toBe('completed')
    expect(asked).toContain('Project ability')
  })

  it('does not run a project script when approval is denied', async () => {
    const context = ctx()
    context.approval = { async request() { return false } }

    const result = await executeAbility(scriptAbility('project'), {}, context)

    expect(result.status).toBe('failed')
    expect(result.completedSteps[0].error).toContain('not trusted')
  })

  it('leaves global scripts unaffected', async () => {
    const result = await executeAbility(scriptAbility('global'), {}, ctx())

    expect(result.status).toBe('completed')
    expect(result.completedSteps[0].output?.trim()).toBe('ran')
  })
})
