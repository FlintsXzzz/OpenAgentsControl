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
    expect(loaded?.ability.source).toBe('project');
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

  test('warns when a project ability shadows a global one with the same name', async () => {
    await fs.writeFile(path.join(globalDir, 'demo.yaml'), ABILITY_YAML, 'utf-8');

    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
    let abilities: Awaited<ReturnType<typeof loadAbilities>>;
    try {
      abilities = await loadAbilities({ projectDir, globalDir, includeGlobal: true });
    } finally {
      console.warn = originalWarn;
    }

    expect(abilities.get('demo')?.source).toBe('project');
    expect(warnings.some((w) => w.includes('shadows global ability'))).toBe(true);
  });

  test('drops invalid and overlong trigger patterns without dropping the ability', async () => {
    const yaml = `
name: triggers
description: Trigger sanitization
triggers:
  patterns:
    - "^ok"
    - "[invalid("
    - "${'a'.repeat(600)}"
steps:
  - id: hello
    type: script
    run: "echo hi"
`;

    await fs.writeFile(path.join(projectDir, 'triggers.yaml'), yaml, 'utf-8');

    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
    let loaded: Awaited<ReturnType<typeof loadAbility>>;
    try {
      loaded = await loadAbility('triggers', { projectDir, includeGlobal: false });
    } finally {
      console.warn = originalWarn;
    }

    expect(loaded).toBeDefined();
    expect(loaded?.ability.triggers?.patterns).toEqual(['^ok']);
    expect(warnings.some((w) => w.includes('invalid trigger pattern'))).toBe(true);
    expect(warnings.some((w) => w.includes('longer than 500'))).toBe(true);
  });

  test('skips an invalid ability with a warning', async () => {
    await fs.writeFile(
      path.join(projectDir, 'broken.yaml'),
      'name: broken\ndescription: No steps\nsteps: []\n',
      'utf-8'
    );

    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
    let abilities: Awaited<ReturnType<typeof loadAbilities>>;
    try {
      abilities = await loadAbilities({ projectDir, includeGlobal: false });
    } finally {
      console.warn = originalWarn;
    }

    expect(abilities.has('broken')).toBe(false);
    expect(warnings.some((w) => w.includes('Skipping invalid ability'))).toBe(true);
  });
});
