/**
 * CLI 子进程观测：把每次探测落一行到 _state/spawn.log，用来解释
 * 启动/刷新/切换开关时那一闪到底是谁拉起的。
 */
import { appendFileSync, mkdirSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setSpawnObserver } from './spawn.js'

export function spawnLogPath(stateDir) {
  return join(stateDir, 'spawn.log')
}

export function installSpawnLog(stateDir, logger) {
  const file = spawnLogPath(stateDir)
  try { mkdirSync(stateDir, { recursive: true }) } catch { /* 不可写就只留 console */ }
  setSpawnObserver(entry => {
    const when = new Date(entry.at ?? Date.now()).toISOString()
    const argv = (entry.argv ?? []).join(' ')
    const exit = entry.code === undefined ? '' : ' code=' + entry.code
    const cost = entry.ms === undefined ? '' : ' ' + entry.ms + 'ms'
    const line = when + ' ' + entry.phase + ' ' + entry.execPath + ' ' + argv + exit + cost
    try { appendFileSync(file, line + '\n') } catch { /* ignore */ }
    try { logger?.info?.('cli-spawn ' + line) } catch { /* ignore */ }
  })
  return file
}

export function clearSpawnLog(stateDir) {
  try { writeFileSync(spawnLogPath(stateDir), '') } catch { /* ignore */ }
}

export function readSpawnLog(stateDir, limit = 120) {
  const file = spawnLogPath(stateDir)
  try {
    if (!existsSync(file)) return []
    const lines = readFileSync(file, 'utf8').trim()
    if (lines === '') return []
    return lines.split('\n').slice(-limit)
  } catch {
    return []
  }
}
