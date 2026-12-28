/**
 * Git Sparse Checkout Utilities
 * Handles git sparse-checkout operations for downloading specific paths
 */

import { execFileSync } from 'child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'fs'
import { join } from 'path'

export interface GitSparseOptions {
  repository: string
  branch: string
  paths: string[]
  targetDir: string
  verbose?: boolean
}

export interface GitSparseResult {
  success: boolean
  commit: string
  error?: string
}

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/

function assertSafeRef(value: string, label: string, re: RegExp): string {
  const v = value.trim()
  if (!v || !re.test(v) || v.includes('..') || v.startsWith('-')) {
    throw new Error(`Unsafe ${label}`)
  }
  return v
}

function assertSafePath(value: string): string {
  const v = value.trim()
  if (!v || v.startsWith('-') || v.includes('\0') || v.includes('\n') || v.includes('\r')) {
    throw new Error('Unsafe sparse-checkout path')
  }
  // Keep sparse paths relative and repository-local.
  if (v.startsWith('/') || v.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(v) || v.includes('..')) {
    throw new Error('Sparse-checkout path must be repository-relative')
  }
  return v
}

function git(args: string[], cwd?: string, verbose?: boolean): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    stdio: verbose ? 'inherit' : 'pipe',
  }) as unknown as string
}

/**
 * Clone repository with sparse checkout
 */
export async function sparseClone(
  options: GitSparseOptions
): Promise<GitSparseResult> {
  const { repository, branch, paths, targetDir, verbose } = options

  try {
    const safeRepo = assertSafeRef(repository, 'repository', REPO_RE)
    const safeBranch = assertSafeRef(branch, 'branch', BRANCH_RE)
    const safePaths = paths.map(assertSafePath)
    if (safePaths.length === 0) {
      throw new Error('At least one sparse-checkout path is required')
    }

    // Clean up target directory if it exists
    if (existsSync(targetDir)) {
      rmSync(targetDir, { recursive: true, force: true })
    }

    // Create parent directory
    const parentDir = join(targetDir, '..')
    if (!existsSync(parentDir)) {
      mkdirSync(parentDir, { recursive: true })
    }

    // Clone with sparse checkout (no working tree files)
    if (verbose) {
      console.log(`Cloning ${safeRepo}...`)
    }

    git([
      'clone',
      '--depth',
      '1',
      '--filter=blob:none',
      '--sparse',
      '--branch',
      safeBranch,
      `https://github.com/${safeRepo}.git`,
      targetDir,
    ], undefined, verbose)

    // Configure sparse checkout for requested paths
    if (verbose) {
      console.log('Configuring sparse checkout...')
    }

    git(['-C', targetDir, 'sparse-checkout', 'set', '--', ...safePaths], undefined, verbose)

    // Get commit SHA
    const commit = (git(['-C', targetDir, 'rev-parse', 'HEAD'], undefined, false) || '').trim()

    if (verbose) {
      console.log(`Downloaded commit: ${commit}`)
    }

    return {
      success: true,
      commit,
    }
  } catch (error) {
    return {
      success: false,
      commit: '',
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * Copy files from sparse checkout to target location
 */
export function copyFiles(
  sourceDir: string,
  targetDir: string,
  verbose?: boolean
): void {
  if (!existsSync(sourceDir)) {
    throw new Error(`Source directory not found: ${sourceDir}`)
  }

  // Create target directory if it doesn't exist
  if (!existsSync(targetDir)) {
    mkdirSync(targetDir, { recursive: true })
  }

  // Copy files
  if (verbose) {
    console.log(`Copying files from ${sourceDir} to ${targetDir}...`)
  }

  // Preserve original semantics: copy contents of sourceDir into targetDir.
  for (const entry of readdirSync(sourceDir)) {
    cpSync(join(sourceDir, entry), join(targetDir, entry), { recursive: true, force: true })
  }
}

/**
 * Clean up temporary directory
 */
export function cleanup(dir: string, verbose?: boolean): void {
  if (existsSync(dir)) {
    if (verbose) {
      console.log(`Cleaning up ${dir}...`)
    }
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * Check if git is available
 */
export function checkGitAvailable(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}
