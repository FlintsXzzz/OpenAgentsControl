import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { ContextDiscovery } from '../src/context/discovery.js';
import type { ContextDefinition } from '../src/context/types.js';

const originalFetch = globalThis.fetch;
let fetchCalls: string[] = [];

function stubFetch(handler: (url: string) => Response): void {
  fetchCalls = [];
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    fetchCalls.push(url);
    return handler(url);
  }) as typeof fetch;
}

describe('ContextDiscovery.loadContext', () => {
  let rootDir: string;
  let discovery: ContextDiscovery;

  beforeEach(async () => {
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ctx-discovery-'));
    discovery = new ContextDiscovery({ rootDir });
    await fs.writeFile(path.join(rootDir, 'notes.md'), 'hello file', 'utf-8');
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  test('loads a file context relative to rootDir', async () => {
    const definition: ContextDefinition = { id: 'f', type: 'file', path: 'notes.md' };
    const loaded = await discovery.loadContext(definition);
    expect(loaded?.content).toBe('hello file');
    expect(loaded?.source).toBe(path.join(rootDir, 'notes.md'));
  });

  test('returns null for a missing file', async () => {
    const definition: ContextDefinition = { id: 'f', type: 'file', path: 'nope.md' };
    expect(await discovery.loadContext(definition)).toBeNull();
  });

  test('rejects a relative path that escapes rootDir', async () => {
    const definition: ContextDefinition = { id: 'f', type: 'file', path: '../../etc/passwd' };
    expect(await discovery.loadContext(definition)).toBeNull();
  });

  test('rejects an absolute path even when it exists', async () => {
    const definition: ContextDefinition = { id: 'f', type: 'file', path: '/etc/passwd' };
    expect(await discovery.loadContext(definition)).toBeNull();
  });

  test('returns the inline text for a snippet context', async () => {
    const definition: ContextDefinition = { id: 's1', type: 'snippet', path: 'inline text' };
    const loaded = await discovery.loadContext(definition);
    expect(loaded?.content).toBe('inline text');
    expect(loaded?.source).toBe('snippet:s1');
  });

  test('fetches a url context', async () => {
    stubFetch(() => new Response('remote body', { status: 200 }));
    const definition: ContextDefinition = {
      id: 'u',
      type: 'url',
      path: 'https://example.com/context.txt',
    };
    const loaded = await discovery.loadContext(definition);
    expect(fetchCalls).toEqual(['https://example.com/context.txt']);
    expect(loaded?.content).toBe('remote body');
    expect(loaded?.source).toBe('https://example.com/context.txt');
  });

  test('fetches an api context', async () => {
    stubFetch(() => new Response('{"ok":true}', { status: 200 }));
    const definition: ContextDefinition = {
      id: 'a',
      type: 'api',
      path: 'https://api.example.com/context',
    };
    const loaded = await discovery.loadContext(definition);
    expect(loaded?.content).toBe('{"ok":true}');
  });

  test('returns null when the remote responds with an error status', async () => {
    stubFetch(() => new Response('nope', { status: 404 }));
    const definition: ContextDefinition = {
      id: 'u',
      type: 'url',
      path: 'https://example.com/missing.txt',
    };
    expect(await discovery.loadContext(definition)).toBeNull();
  });

  test('rejects invalid and non-http(s) urls without fetching', async () => {
    stubFetch(() => new Response('should not be fetched', { status: 200 }));
    for (const badPath of ['not-a-url', 'file:///etc/passwd']) {
      const definition: ContextDefinition = { id: 'u', type: 'url', path: badPath };
      expect(await discovery.loadContext(definition)).toBeNull();
    }
    expect(fetchCalls).toEqual([]);
  });
});

describe('ContextDiscovery.discover', () => {
  test('parses valid definitions and skips invalid ones', async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ctx-discover-'));
    try {
      const contextDir = path.join(rootDir, '.opencode', 'context');
      await fs.mkdir(contextDir, { recursive: true });
      await fs.writeFile(
        path.join(contextDir, 'defs.json'),
        JSON.stringify([
          { id: 'good', type: 'snippet', path: 'inline' },
          { id: 'bad', type: 'snippet' }, // missing required path
        ]),
        'utf-8',
      );

      const discovery = new ContextDiscovery({ rootDir });
      const definitions = await discovery.discover();
      expect(definitions).toHaveLength(1);
      expect(definitions[0]?.id).toBe('good');
    } finally {
      await fs.rm(rootDir, { recursive: true, force: true });
    }
  });
});
