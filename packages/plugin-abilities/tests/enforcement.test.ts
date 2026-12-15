import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { AbilitiesPlugin } from '../src/plugin.js'
import { executeAbility } from '../src/executor/index.js'

// Abilities loaded from disk are project-sourced; script steps require
// explicit trust. These tests exercise execution, not the trust gate.
process.env.OPENCODE_ABILITIES_TRUST_PROJECT = '1'

describe('Agent Attachment', () => {
  let plugin: AbilitiesPlugin

  beforeEach(() => {
    plugin = new AbilitiesPlugin()
  })

  afterEach(() => {
    plugin.cleanup()
  })

  test('should register agent abilities but only return loaded ones', async () => {
    await plugin.initialize(
      { directory: '.', worktree: '.', client: null as any, $: null as any },
      {}
    )

    // Register ability names - note: these abilities don't exist in the plugin
    plugin.registerAgentAbilities('test-agent', ['deploy', 'test-suite'])
    const abilities = plugin.getAgentAbilities('test-agent')

    // Should return 0 because 'deploy' and 'test-suite' abilities aren't loaded
    // This tests that getAgentAbilities only returns abilities that actually exist
    expect(abilities).toHaveLength(0)
  })

  test('should set current agent', async () => {
    await plugin.initialize(
      { directory: '.', worktree: '.', client: null as any, $: null as any },
      {}
    )

    expect(plugin.getCurrentAgent()).toBeUndefined()

    plugin.setCurrentAgent('openagent')
    expect(plugin.getCurrentAgent()).toBe('openagent')

    plugin.setCurrentAgent(undefined)
    expect(plugin.getCurrentAgent()).toBeUndefined()
  })

  test('should check ability-agent compatibility', async () => {
    await plugin.initialize(
      { directory: '.', worktree: '.', client: null as any, $: null as any },
      {}
    )

    expect(plugin.isAbilityAllowedForAgent('nonexistent', 'any-agent')).toBe(false)
  })

  test('should handle agent.changed event', async () => {
    await plugin.initialize(
      { directory: '.', worktree: '.', client: null as any, $: null as any },
      {}
    )

    await plugin.handleEvent({
      event: {
        type: 'agent.changed',
        properties: {
          agent: {
            id: 'test-agent',
            abilities: ['deploy', 'review']
          }
        }
      }
    })

    expect(plugin.getCurrentAgent()).toBe('test-agent')
  })
})

