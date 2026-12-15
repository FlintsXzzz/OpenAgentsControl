import * as fs from 'fs/promises'
import * as path from 'path'
import { glob } from 'glob'
import { parse as parseYaml } from 'yaml'
import type { Ability, LoadedAbility, LoaderOptions } from '../types/index.js'
import { validateAbility } from '../validator/index.js'

const ABILITY_FILENAME = 'ability.yaml'
const ABILITY_PATTERNS = ['*.yaml', '*/ability.yaml', '*/*.yaml', '*/*/ability.yaml']

const DEFAULT_PROJECT_DIR = '.opencode/abilities'
const DEFAULT_GLOBAL_DIR = '~/.config/opencode/abilities'

// Trigger patterns are compiled at match time; cap their length so a
// pathological regex cannot be used as a ReDoS foot-gun.
const MAX_TRIGGER_PATTERN_LENGTH = 500

/**
 * Drop trigger patterns that do not compile or exceed the length cap.
 * A single bad pattern should not make the whole ability unloadable.
 */
function sanitizeTriggerPatterns(ability: Ability, filePath: string): void {
  const patterns = ability.triggers?.patterns
  if (!patterns) return

  const kept: string[] = []
  for (const pattern of patterns) {
    if (typeof pattern !== 'string') continue
    if (pattern.length > MAX_TRIGGER_PATTERN_LENGTH) {
      console.warn(
        `[abilities] Ignoring trigger pattern in ${filePath}: longer than ${MAX_TRIGGER_PATTERN_LENGTH} characters`
      )
      continue
    }
    try {
      new RegExp(pattern)
      kept.push(pattern)
    } catch {
      console.warn(`[abilities] Ignoring invalid trigger pattern in ${filePath}: ${pattern}`)
    }
  }
  ability.triggers = { ...ability.triggers, patterns: kept }
}

function expandHome(filePath: string): string {
  if (filePath.startsWith('~/')) {
    const home = process.env.HOME || process.env.USERPROFILE || ''
    return path.join(home, filePath.slice(2))
  }
  return filePath
}

function resolveAbilityName(filePath: string, baseDir: string): string {
  const relativePath = path.relative(baseDir, filePath)
  const dir = path.dirname(relativePath)
  const filename = path.basename(filePath, '.yaml')

  if (filename === 'ability') {
    return dir === '.' ? path.basename(path.dirname(filePath)) : dir
  }

  if (dir === '.') {
    return filename
  }

  return `${dir}/${filename}`
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath)
    return true
  } catch {
    return false
  }
}

async function loadAbilityFile(
  filePath: string,
  baseDir: string,
  source: 'project' | 'global'
): Promise<LoadedAbility | null> {
  try {
    const content = await fs.readFile(filePath, 'utf-8')
    const parsed = parseYaml(content) as Partial<Ability>

    if (!parsed || typeof parsed !== 'object') {
      console.warn(`[abilities] Invalid YAML in ${filePath}`)
      return null
    }

    const resolvedName = parsed.name || resolveAbilityName(filePath, baseDir)

    const ability: Ability = {
      ...parsed,
      name: resolvedName,
      description: parsed.description || '',
      steps: parsed.steps || [],
      _meta: {
        filePath,
        directory: path.dirname(filePath),
        loadedAt: Date.now(),
      },
    }

    // Drop unusable trigger patterns before validation so one bad regex
    // does not reject the whole ability.
    sanitizeTriggerPatterns(ability, filePath)

    // Validate before registering. Invalid abilities are skipped loudly
    // rather than surfacing later as a runtime failure.
    const validation = validateAbility(ability)
    if (!validation.valid) {
      const errors = validation.errors.map((e) => `${e.path}: ${e.message}`).join('; ')
      console.warn(`[abilities] Skipping invalid ability ${filePath}: ${errors}`)
      return null
    }

    // Attach the origin after validation: the zod schema strips unknown
    // keys, so this must happen on the object we return, not before parse.
    ability.source = source

    return { ability, filePath, source }
  } catch (error) {
    console.error(`[abilities] Failed to load ${filePath}:`, error)
    return null
  }
}

async function discoverAbilities(
  baseDir: string,
  source: 'project' | 'global'
): Promise<LoadedAbility[]> {
  const expandedDir = expandHome(baseDir)

  if (!(await fileExists(expandedDir))) {
    return []
  }

  const files: string[] = []
  for (const pattern of ABILITY_PATTERNS) {
    const matches = await glob(path.join(expandedDir, pattern), { nodir: true })
    files.push(...matches)
  }

  const uniqueFiles = [...new Set(files)]
  const results: LoadedAbility[] = []

  for (const file of uniqueFiles) {
    const loaded = await loadAbilityFile(file, expandedDir, source)
    if (loaded) {
      results.push(loaded)
    }
  }

  return results
}

export async function loadAbilities(
  options: LoaderOptions = {}
): Promise<Map<string, LoadedAbility>> {
  const {
    projectDir = DEFAULT_PROJECT_DIR,
    globalDir = DEFAULT_GLOBAL_DIR,
    includeGlobal = true,
  } = options

  const abilities = new Map<string, LoadedAbility>()

  if (includeGlobal) {
    const globalAbilities = await discoverAbilities(globalDir, 'global')
    for (const loaded of globalAbilities) {
      abilities.set(loaded.ability.name, loaded)
    }
  }

  // Project abilities intentionally win over global ones with the same
  // name. Warn so a silent shadow is visible to the user.
  const projectAbilities = await discoverAbilities(projectDir, 'project')
  for (const loaded of projectAbilities) {
    const existing = abilities.get(loaded.ability.name)
    if (existing?.source === 'global') {
      console.warn(
        `[abilities] Project ability '${loaded.ability.name}' at ${loaded.filePath} shadows global ability at ${existing.filePath}`
      )
    }
    abilities.set(loaded.ability.name, loaded)
  }

  return abilities
}

export async function loadAbility(
  name: string,
  options: LoaderOptions = {}
): Promise<LoadedAbility | null> {
  const abilities = await loadAbilities(options)
  return abilities.get(name) || null
}

export interface AbilityListItem {
  name: string
  description: string
  source: 'project' | 'global'
  triggers?: string[]
  inputCount: number
  stepCount: number
}

export function listAbilities(
  abilities: Map<string, LoadedAbility>
): AbilityListItem[] {
  return Array.from(abilities.values()).map(({ ability, source }) => ({
    name: ability.name,
    description: ability.description,
    source,
    triggers: ability.triggers?.keywords,
    inputCount: ability.inputs ? Object.keys(ability.inputs).length : 0,
    stepCount: ability.steps.length,
  }))
}
