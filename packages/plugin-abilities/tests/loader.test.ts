import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { loadAbilities, loadAbility, listAbilities } from '../src/loader/index.js';

const ABILITY_YAML = `
name: demo
description: Demo ability
triggers:
  keywords:
    - deploy
  patterns:
    - "^ship"
steps:
  - id: hello
    type: script
    run: "echo $GREETING"
    cwd: /tmp
    env:
      GREETING: hi
`;

describe('loadAbilities', () => {
  let rootDir: string;
  let projectDir: string;
  let globalDir: string;

  beforeEach(async () => {
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'abilities-loader-'));
    projectDir = path.join(rootDir, 'project');
    globalDir = path.join(rootDir, 'global');
    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(globalDir, { recursive: true });
    await fs.writeFile(path.join(projectDir, 'demo.yaml'), ABILITY_YAML, 'utf-8');
  });

  afterEach(async () => {
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  test('loads a project ability and preserves triggers, step cwd/env, and loadedAt', async () => {
    const abilities = await loadAbilities({ projectDir, includeGlobal: false });
    const loaded = abilities.get('demo');
    expect(loaded).toBeDefined();
    expect(loaded?.source).toBe('project');
    expect(loaded?.ability.triggers?.keywords).toEqual(['deploy']);
    expect(loaded?.ability.triggers?.patterns).toEqual(['^ship']);

    const step = loaded?.ability.steps[0];
    expect(step?.type).toBe('script');
    if (step?.type === 'script') {
      expect(step.cwd).toBe('/tmp');
      expect(step.env).toEqual({ GREETING: 'hi' });
    }
    expect(typeof loaded?.ability._meta?.loadedAt).toBe('number');
  });

  test('loads a single ability by name', async () => {
    const loaded = await loadAbility('demo', { projectDir, includeGlobal: false });
    expect(loaded?.ability.name).toBe('demo');
    expect(await loadAbility('missing', { projectDir, includeGlobal: false })).toBeNull();
  });

  test('listAbilities surfaces trigger keywords', async () => {
    const abilities = await loadAbilities({ projectDir, includeGlobal: false });
    const [item] = listAbilities(abilities);
    expect(item?.name).toBe('demo');
    expect(item?.triggers).toEqual(['deploy']);
    expect(item?.stepCount).toBe(1);
  });

  test('honors the globalDir option when includeGlobal is enabled', async () => {
    await fs.writeFile(path.join(globalDir, 'global-demo.yaml'), ABILITY_YAML.replace('demo', 'global-demo'), 'utf-8');
    const abilities = await loadAbilities({
      projectDir: path.join(rootDir, 'does-not-exist'),
      globalDir,
      includeGlobal: true,
    });
    expect(abilities.get('global-demo')?.source).toBe('global');
  });

  test('skips global abilities when includeGlobal is false', async () => {
    await fs.writeFile(path.join(globalDir, 'global-demo.yaml'), ABILITY_YAML.replace('demo', 'global-demo'), 'utf-8');
    const abilities = await loadAbilities({ projectDir, globalDir, includeGlobal: false });
    expect(abilities.has('global-demo')).toBe(false);
    expect(abilities.has('demo')).toBe(true);
  });
});