describe('Enforcement Hooks', () => {
  let plugin: AbilitiesPlugin

  beforeEach(() => {
    plugin = new AbilitiesPlugin()
  })

  afterEach(() => {
    plugin.cleanup()
  })

  describe('tool.execute.before', () => {
    test('should allow all tools when no ability is active', async () => {
      await plugin.initialize(
        { directory: '.', worktree: '.', client: null as any, $: null as any },
        {}
      )

      await expect(
        plugin.handleToolExecuteBefore({ tool: 'bash' }, { args: {} })
      ).resolves.toBeUndefined()

      await expect(
        plugin.handleToolExecuteBefore({ tool: 'write' }, { args: {} })
      ).resolves.toBeUndefined()
    })

    test('should always allow status tools', async () => {
      await plugin.initialize(
        { directory: '.', worktree: '.', client: null as any, $: null as any },
        {}
      )

      const alwaysAllowed = ['ability.list', 'ability.status', 'todoread', 'read', 'glob', 'grep']

      for (const tool of alwaysAllowed) {
        await expect(
          plugin.handleToolExecuteBefore({ tool }, { args: {} })
        ).resolves.toBeUndefined()
      }
    })

    test('should respect loose enforcement mode', async () => {
      await plugin.initialize(
        { directory: '.', worktree: '.', client: null as any, $: null as any },
        { abilities: { enforcement: 'loose' } }
      )

      await expect(
        plugin.handleToolExecuteBefore({ tool: 'bash' }, { args: {} })
      ).resolves.toBeUndefined()
    })
  })

  describe('chat.message injection', () => {
    test('should not inject when no ability is active', async () => {
      await plugin.initialize(
        { directory: '.', worktree: '.', client: null as any, $: null as any },
        {}
      )

      const output = {
        parts: [{ type: 'text', text: 'Hello world' }]
      }

      await plugin.handleChatMessage({}, output as any)

      expect(output.parts.length).toBe(1)
      expect(output.parts[0].text).toBe('Hello world')
    })

    test('should not inject when no abilities match keywords', async () => {
      await plugin.initialize(
        { directory: '.', worktree: '.', client: null as any, $: null as any },
        { abilities: { auto_trigger: true } }
      )

      const output = {
        parts: [{ type: 'text', text: 'Please deploy the application' }]
      }

      await plugin.handleChatMessage({}, output as any)

      const syntheticParts = output.parts.filter((p: any) => p.synthetic)
      expect(syntheticParts).toHaveLength(0)
    })
  })

  describe('session.idle', () => {
    test('should return empty when no ability is active', async () => {
      await plugin.initialize(
        { directory: '.', worktree: '.', client: null as any, $: null as any },
        {}
      )

      const result = await plugin.handleSessionIdle()
      expect(result).toEqual({})
    })
  })

  describe('getStepTypeBlockMessage', () => {
    test('should return correct message for each step type', async () => {
      await plugin.initialize(
        { directory: '.', worktree: '.', client: null as any, $: null as any },
        {}
      )

      const getMessage = (plugin as any).getStepTypeBlockMessage.bind(plugin)

      expect(getMessage({ type: 'script', id: 'test' })).toContain('deterministically')
      expect(getMessage({ type: 'agent', id: 'test' })).toContain('agent invocation')
      expect(getMessage({ type: 'approval', id: 'test' })).toContain('approval')
      expect(getMessage({ type: 'skill', id: 'test' })).toContain('skill')
      expect(getMessage({ type: 'workflow', id: 'test' })).toContain('ability')
    })
  })

  describe('getStepInstructions', () => {
    test('should return correct instructions for each step type', async () => {
      await plugin.initialize(
        { directory: '.', worktree: '.', client: null as any, $: null as any },
        {}
      )

      const getInstructions = (plugin as any).getStepInstructions.bind(plugin)

      expect(getInstructions({ type: 'script', id: 'test', run: 'echo hi' }))
        .toContain('Script is executing')

      expect(getInstructions({ type: 'agent', id: 'test', agent: 'reviewer', prompt: 'Review code' }))
        .toContain('Invoke agent "reviewer"')

      expect(getInstructions({ type: 'skill', id: 'test', skill: 'commit' }))
        .toContain('skill "commit"')

      expect(getInstructions({ type: 'approval', id: 'test', prompt: 'Deploy?' }))
        .toContain('Request user approval')

      expect(getInstructions({ type: 'workflow', id: 'test', workflow: 'deploy' }))
        .toContain('nested ability "deploy"')
    })
  })

  describe('buildAbilityContextInjection', () => {
    test('should build correct context for active ability', async () => {
      await plugin.initialize(
        { directory: '.', worktree: '.', client: null as any, $: null as any },
        { abilities: { enforcement: 'strict' } }
      )

      const mockExecution = {
        ability: {
          name: 'test-ability',
          description: 'Test ability',
          steps: [
            { id: 'step1', type: 'script', run: 'echo hi' },
            { id: 'step2', type: 'agent', agent: 'reviewer', prompt: 'Review' }
          ]
        },
        currentStep: { id: 'step1', type: 'script', run: 'echo hi', description: 'Run tests' },
        completedSteps: [],
        status: 'running'
      }

      const buildContext = (plugin as any).buildAbilityContextInjection.bind(plugin)
      const result = buildContext(mockExecution)

      expect(result).toContain('Active Ability: test-ability')
      expect(result).toContain('0/2 steps completed')
      expect(result).toContain('Current Step: step1')
      expect(result).toContain('[STRICT MODE]')
    })

    test('should not show strict mode in normal enforcement', async () => {
      await plugin.initialize(
        { directory: '.', worktree: '.', client: null as any, $: null as any },
        { abilities: { enforcement: 'normal' } }
      )

      const mockExecution = {
        ability: {
          name: 'test-ability',
          description: 'Test ability',
          steps: [{ id: 'step1', type: 'script', run: 'echo hi' }]
        },
        currentStep: { id: 'step1', type: 'script', run: 'echo hi' },
        completedSteps: [],
        status: 'running'
      }

      const buildContext = (plugin as any).buildAbilityContextInjection.bind(plugin)
      const result = buildContext(mockExecution)

      expect(result).not.toContain('[STRICT MODE]')
    })
  })
})

