import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { APP_REQUESTS, SongData } from '@deskthing/types'

const { userData } = vi.hoisted(() => ({ userData: { path: '' } }))

vi.mock('electron', () => ({
  app: { getPath: () => userData.path }
}))

vi.mock('@server/utils/logger', () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), log: vi.fn() }
}))

vi.mock('@server/services/files/appFileService', () => ({
  getAppByName: vi.fn().mockResolvedValue({ name: 'audio', running: true })
}))

import { MusicService } from '@server/services/music/MusicService'

const solidPng = (r: number, g: number, b: number): Promise<Buffer> =>
  sharp({ create: { width: 8, height: 8, channels: 3, background: { r, g, b } } })
    .png()
    .toBuffer()

describe('MusicService album art', () => {
  let imagesDir: string
  let sendSong: (payload: SongData) => Promise<void>
  let broadcastToClients: ReturnType<typeof vi.fn>

  const broadcastThumbnails = (): string[] =>
    broadcastToClients.mock.calls.map(([msg]) => msg.payload.thumbnail)

  beforeEach(() => {
    userData.path = mkdtempSync(join(tmpdir(), 'deskthing-music-'))
    imagesDir = join(userData.path, 'apps', 'audio', 'images')
    mkdirSync(imagesDir, { recursive: true })

    broadcastToClients = vi.fn().mockResolvedValue(undefined)
    const appStore = {
      initialize: vi.fn().mockResolvedValue(undefined),
      onAppMessage: vi.fn((request, handler) => {
        if (request === APP_REQUESTS.SONG) {
          sendSong = (payload) => handler({ app: 'audio', payload })
        }
      }),
      sendDataToApp: vi.fn().mockResolvedValue(undefined)
    }
    const settingsStore = {
      initialize: vi.fn().mockResolvedValue(undefined),
      getSettings: vi.fn().mockResolvedValue(null),
      on: vi.fn()
    }
    const platformStore = { on: vi.fn(), broadcastToClients }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    new MusicService(settingsStore as any, appStore as any, platformStore as any)
  })

  afterEach(() => {
    rmSync(userData.path, { recursive: true, force: true })
  })

  // Tidal (via Windows media controls) announces the next track before its cover.
  // The audio app writes the stale cover under the new track's filename, then
  // overwrites that same file with the right cover a moment later.
  it('gives clients a new thumbnail URL when an app overwrites the cover file in place', async () => {
    const song = {
      version: 2,
      track_name: 'Takatukka',
      artist: 'Antti Paalanen',
      album: 'Takatukka',
      is_playing: true,
      track_progress: 0,
      track_duration: 180000,
      thumbnail: '/resource/image/audio/0d2c9f0b01ee3752.png',
      abilities: [],
      source: 'local'
    } as unknown as SongData

    writeFileSync(join(imagesDir, '0d2c9f0b01ee3752.png'), await solidPng(255, 0, 0))
    await sendSong({ ...song })

    writeFileSync(join(imagesDir, '0d2c9f0b01ee3752.png'), await solidPng(0, 0, 255))
    await sendSong({ ...song })

    const thumbnails = broadcastThumbnails()
    const first = thumbnails[0]
    const last = thumbnails[thumbnails.length - 1]

    expect(first.startsWith('/resource/image/audio/0d2c9f0b01ee3752.png')).toBe(true)
    expect(last.startsWith('/resource/image/audio/0d2c9f0b01ee3752.png')).toBe(true)
    expect(last).not.toBe(first)
  })

  it('keeps the same thumbnail URL when the cover file is unchanged', async () => {
    const song = {
      version: 2,
      track_name: 'Altay',
      artist: 'Ummet Ozcan',
      is_playing: true,
      track_progress: 1000,
      track_duration: 180000,
      thumbnail: '/resource/image/audio/aaaa.png',
      abilities: [],
      source: 'local'
    } as unknown as SongData

    writeFileSync(join(imagesDir, 'aaaa.png'), await solidPng(10, 200, 10))
    await sendSong({ ...song })
    await sendSong({ ...song, track_progress: 2000 })

    expect(new Set(broadcastThumbnails()).size).toBe(1)
  })

  it('leaves external cover URLs alone', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(await solidPng(1, 2, 3)))

    await sendSong({
      version: 2,
      track_name: 'Song',
      artist: 'Artist',
      is_playing: true,
      thumbnail: 'https://i.scdn.co/image/abc',
      abilities: [],
      source: 'spotify'
    } as unknown as SongData)

    expect(broadcastThumbnails()).toContain('/proxy/v1?url=https%3A%2F%2Fi.scdn.co%2Fimage%2Fabc')
    fetchSpy.mockRestore()
  })
})

describe('MusicService end-of-song refresh', () => {
  const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

  /** A player that answers every refresh request by resending the same report */
  const startWithPlayer = async (
    report: Partial<SongData>
  ): Promise<{ refreshRequests: () => number }> => {
    let handler: (data: unknown) => Promise<void> = async () => {}
    const song = {
      version: 2,
      track_name: 'Track',
      artist: 'Artist',
      abilities: [],
      source: 'local',
      ...report
    }
    const appStore = {
      initialize: vi.fn().mockResolvedValue(undefined),
      onAppMessage: vi.fn((request, h) => {
        if (request === APP_REQUESTS.SONG) handler = h
      }),
      sendDataToApp: vi.fn(async () => {
        setTimeout(() => handler({ app: 'audio', payload: { ...song } }), 0)
      })
    }
    const settingsStore = {
      initialize: vi.fn().mockResolvedValue(undefined),
      getSettings: vi
        .fn()
        .mockResolvedValue({ music_playbackLocation: 'audio', music_refreshInterval: -1 }),
      saveSetting: vi.fn(),
      on: vi.fn()
    }
    const platformStore = { on: vi.fn(), broadcastToClients: vi.fn().mockResolvedValue(undefined) }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    new MusicService(settingsStore as any, appStore as any, platformStore as any)

    // The first report also starts the service, which sends one startup refresh; don't count it
    await handler({ app: 'audio', payload: { ...song } })
    await wait(50)
    appStore.sendDataToApp.mockClear()

    return { refreshRequests: () => appStore.sendDataToApp.mock.calls.length }
  }

  // Seen in the logs: ~32 refreshes per second, 150k log lines per session
  it('does not loop when a player reports a playing song past its end', async () => {
    const player = await startWithPlayer({
      is_playing: true,
      track_progress: 12000,
      track_duration: 9500
    })
    await wait(1000)
    expect(player.refreshRequests()).toBeLessThanOrEqual(1)
  })

  it('does not loop when a player keeps reporting the same position near the end', async () => {
    const player = await startWithPlayer({
      is_playing: true,
      track_progress: 9300,
      track_duration: 9500
    })
    await wait(1500)
    expect(player.refreshRequests()).toBeLessThanOrEqual(1)
  })

  it('still refreshes once when a playing song reaches its end', async () => {
    const player = await startWithPlayer({
      is_playing: true,
      track_progress: 9700,
      track_duration: 10000
    })
    await wait(600)
    expect(player.refreshRequests()).toBe(1)
  })
})
