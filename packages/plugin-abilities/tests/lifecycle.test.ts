import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { executeAbility } from '../src/executor/index.js';
import { ExecutionManager } from '../src/executor/execution-manager.js';
import type { Ability, AbilityExecution, ExecutorContext } from '../src/types/index.js';

const ctx: ExecutorContext = { cwd: process.cwd(), env: {} };

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('executor lifecycle', () => {
  let tmpDir: string;
  let marker: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'executor-lifecycle-'));
    marker = path.join(tmpDir, 'later-step-ran');
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  test('cancel before the first step: no step runs and pending steps stay pending', async () => {
    const ability: Ability = {
      name: 'cancel-before-start',
      description: 'Live execution is cancelled synchronously before the loop',
      steps: [{ id: 's1', type: 'script', run: `touch ${marker}` }],
    };

    const execution = await executeAbility(ability, {}, ctx, {
      onExecutionCreated: (live) => {
        live.status = 'cancelled';
      },
    });

    expect(execution.status).toBe('cancelled');
    expect(execution.completedSteps).toHaveLength(0);
    expect(execution.pendingSteps.map((s) => s.id)).toEqual(['s1']);
    expect(execution.currentStep).toBeNull();
    expect(execution.completedAt).toBeDefined();
    await expect(fs.access(marker)).rejects.toThrow();
  });

  test('cancel during a run: in-flight step finishes, later steps never start', async () => {
    const ability: Ability = {
      name: 'cancel-mid-run',
      description: 'Cancelled while the first step is running',
      steps: [
        { id: 's1', type: 'script', run: 'sleep 0.4' },
        { id: 's2', type: 'script', run: `touch ${marker}` },
      ],
    };

    let live: AbilityExecution | undefined;
    const promise = executeAbility(ability, {}, ctx, {
      onExecutionCreated: (execution) => {
        live = execution;
      },
    });

    await delay(120);
    expect(live?.status).toBe('running');
    live!.status = 'cancelled';

    const execution = await promise;
    expect(execution.status).toBe('cancelled');
    expect(execution.completedSteps.map((s) => s.stepId)).toEqual(['s1']);
    expect(execution.pendingSteps.map((s) => s.id)).toEqual(['s2']);
    expect(execution.currentStep).toBeNull();
    await expect(fs.access(marker)).rejects.toThrow();
  });

  test("manager: get() reflects a mid-run cancel and cancel is idempotent", async () => {
    const manager = new ExecutionManager();
    const ability: Ability = {
      name: 'manager-cancel',
      description: 'Cancelled through the manager while running',
      steps: [
        { id: 's1', type: 'script', run: 'sleep 0.4' },
        { id: 's2', type: 'script', run: 'echo never' },
      ],
    };

    const promise = manager.execute(ability, {}, ctx);
    await delay(120);
    const id = manager.getActive()!.id;
    expect(manager.get(id)?.status).toBe('running');

    expect(manager.cancelActive()).toBe(true);
    // Second cancel is a no-op once the active execution is cleared.
    expect(manager.cancelActive()).toBe(false);
    expect(manager.getActive()).toBeNull();

    const execution = await promise;
    expect(execution.status).toBe('cancelled');
    expect(manager.get(id)?.status).toBe('cancelled');
    expect(manager.get(id)?.error).toBe('Cancelled by user');
  });

  test('manager: cancel is a no-op when nothing is active', () => {
    const manager = new ExecutionManager();
    expect(manager.cancelActive()).toBe(false);
    expect(manager.cancel()).toBe(false);
    expect(manager.cancel('unknown-id')).toBe(false);
  });

  test('step failure stops the execution by default and skips later steps', async () => {
    const events: string[] = [];
    const lifecycleCtx: ExecutorContext = {
      ...ctx,
      onStepStart: (step) => events.push(`start:${step.id}`),
      onStepComplete: (step) => events.push(`complete:${step.id}`),
      onStepFail: (step, result) => events.push(`fail:${step.id}:${result.status}`),
    };

    const ability: Ability = {
      name: 'fail-stop',
      description: 'A failing step ends the execution',
      steps: [
        { id: 'boom', type: 'script', run: 'exit 1', validation: { exit_code: 0 } },
        { id: 'after', type: 'script', run: `touch ${marker}` },
      ],
    };

    const execution = await executeAbility(ability, {}, lifecycleCtx);

    expect(execution.status).toBe('failed');
    expect(execution.error).toBe('Exit code 1, expected 0');
    expect(execution.completedSteps.map((s) => [s.stepId, s.status])).toEqual([
      ['boom', 'failed'],
    ]);
    // onStepFail fires for the failed step; onStepComplete does not.
    expect(events).toEqual(['start:boom', 'fail:boom:failed']);
    await expect(fs.access(marker)).rejects.toThrow();
  });

  test("on_failure 'retry' re-executes a failing step until it succeeds", async () => {
    const events: string[] = [];
    const attemptMarker = path.join(tmpDir, 'attempted');
    const lifecycleCtx: ExecutorContext = {
      ...ctx,
      onStepStart: (step) => events.push(`start:${step.id}`),
      onStepComplete: (step) => events.push(`complete:${step.id}`),
      onStepFail: (step) => events.push(`fail:${step.id}`),
    };

    const ability: Ability = {
      name: 'fail-retry-recovers',
      description: 'A flaky step fails once, then succeeds on retry',
      steps: [
        {
          id: 'flaky',
          type: 'script',
          run: `if [ -f ${attemptMarker} ]; then echo recovered; else touch ${attemptMarker}; exit 1; fi`,
          validation: { exit_code: 0 },
          on_failure: 'retry',
          max_retries: 2,
        },
        { id: 'after', type: 'script', run: `touch ${marker}` },
      ],
    };

    const execution = await executeAbility(ability, {}, lifecycleCtx);

    expect(execution.status).toBe('completed');
    expect(execution.completedSteps.map((s) => [s.stepId, s.status])).toEqual([
      ['flaky', 'completed'],
      ['after', 'completed'],
    ]);
    // The retried step's successful output is available for interpolation.
    expect(execution.completedSteps[0].output?.trim()).toBe('recovered');
    // Callbacks fire once per attempt, in order.
    expect(events).toEqual([
      'start:flaky',
      'fail:flaky',
      'start:flaky',
      'complete:flaky',
      'start:after',
      'complete:after',
    ]);
    // Later step ran: the marker exists (fs.access rejects when it does not).
    await fs.access(marker);
  });

  test("on_failure 'retry' gives up after max_retries retries and skips later steps", async () => {
    const attemptLog = path.join(tmpDir, 'attempts.log');
    const events: string[] = [];
    const lifecycleCtx: ExecutorContext = {
      ...ctx,
      onStepStart: (step) => events.push(`start:${step.id}`),
      onStepFail: (step) => events.push(`fail:${step.id}`),
    };

    const ability: Ability = {
      name: 'fail-retry-exhausted',
      description: 'Always fails; retried until max_retries is exhausted',
      steps: [
        {
          id: 'boom',
          type: 'script',
          run: `echo attempt >> ${attemptLog}; exit 1`,
          validation: { exit_code: 0 },
          on_failure: 'retry',
          max_retries: 3,
        },
        { id: 'after', type: 'script', run: `touch ${marker}` },
      ],
    };

    const execution = await executeAbility(ability, {}, lifecycleCtx);

    // max_retries counts retries: one initial attempt plus max_retries retries.
    const attempts = (await fs.readFile(attemptLog, 'utf8')).trim().split('\n');
    expect(attempts).toHaveLength(4);
    expect(events.filter((e) => e === 'start:boom')).toHaveLength(4);
    expect(events.filter((e) => e === 'fail:boom')).toHaveLength(4);
    expect(execution.status).toBe('failed');
    expect(execution.error).toBe('Exit code 1, expected 0');
    expect(execution.completedSteps.map((s) => [s.stepId, s.status])).toEqual([
      ['boom', 'failed'],
    ]);
    await expect(fs.access(marker)).rejects.toThrow();
  });

  test("on_failure 'retry' defaults to a single retry when max_retries is unset", async () => {
    const attemptLog = path.join(tmpDir, 'default-attempts.log');

    const ability: Ability = {
      name: 'fail-retry-default',
      description: 'No max_retries configured',
      steps: [
        {
          id: 'boom',
          type: 'script',
          run: `echo attempt >> ${attemptLog}; exit 1`,
          validation: { exit_code: 0 },
          on_failure: 'retry',
        },
      ],
    };

    const execution = await executeAbility(ability, {}, ctx);

    expect(execution.status).toBe('failed');
    // Default max_retries is 1, so one initial attempt plus one retry.
    expect((await fs.readFile(attemptLog, 'utf8')).trim().split('\n')).toHaveLength(2);
  });

  test('step callbacks fire in execution order with interpolated step outputs', async () => {
    const events: string[] = [];
    const lifecycleCtx: ExecutorContext = {
      ...ctx,
      onStepStart: (step) => events.push(`start:${step.id}`),
      onStepComplete: (step, result) =>
        events.push(`complete:${step.id}:${result.output?.trim()}`),
    };

    const ability: Ability = {
      name: 'callback-order',
      description: 'Dependency order, interpolation and skipping',
      steps: [
        { id: 'third', type: 'script', run: 'echo third', needs: ['second'] },
        { id: 'first', type: 'script', run: 'echo ALPHA' },
        {
          id: 'second',
          type: 'script',
          run: 'echo "second got {{steps.first.output}}"',
          needs: ['first'],
        },
        { id: 'skipped', type: 'script', run: 'echo never', when: 'inputs.runSkipped == true' },
      ],
    };

    const execution = await executeAbility(ability, {}, lifecycleCtx);

    expect(execution.status).toBe('completed');
    expect(events).toEqual([
      'start:first',
      'complete:first:ALPHA',
      'start:second',
      'complete:second:second got ALPHA',
      'start:third',
      'complete:third:third',
    ]);
    // The skipped step is recorded but fires no step callbacks.
    expect(execution.completedSteps.map((s) => [s.stepId, s.status])).toEqual([
      ['first', 'completed'],
      ['second', 'completed'],
      ['third', 'completed'],
      ['skipped', 'skipped'],
    ]);
  });
});