describe('ability-level enforcement', () => {
  let plugin: AbilitiesPlugin
  const ctx = { directory: '.', worktree: '.', client: null as any, $: null as any }

  const setActiveExecution = (ability: any) => {
    ;(plugin as any).executionManager.activeExecution = {
      id: 'exec_test',
      ability,
      inputs: {},
      status: 'running',
      currentStep: { id: 's', type: 'script', run: 'echo hi' },
      currentStepIndex: 0,
      completedSteps: [],
      pendingSteps: [],
      startedAt: Date.now(),
    }
  }

  beforeEach(() => {
    plugin = new AbilitiesPlugin()
  })

  afterEach(() => {
    plugin.cleanup()
  })

  test('ability strict setting overrides loose plugin config', async () => {
    await plugin.initialize(ctx, { abilities: { enforcement: 'loose' } })
    setActiveExecution({
      name: 'strict-ability',
      description: 'Strict',
      settings: { enforcement: 'strict' },
      steps: [],
    })

    await expect(
      plugin.handleToolExecuteBefore({ tool: 'bash' }, { args: {} })
    ).rejects.toThrow(/blocked/)
  })

  test('ability loose setting overrides strict plugin config', async () => {
    await plugin.initialize(ctx, { abilities: { enforcement: 'strict' } })
    setActiveExecution({
      name: 'loose-ability',
      description: 'Loose',
      settings: { enforcement: 'loose' },
      steps: [],
    })

    await expect(
      plugin.handleToolExecuteBefore({ tool: 'bash' }, { args: {} })
    ).resolves.toBeUndefined()
  })

  test('ability.cancel is blocked during a script step', async () => {
    await plugin.initialize(ctx, { abilities: { enforcement: 'strict' } })
    setActiveExecution({
      name: 'script-ability',
      description: 'Script step running',
      steps: [],
    })

    await expect(
      plugin.handleToolExecuteBefore({ tool: 'ability.cancel' }, { args: {} })
    ).rejects.toThrow(/blocked/)
  })

  test('normal enforcement blocks structured edit tools too', async () => {
    await plugin.initialize(ctx, { abilities: { enforcement: 'normal' } })
    setActiveExecution({
      name: 'normal-ability',
      description: 'Normal enforcement',
      steps: [],
    })

    for (const tool of ['patch', 'apply_patch']) {
      await expect(
        plugin.handleToolExecuteBefore({ tool }, { args: {} })
      ).rejects.toThrow(/blocked/)
    }

    await expect(
      plugin.handleToolExecuteBefore({ tool: 'read' }, { args: {} })
    ).resolves.toBeUndefined()
  })
})

describe('formatPlan', () => {
  test('shows declared input metadata and descriptions', async () => {
    const plugin = new AbilitiesPlugin()
    try {
      await plugin.initialize(
        { directory: '.', worktree: '.', client: null as any, $: null as any },
        {}
      )

      const formatPlan = (plugin as any).formatPlan.bind(plugin)
      const plan = formatPlan(
        {
          name: 'plan',
          description: 'Plan test',
          inputs: {
            env: {
              type: 'string',
              required: true,
              default: 'staging',
              description: 'Target environment',
            },
          },
          steps: [{ id: 's', type: 'script', run: 'echo' }],
        },
        {}
      )

      expect(plan).toContain('env (string, required, default: "staging")')
      expect(plan).toContain('Target environment')
    } finally {
      plugin.cleanup()
    }
  })
})

describe('Executor context wiring', () => {
  test('supplies abilities registry and callbacks; workflow step executes sibling ability', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'abilities-plugin-ctx-'))
    const plugin = new AbilitiesPlugin()
    try {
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

      await plugin.initialize(
        { directory: dir, worktree: dir, client: null as any, $: null as any },
        { abilities: { directories: [abilitiesDir], enabled: true } } as any
      )

      const ctx = (plugin as any).createExecutorContext()
      expect(ctx.abilities.get('child')?.name).toBe('child')
      expect(ctx.abilities.get('missing')).toBeUndefined()
      expect(typeof ctx.onStepStart).toBe('function')
      expect(typeof ctx.onStepComplete).toBe('function')
      expect(typeof ctx.onStepFail).toBe('function')
      // Deliberately not wired: plugin agent flow is tool-blocking
      // instructions, not executor-internal calls.
      expect(ctx.agents).toBeUndefined()
      expect(ctx.skills).toBeUndefined()
      expect(ctx.approval).toBeUndefined()

      const parent = ctx.abilities.get('parent')
      const execution = await executeAbility(parent, {}, ctx)
      expect(execution.status).toBe('completed')
      expect(execution.completedSteps[0]?.output).toContain('completed successfully')
    } finally {
      plugin.cleanup()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
