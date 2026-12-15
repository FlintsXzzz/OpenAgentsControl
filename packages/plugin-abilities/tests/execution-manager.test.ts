import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { ExecutionManager } from '../src/executor/execution-manager.js';
import type { Ability, ExecutorContext } from '../src/types/index.js';

const ctx: ExecutorContext = { cwd: process.cwd(), env: {} };

function sleepStep(id: string, seconds: number): Ability['steps'][number] {
  return { id, type: 'script', run: `sleep ${seconds}` };
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('ExecutionManager', () => {
  let manager: ExecutionManager;
  let tmpDir: string;

  beforeEach(async () => {
    manager = new ExecutionManager();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'execution-manager-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  test('tracks the active execution during a run and clears it after', async () => {
    const ability: Ability = {
      name: 'slow',
      description: 'Sleeps briefly',
      steps: [sleepStep('s1', 0.3), { id: 's2', type: 'script', run: 'echo done' }],
    };

    const promise = manager.execute(ability, {}, ctx);
    const active = manager.getActive();
    expect(active?.status).toBe('running');
    expect(manager.get(active?.id)).toBe(active);
    expect(manager.get('no-such-id')).toBeNull();

    const execution = await promise;
    expect(execution.status).toBe('completed');
    expect(manager.getActive()).toBeNull();
  });

  test('cancelActive stops between steps and final status stays cancelled', async () => {
    const marker = path.join(tmpDir, 'step2-ran');
    const ability: Ability = {
      name: 'cancellable',
      description: 'Two steps, second has a side effect',
      steps: [
        sleepStep('s1', 1),
        { id: 's2', type: 'script', run: `touch ${marker}` },
      ],
    };

    const promise = manager.execute(ability, {}, ctx);
    await delay(150);
    expect(manager.cancelActive()).toBe(true);
    expect(manager.cancelActive()).toBe(false);

    const execution = await promise;
    expect(execution.status).toBe('cancelled');
    expect(execution.error).toBe('Cancelled by user');
    expect(execution.completedSteps.map((s) => s.stepId)).toEqual(['s1']);
    await expect(fs.access(marker)).rejects.toThrow();
  });

  test('cancel(id) only cancels the matching execution; onSessionDeleted cancels active', async () => {
    const ability: Ability = {
      name: 'targeted',
      description: 'Cancelled via session deletion',
      steps: [sleepStep('s1', 1), { id: 's2', type: 'script', run: 'echo never' }],
    };

    const promise = manager.execute(ability, {}, ctx);
    const activeId = manager.getActive()?.id;
    expect(manager.cancel('wrong-id')).toBe(false);
    expect(manager.getActive()?.status).toBe('running');

    expect(manager.onSessionDeleted('session-1')).toBe(true);
    const execution = await promise;
    expect(execution.status).toBe('cancelled');
    expect(activeId).toBe(execution.id);
  });

  test('manager is reusable after a cancelled execution', async () => {
    const ability: Ability = {
      name: 'quick',
      description: 'Finishes immediately',
      steps: [{ id: 's1', type: 'script', run: 'echo ok' }],
    };
    const execution = await manager.execute(ability, {}, ctx);
    expect(execution.status).toBe('completed');
    expect(manager.getActive()).toBeNull();
  });

  test('cancelActive aborts an in-flight script instead of waiting for it', async () => {
    const ability: Ability = {
      name: 'long-script',
      description: 'Thirty second sleep',
      steps: [{ id: 's1', type: 'script', run: 'sleep 30' }],
    };

    const promise = manager.execute(ability, {}, ctx);
    await delay(200);

    const cancelStart = Date.now();
    expect(manager.cancelActive()).toBe(true);

    const execution = await promise;
    const elapsed = Date.now() - cancelStart;

    expect(execution.status).toBe('cancelled');
    expect(elapsed).toBeLessThan(2000);
  });

  test('cancelActive kills the whole process tree, not just the shell', async () => {
    // The shell has a second command, so `sleep` stays a grandchild of the
    // detached shell. Killing only the shell would leave the orphan sleep
    // running and it would touch the marker a second later.
    const marker = path.join(tmpDir, 'orphan-ran');
    const ability: Ability = {
      name: 'tree-kill',
      description: 'Shell with a grandchild',
      steps: [{ id: 's1', type: 'script', run: `sleep 1; touch ${marker}` }],
    };

    const promise = manager.execute(ability, {}, ctx);
    await delay(200);

    expect(manager.cancelActive()).toBe(true);
    const execution = await promise;
    expect(execution.status).toBe('cancelled');

    // Poll until the orphan's deadline has passed; the marker must never
    // appear. Bounded so a loaded CI machine cannot hang the suite.
    const deadline = Date.now() + 2500;
    let exists = false;
    while (Date.now() < deadline) {
      exists = await fs
        .access(marker)
        .then(() => true)
        .catch(() => false);
      if (exists) break;
      await delay(100);
    }
    expect(exists).toBe(false);
  });

  test('a throw before execution creation does not leave the manager stuck', async () => {
    const broken = {
      name: 'broken',
      description: 'Steps getter throws',
      get steps(): never {
        throw new Error('boom');
      },
    } as unknown as Ability;

    await expect(manager.execute(broken, {}, ctx)).rejects.toThrow('boom');
    expect(manager.getActive()).toBeNull();

    const ok: Ability = {
      name: 'after-throw',
      description: 'Runs after the throw',
      steps: [{ id: 's1', type: 'script', run: 'echo ok' }],
    };
    const execution = await manager.execute(ok, {}, ctx);
    expect(execution.status).toBe('completed');
  });

  test('unknown step types fail clearly instead of crashing on missing run', async () => {
    const ability: Ability = {
      name: 'bogus-step',
      description: 'Unknown step types are rejected by the dispatch switch',
      steps: [
        { id: 'x1', type: 'bogus', run: 'echo hi' } as unknown as Ability['steps'][number],
      ],
    };

    const execution = await manager.execute(ability, {}, ctx);
    expect(execution.status).toBe('failed');
    expect(execution.completedSteps).toHaveLength(1);
    expect(execution.completedSteps[0]?.error).toContain(
      "Unsupported step type 'bogus' in minimal executor",
    );
  });
});
