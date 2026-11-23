import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { userData } = vi.hoisted(() => ({ userData: { path: '' } }))

vi.mock('electron', () => ({
  app: { getPath: () => userData.path }
}))

type LoggerInstance = (typeof import('@server/utils/logger'))['default']

describe('Logger log files', () => {
  let logDir: string

  const rotated = (base: string): string[] =>
    readdirSync(logDir)
      .filter((f) => f.startsWith(`${base}.`) && f !== base)
      .sort()

  /** A rotated file name as the logger writes it, `n` minutes after a fixed start */
  const rotatedName = (base: string, n: number): string =>
    `${base}.${new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString().replace(/:/g, '-')}`

  /** Imports a fresh logger, which rotates and cleans up the log folder on startup */
  const startLogger = async (): Promise<LoggerInstance> => {
    vi.resetModules()
    const logger = (await import('@server/utils/logger')).default
    await vi.waitFor(() => expect(existsSync(join(logDir, 'readable.log'))).toBe(true))
    return logger
  }

  beforeEach(() => {
    userData.path = mkdtempSync(join(tmpdir(), 'deskthing-logs-'))
    logDir = join(userData.path, 'logs')
    mkdirSync(logDir, { recursive: true })
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'debug').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(userData.path, { recursive: true, force: true })
  })

  it('keeps only the newest 10 rotated files of each log at startup', async () => {
    for (let n = 0; n < 15; n++) {
      writeFileSync(join(logDir, rotatedName('readable.log', n)), 'old')
      writeFileSync(join(logDir, rotatedName('application.log.json', n)), '[]')
    }
    writeFileSync(join(logDir, 'readable.log'), 'previous session')
    writeFileSync(join(logDir, 'application.log.json'), '[]')

    await startLogger()

    await vi.waitFor(() => expect(rotated('readable.log')).toHaveLength(10))
    await vi.waitFor(() => expect(rotated('application.log.json')).toHaveLength(10))
    // the previous session survives, the oldest ones go
    expect(rotated('readable.log').some((f) => readFileSync(join(logDir, f), 'utf8') === 'previous session')).toBe(true)
    expect(rotated('readable.log')).not.toContain(rotatedName('readable.log', 0))
    expect(rotated('readable.log')).toContain(rotatedName('readable.log', 14))
  })

  it('deletes rotated logs older than 14 days', async () => {
    const old = join(logDir, rotatedName('readable.log', 1))
    const recent = join(logDir, rotatedName('readable.log', 2))
    writeFileSync(old, 'old')
    writeFileSync(recent, 'recent')
    const twentyDaysAgo = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000)
    utimesSync(old, twentyDaysAgo, twentyDaysAgo)

    await startLogger()

    await vi.waitFor(() => expect(existsSync(old)).toBe(false))
    expect(existsSync(recent)).toBe(true)
  })

  it('starts a new readable.log once it passes 10 MB', async () => {
    const logger = await startLogger()

    await logger.warn('x'.repeat(10 * 1024 * 1024 + 1))

    await vi.waitFor(() => expect(rotated('readable.log')).toHaveLength(1))
    await vi.waitFor(() => expect(existsSync(join(logDir, 'readable.log'))).toBe(true))
    expect(statSync(join(logDir, 'readable.log')).size).toBeLessThan(1024 * 1024)
  })

  it('keeps the newest 1000 entries in application.log.json, oldest first', async () => {
    const logger = await startLogger()

    for (let i = 0; i < 1100; i++) {
      await logger.warn(`entry ${i}`)
    }

    // saved after a 4 s debounce
    await vi.waitFor(
      () => {
        const entries = JSON.parse(readFileSync(join(logDir, 'application.log.json'), 'utf8'))
        expect(entries).toHaveLength(1000)
        expect(entries[0].log).toBe('entry 100')
        expect(entries[999].log).toBe('entry 1099')
      },
      { timeout: 8000, interval: 250 }
    )
    expect((await logger.getLogs(2)).map((l) => l.log)).toEqual(['entry 1098', 'entry 1099'])
  }, 15000)
})
