import { describe, test, expect, afterEach } from 'bun:test'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { AbilitiesPlugin } from '../src/opencode-plugin.js'

// Abilities loaded from disk are project-sourced; script steps require
// explicit trust. These tests exercise execution, not the trust gate.
process.env.OPENCODE_ABILITIES_TRUST_PROJECT = '1'

describe('opencode-plugin entrypoint', () => {
  let dir: string | undefined

  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
    dir = undefined
  })

  test('ability.run executes a workflow step via the loaded abilities registry', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-plugin-test-'))
    const abilitiesDir = path.join(dir, '.opencode', 'abilities')
    fs.mkdirSync(abilitiesDir, { recursive: true })
    fs.writeFileSync(
      path.join(abilitiesDir, 'child.yaml'),
      'name: child\ndescription: Child ability\nsteps:\n  - id: child-step\n    type: script\n    run: echo "child done"\n'
    )
    fs.writeFileSync(
      path.join(abilitiesDir, 'parent.yaml'),
      'name: parent\ndescription: Parent ability\nsteps:\n  - id: call-child\n    type: workflow\n    workflow: child\n'
    )

    const hooks: any = await AbilitiesPlugin({
      directory: dir,
      worktree: dir,
      client: null,
      $: null,
    } as any)

    const runTool = hooks.tool['ability.run']
    const raw = await runTool.execute({ name: 'parent', inputs: {} }, {})
    const result = JSON.parse(raw)

    expect(result.status).toBe('completed')
    expect(result.result).toContain('call-child')
  })

  test('fails closed for a project script ability without trust at the adapter entrypoint', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-plugin-test-'))
    const abilitiesDir = path.join(dir, '.opencode', 'abilities')
    fs.mkdirSync(abilitiesDir, { recursive: true })
    fs.writeFileSync(
      path.join(abilitiesDir, 'scripted.yaml'),
      'name: scripted\ndescription: Script ability\nsteps:\n  - id: run-it\n    type: script\n    run: echo should-not-run\n'
    )

    const previous = process.env.OPENCODE_ABILITIES_TRUST_PROJECT
    delete process.env.OPENCODE_ABILITIES_TRUST_PROJECT
    try {
      const hooks: any = await AbilitiesPlugin({
        directory: dir,
        worktree: dir,
        client: null,
        $: null,
      } as any)

      const raw = await hooks.tool['ability.run'].execute({ name: 'scripted', inputs: {} }, {})
      const result = JSON.parse(raw)

      expect(result.status).toBe('failed')
      expect(result.result).toContain('project ability not trusted')
    } finally {
      if (previous === undefined) delete process.env.OPENCODE_ABILITIES_TRUST_PROJECT
      else process.env.OPENCODE_ABILITIES_TRUST_PROJECT = previous
    }
  })

  test('ability.run returns a structured error for unknown abilities', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-plugin-test-'))
    const hooks: any = await AbilitiesPlugin({
      directory: dir,
      worktree: dir,
      client: null,
      $: null,
    } as any)

    const raw = await hooks.tool['ability.run'].execute({ name: 'nonexistent', inputs: {} }, {})
    expect(JSON.parse(raw).error).toContain('not found')
  })
})
