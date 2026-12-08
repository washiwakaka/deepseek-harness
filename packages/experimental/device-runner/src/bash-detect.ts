/**
 * Cross-platform POSIX bash discovery for the local device runner.
 * macOS/Linux probe standard POSIX paths; Windows probes Git Bash / PATH.
 * @module @deepseek-ai/dsh-experimental-device-runner/bash-detect
 */

import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import type { DevicePlatform, DeviceShellKind } from '@deepseek-ai/dsh-experimental-device-protocol'

/** Detected shell capability for the current runner host. */
export interface DetectedShell {
  readonly shell: DeviceShellKind
  readonly bashPath?: string | undefined
  readonly pwshPath?: string | undefined
}

async function isExecutable(candidate: string): Promise<boolean> {
  try {
    await access(candidate, constants.X_OK)
    return true
  } catch (err) {
    void err
    return false
  }
}

async function firstExecutable(candidates: readonly string[]): Promise<string | undefined> {
  const seen = new Set<string>()
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue
    seen.add(candidate)
    if (await isExecutable(candidate)) {
      return candidate
    }
  }
  return undefined
}

/**
 * Probe the local operating system for available `bash` and PowerShell (`pwsh`) executables.
 * On Windows, prefers Git Bash when installed and falls back to native `pwsh.exe` / `powershell.exe`.
 * @param platform - current runner platform (`darwin`, `linux`, or `win32`).
 * @param env - environment mapping used to inspect `PATH`, `DSH_RUNNER_BASH`, and `DSH_RUNNER_PWSH`.
 * @returns detected shell flavor and executable paths when found.
 */
export async function detectRunnerBash(
  platform: DevicePlatform,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DetectedShell> {
  const bashCandidates: string[] = []
  const pwshCandidates: string[] = []

  if (env['DSH_RUNNER_BASH']) bashCandidates.push(env['DSH_RUNNER_BASH'])
  if (env['DSH_RUNNER_PWSH']) pwshCandidates.push(env['DSH_RUNNER_PWSH'])

  if (platform === 'win32') {
    const programFiles = env['ProgramFiles'] ?? 'C:\\Program Files'
    const programFilesX86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
    const systemRoot = env['SystemRoot'] ?? 'C:\\Windows'
    bashCandidates.push(
      join(programFiles, 'Git', 'bin', 'bash.exe'),
      join(programFiles, 'Git', 'usr', 'bin', 'bash.exe'),
      join(programFilesX86, 'Git', 'bin', 'bash.exe'),
    )
    pwshCandidates.push(
      join(programFiles, 'PowerShell', '7', 'pwsh.exe'),
      join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    )
    const pathEntries = (env['PATH'] ?? env['Path'] ?? '').split(delimiter).filter(Boolean)
    for (const dir of pathEntries) {
      bashCandidates.push(join(dir, 'bash.exe'))
      pwshCandidates.push(join(dir, 'pwsh.exe'), join(dir, 'powershell.exe'))
    }
  } else {
    bashCandidates.push('/bin/bash', '/usr/bin/bash', '/opt/homebrew/bin/bash', '/usr/local/bin/bash')
    const pathEntries = (env['PATH'] ?? '').split(delimiter).filter(Boolean)
    for (const dir of pathEntries) {
      bashCandidates.push(join(dir, 'bash'))
    }
  }

  const bashPath = await firstExecutable(bashCandidates)
  const pwshPath = await firstExecutable(pwshCandidates)

  if (bashPath !== undefined) {
    return {
      shell: 'bash',
      bashPath,
      ...(pwshPath !== undefined ? { pwshPath } : {}),
    }
  }
  if (pwshPath !== undefined) {
    return { shell: 'pwsh', pwshPath }
  }
  return { shell: 'none' }
}
