import {
  Client,
  DeskThingToDeviceCore,
  ClientManifest,
  ProviderCapabilities,
  ConnectionState,
  ClientIdentifier,
  PlatformIDs
} from '@deskthing/types'
import {
  PlatformEvents,
  PlatformInterface,
  PlatformStatus,
  PlatformEvent,
  PlatformConnectionOptions
} from '@shared/interfaces/platformInterface'
import EventEmitter from 'node:events'
import { ADBService } from './adbService'
import { ADBDeviceState } from '@shared/stores/adbServiceClass'
import { getClientManifest } from '@server/services/client/clientService'
import { storeProvider } from '@server/stores/storeProvider'
import logger from '@server/utils/logger'
import { PlatformIPC } from '@shared/types/ipc/ipcPlatform'
import { app } from 'electron'
import { join } from 'node:path'
import { readFile, writeFile } from 'node:fs/promises'
import { progressBus } from '@server/services/events/progressBus'
import { ProgressChannel, SCRIPT_IDs } from '@shared/types'
import { handleError } from '@server/utils/errorHandler'
import { ClientIdentificationService } from '@server/services/clients/clientIdentificationService'

export class ADBPlatform extends EventEmitter<PlatformEvents> implements PlatformInterface {
  private adbService: ADBService
  private isActive: boolean = false
  private startTime: number = 0
  private clients: Client[] = []
  private initialized: boolean = false
  private intervalId: NodeJS.Timeout | null = null
  private adbPort: number = 8891
  private lastRecoveryAttempt: number = 0
  private autoConfiguring: Set<string> = new Set()

  public readonly id: PlatformIDs = PlatformIDs.ADB
  public readonly name: string = 'ADB'

  readonly identifier: Omit<ClientIdentifier, 'id' | 'active'> = {
    providerId: PlatformIDs.ADB,
    capabilities: [ProviderCapabilities.CONFIGURE, ProviderCapabilities.PING],
    connectionState: ConnectionState.Established
  }

  constructor() {
    super()
    this.adbService = new ADBService()
  }

  fetchClients = async (): Promise<Client[]> => {
    this.refreshClients()
    return this.clients
  }

  private getInternalId(clientId: string): string | undefined {
    // Early quick lookup if the client hasn't been changed or taken
    if (this.clients[clientId]) {
      return clientId
    }

    const client = this.clients.find(
      (c) => c.clientId === clientId || c.identifiers[this.id]?.id === clientId
    )
    return client?.identifiers[this.id]?.id
  }

  public handlePlatformEvent = async <T extends PlatformIPC>(data: T): Promise<T['data']> => {
    if (data.platform !== PlatformIDs.ADB) return undefined

    switch (data.type) {
      case 'get':
        switch (data.request) {
          case 'manifest': {
            const manifest = await this.adbService.getDeviceManifest(data.adbId)
            return manifest
          }
          case 'devices': {
            return this.clients
          }
          default:
            break
        }
        break
      case 'set': {
        switch (data.request) {
          case 'manifest': {
            const update = progressBus.start(
              ProgressChannel.PLATFORM_CHANNEL,
              `ADB: Starting ${data.type}:${data.request}`,
              `Handling ${data.request}`
            )
            await this.updateClientManifest(data.manifest)
            update('Completed Successfully', 100)
            break
          }
          case 'supervisor': {
            progressBus.startOperation(
              ProgressChannel.PLATFORM_CHANNEL,
              'Setting Supervisor',
              'Initializing Supervisor Request',
              [
                {
                  channel: ProgressChannel.ST_ADB_SUPERVISOR,
                  weight: 75
                },
                {
                  channel: ProgressChannel.REFRESH_DEVICES,
                  weight: 25
                }
              ]
            )
            await this.adbService.toggleSupervisorService(data.adbId, data.service, data.state)
            progressBus.update(ProgressChannel.PLATFORM_CHANNEL, 'Refreshing Client')
            await this.refreshClient(data.adbId, true)
            progressBus.complete(ProgressChannel.PLATFORM_CHANNEL, 'Completed Successfully')
            return true
          }
          case 'brightness': {
            progressBus.startOperation(
              ProgressChannel.PLATFORM_CHANNEL,
              'Setting Brightness',
              'Initializing Brightness Request',
              [
                {
                  channel: ProgressChannel.ADB,
                  weight: 50
                },
                {
                  channel: ProgressChannel.REFRESH_DEVICES,
                  weight: 50
                }
              ]
            )
            await this.adbService.setBrightness(data.adbId, data.brightness)
            await this.refreshClient(data.adbId, true)
            progressBus.complete(ProgressChannel.PLATFORM_CHANNEL, 'Completed Successfully')
            return true
          }
          default:
            break
        }
        break
      }
      case 'push':
        {
          switch (data.request) {
            case 'staged':
              progressBus.startOperation(
                ProgressChannel.PLATFORM_CHANNEL,
                'Push Staged Client',
                'Initializing push',
                [
                  {
                    channel: ProgressChannel.CONFIGURE_DEVICE,
                    weight: 100
                  }
                ]
              )
              try {
                await this.pushStagedClient(data.adbId, this.adbPort)
                progressBus.complete(ProgressChannel.PLATFORM_CHANNEL, 'Push complete')
              } catch (error) {
                progressBus.error(
                  ProgressChannel.PLATFORM_CHANNEL,
                  'Error pushing staged client',
                  handleError(error),
                  'ADB Error'
                )
              }
              return
            case 'script': {
              progressBus.startOperation(
                ProgressChannel.PLATFORM_CHANNEL,
                'Running Script',
                `Running ${data.scriptId}`,
                [
                  {
                    channel: ProgressChannel.PUSH_SCRIPT,
                    weight: 100
                  }
                ]
              )
              try {
                const result = await this.adbService.runScript(data.scriptId, {
                  deviceId: data.adbId,
                  force: data.force
                })
                progressBus.complete(
                  ProgressChannel.PLATFORM_CHANNEL,
                  `Script complete. Result: ${result}`
                )
                return result
              } catch (error) {
                progressBus.error(
                  ProgressChannel.PLATFORM_CHANNEL,
                  'Error running script',
                  handleError(error),
                  'Script Error'
                )
              }
            }
          }
        }
        break
      case 'refresh': {
        progressBus.startOperation(
          ProgressChannel.PLATFORM_CHANNEL,
          'Refreshing Devices',
          'Initializing refresh',
          [
            {
              channel: ProgressChannel.ST_ADB_REFRESH,
              weight: 100
            }
          ]
        )
        await this.refreshDevices()
        const clients = await this.getClients()
        progressBus.complete(ProgressChannel.PLATFORM_CHANNEL, 'Refresh complete')
        return clients
      }
      case 'run': {
        progressBus.startOperation(
          ProgressChannel.PLATFORM_CHANNEL,
          'Running ADB command',
          `Running ${data.command}`,
          [
            {
              channel: ProgressChannel.ADB,
              weight: 100
            }
          ]
        )

        const response = await this.adbService.sendCommand(data.command, data.adbId)

        progressBus.complete(
          ProgressChannel.PLATFORM_CHANNEL,
          `Got response ${response.substring(0, 15)}...`,
          'Successfully Ran Command'
        )
        return response
      }

      case 'configure': {
        progressBus.startOperation(
          ProgressChannel.PLATFORM_CHANNEL,
          `Configuring Device`,
          `Configuring ${data.adbId || 'unknown device'}`,
          [
            {
              channel: ProgressChannel.CONFIGURE_DEVICE,
              weight: 75
            },
            {
              channel: ProgressChannel.PUSH_SCRIPT,
              weight: 25
            }
          ]
        )

        try {
          await this.adbService.runScript(SCRIPT_IDs.RESTART, {
            deviceId: data.adbId,
            reboot: false
          })
          await this.adbService.configureDevice(data.adbId, this.adbPort)

          progressBus.complete(ProgressChannel.PLATFORM_CHANNEL, 'Completed Operation')
          return true
        } catch (error) {
          progressBus.error(
            ProgressChannel.PLATFORM_CHANNEL,
            'Error configuring device',
            handleError(error)
          )
          return false
        }
      }
    }

    return undefined
  }

  private async updateClientManifest(manifest: Partial<ClientManifest>): Promise<void> {
    const userDataPath = app.getPath('userData')
    const manifestPath = join(userDataPath, 'webapp', 'manifest.json')

    try {
      const existingManifest = await readFile(manifestPath, 'utf8')
      const parsedManifest = JSON.parse(existingManifest)
      const updatedManifest = { ...parsedManifest, ...manifest }
      await writeFile(manifestPath, JSON.stringify(updatedManifest), 'utf8')
    } catch (error) {
      logger.error('Error updating client manifest:', {
        function: 'updateClientManifest',
        source: 'adbPlatform',
        error: error as Error
      })
    }
  }

  async start(options: PlatformConnectionOptions): Promise<void> {
    if (this.isActive) return
    this.adbPort = options.port ?? this.adbPort
    this.isActive = true
    this.startTime = Date.now()
    await this.refreshDevices()

    if (!this.initialized) {
      await this.initialize()
    }
  }

  private async initialize(): Promise<void> {
    const settingStore = await storeProvider.getStore('settingsStore')
    const autoDetectADB = await settingStore.getSetting('adb_autoDetect')

    this.restartInterval(autoDetectADB)

    settingStore.on('adb_autoDetect', (autoDetect) => {
      this.restartInterval(autoDetect)
    })
  }

  private restartInterval(autoDetect?: boolean): void {
    if (this.intervalId) {
      clearInterval(this.intervalId)
    }

    logger.debug(`Auto detect is ${autoDetect}`, {
      domain: 'adbPlatform',
      function: 'restartInterval'
    })

    if (!autoDetect) {
      this.intervalId = null
      return
    }

    this.intervalId = setInterval(async () => {
      const deviceStates = await this.adbService.getDeviceStates()
      const devices = deviceStates
        .filter((device) => device.state === 'device')
        .map((device) => device.id)

      logger.debug(`Autodetected Devices: ${devices}`, {
        domain: 'adbPlatform',
        function: 'restartInterval'
      })

      // A device that is attached but wedged (offline / unauthorized) is worth a recovery
      // attempt - it is invisible to the list above and would otherwise look unplugged
      const unusable = deviceStates.filter((device) => device.state !== 'device')
      if (unusable.length > 0) {
        await this.recoverUnusableDevices(unusable)
      }

      // Refresh whenever the set of devices changed in *either* direction - a device that
      // dropped and came back keeps the count identical but still needs its tunnel back
      const knownIds = this.clients
        .map((client) => client.identifiers[this.id]?.id)
        .filter((id): id is string => !!id)

      const hasChanged =
        devices.length !== knownIds.length ||
        devices.some((device) => !knownIds.includes(device)) ||
        knownIds.some((known) => !devices.includes(known))

      if (hasChanged) {
        logger.debug(`Device list changed. Known: [${knownIds}] Detected: [${devices}]`, {
          domain: 'adbPlatform',
          function: 'restartInterval'
        })
        await this.refreshDevices()
      }
    }, 30000)
  }

  /**
   * Best-effort recovery for devices ADB can see but not talk to. Rate limited because
   * a truly wedged adbd only comes back with a physical power cycle and we do not want
   * to spam the daemon every 30 seconds.
   */
  private async recoverUnusableDevices(devices: ADBDeviceState[]): Promise<void> {
    const now = Date.now()
    if (now - this.lastRecoveryAttempt < 60000) return
    this.lastRecoveryAttempt = now

    logger.warn(
      `Attempting to recover unusable device(s): ${devices
        .map((device) => `${device.id} (${device.state})`)
        .join(', ')}. If this persists the device needs a power cycle.`,
      {
        domain: 'adbPlatform',
        function: 'recoverUnusableDevices'
      }
    )

    try {
      await this.adbService.reconnectOffline()
    } catch (error) {
      logger.warn(`Failed to reconnect offline devices: ${handleError(error)}`, {
        domain: 'adbPlatform',
        function: 'recoverUnusableDevices'
      })
    }
  }

  private async refreshDevices(): Promise<void> {
    try {
      progressBus.startOperation(
        ProgressChannel.ST_ADB_REFRESH,
        'Refreshing Devices',
        'Initializing refresh',
        [
          {
            channel: ProgressChannel.REFRESH_DEVICES,
            weight: 75
          },
          {
            channel: ProgressChannel.BLANK,
            weight: 25
          }
        ]
      )
      const update = progressBus.start(ProgressChannel.BLANK, 'Refresh Devices', 'getting devices')

      const adbDevices = await this.adbService.getDevices()
      update(`Found ${adbDevices.length} devices`, 30)

      update('Cleaning up old devices', 60)

      // Mark clients not found in ADB as disconnected
      this.clients.forEach((client) => {
        if (!adbDevices.includes(client.identifiers[this.id]?.id || '')) {
          this.emit(PlatformEvent.CLIENT_DISCONNECTED, client)
        }
      })

      // Open the ports one at a time. This runs for every device and not just the ones
      // that are new to us - `adb reverse` is idempotent and a device that dropped and
      // came back has lost its tunnel while still being a known client
      for (const adbId of adbDevices) {
        logger.debug(`Opening port for ${adbId}`)
        try {
          await this.adbService.openPort(adbId, this.adbPort)
        } catch (error) {
          // One device failing its tunnel must not abort the refresh of the others
          logger.warn(`Failed to open port for ${adbId}: ${handleError(error)}`, {
            function: 'refreshDevices',
            source: 'adbPlatform'
          })
        }
      }

      const progressMultiplier = 1 / (adbDevices.length || 1)

      for (const adbDevice of adbDevices) {
        await this.refreshClient(adbDevice, false, false, progressMultiplier)
      }

      // ensure the local list of clients is up to date
      this.clients = this.clients.filter((client) => {
        return adbDevices.find((adb) => adb === client.identifiers[this.id]?.id)
      })

      this.emit(PlatformEvent.CLIENT_LIST, this.clients)
      progressBus.complete(ProgressChannel.ST_ADB_REFRESH, 'Refresh complete')
    } catch (error) {
      progressBus.error(ProgressChannel.ST_ADB_REFRESH, 'Refresh failed', 'Refresh failed')
      logger.error(`Failed to refresh devices`, {
        error: error as Error,
        function: 'refreshDevices',
        source: 'adbPlatform'
      })
    }
  }

  async refreshClient(
    adbId: string,
    forceRefresh = false,
    notify = true,
    progressMultiplier = 1
  ): Promise<Client | undefined> {
    const existingClient = this.clients.find((client) => client.identifiers[this.id]?.id === adbId)

    progressBus.start(ProgressChannel.REFRESH_DEVICES, `Refreshing ${adbId}`, `Refreshing ${adbId}`)

    let totalProgress = 0
    const update = (message: string, progress: number): void => {
      const progressDelta = progress - totalProgress
      const updatedProgress = progressDelta * progressMultiplier
      totalProgress = progress
      progressBus.incrementProgress(ProgressChannel.REFRESH_DEVICES, message, updatedProgress)
    }

    try {
      update('Getting device version', 25)
      const deviceVersion = await this.adbService.getDeviceVersion(adbId)

      if (deviceVersion === '0.0.0') {
        // '0.0.0' is returned both when the file is genuinely missing and when the command
        // could not run at all, so probe before blaming the device's OS image
        const reachable = await this.adbService.isDeviceReachable(adbId)

        if (reachable) {
          logger.warn(
            `Device ${adbId} answers ADB but has no readable /etc/superbird/version. It is half-booted (wrong USB identity, no client running) - a power cycle of the device is required.`,
            {
              function: 'refreshClient',
              source: 'adbPlatform'
            }
          )
        } else {
          logger.warn(
            `Device ${adbId} was listed by ADB but stopped responding mid-refresh. The device has most likely dropped off the USB bus - check the Windows Kernel-PnP log for a surprise removal. No amount of retrying will bring it back; it needs power cycling.`,
            {
              function: 'refreshClient',
              source: 'adbPlatform'
            }
          )
        }
      }
      update('Getting device usid', 35)
      const usid = await this.adbService.getDeviceUSID(adbId)
      update('Getting device macBt', 45)
      const macBt = await this.adbService.getDeviceMacBT(adbId)
      update('Getting device brightness', 55)
      const brightness = await this.adbService.getDeviceBrightness(adbId)
      update('Getting device services', 65)
      const services = await this.adbService.getSupervisorStatus(adbId)

      const transformedServices: Record<string, boolean> = Object.entries(services).reduce(
        (acc, [key, val]) => {
          return {
            ...acc,
            [key]: val === 'RUNNING'
          }
        },
        {}
      )

      if (existingClient && !forceRefresh) {
        // Updates the existing client
        const updates: Client = {
          ...existingClient,
          connected: false,
          connectionState: ConnectionState.Established,
          timestamp: Date.now(),
          meta: {
            [this.id]: {
              adbId: adbId,
              device_version: deviceVersion,
              usid,
              offline: false,
              brightness: brightness,
              mac_bt: macBt,
              services: transformedServices
            }
          },
          identifiers: {
            [this.id]: {
              id: adbId,
              active: true,
              providerId: this.id,
              capabilities: this.identifier.capabilities,
              connectionState: ConnectionState.Established
            }
          }
        }

        if (!existingClient.manifest) {
          try {
            update(`Getting manifest for ${adbId}`, 70)
            const manifest = await this.adbService.getDeviceManifest(adbId)

            updates.manifest = manifest || undefined
          } catch (error) {
            logger.warn(`Failed to get manifest for device ${adbId}`, {
              error: error as Error,
              function: 'refreshDevices',
              source: 'adbPlatform'
            })
            // Continue without manifest updates if device is unreachable
          }
        }

        // This will eventually update this platform for the global client changes to take affect
        if (notify) {
          this.emit(PlatformEvent.CLIENT_UPDATED, updates)
        }
        update(`Finished updating ${adbId}`, 100)
        return updates
      } else {
        // first remove the client if it exists (i.e. if it is a forced refresh)
        this.clients = this.clients.filter((client) => client.identifiers[this.id]?.id !== adbId)
        const newClient: Client = {
          clientId: adbId,
          connectionState: ConnectionState.Established, // not actually connected
          identifiers: {
            [this.id]: {
              id: adbId,
              active: true,
              providerId: this.id,
              capabilities: this.identifier.capabilities,
              connectionState: ConnectionState.Established
            }
          },
          meta: {
            [this.id]: {
              adbId: adbId,
              device_version: deviceVersion,
              usid,
              offline: false,
              brightness: brightness,
              mac_bt: macBt,
              services: transformedServices
            }
          },
          connected: false,
          timestamp: Date.now()
        }

        try {
          update(`Getting manifest for ${adbId}`, 70)
          const manifest = await this.adbService.getDeviceManifest(adbId)

          if (manifest) {
            newClient.manifest = manifest
          }
        } catch (error) {
          update(`Failed to get manifest for device ${adbId}`, 70)
          logger.warn(`Failed to get manifest for device ${adbId}`, {
            error: error as Error,
            function: 'refreshDevices',
            source: 'adbPlatform'
          })
        }

        this.clients.push(newClient)
        if (notify) {
          this.emit(PlatformEvent.CLIENT_CONNECTED, newClient)
        }
        update(`Finished updating ${adbId}`, 100)
        this.maybeAutoConfigure(adbId, newClient.manifest).catch((error) =>
          logger.warn(`Auto-config failed for ${adbId}: ${handleError(error)}`, {
            function: 'refreshClient',
            source: 'adbPlatform'
          })
        )
        return newClient
      }
    } catch (error) {
      logger.error(`Error refreshing devices: ${error}`, {
        function: 'refreshDevices',
        source: 'adbPlatform'
      })
      update(`Error updating ${adbId}. ${handleError(error)}`, 100)
      return
    }
  }
  private pushStagedClient(clientId: string, port: number): Promise<void> {
    return this.adbService.configureDevice(clientId, port, true)
  }

  /**
   * Backs the `adb_autoConfig` setting. When enabled, a device that registers with a
   * client version other than the staged one is brought up to date automatically.
   * Disabled by default - with it off this is a no-op.
   */
  private async maybeAutoConfigure(adbId: string, deviceManifest?: ClientManifest): Promise<void> {
    if (this.autoConfiguring.has(adbId)) return

    const settingStore = await storeProvider.getStore('settingsStore')
    const autoConfig = await settingStore.getSetting('adb_autoConfig')
    if (!autoConfig) return

    const stagedManifest = await getClientManifest()
    if (!stagedManifest) return

    if (deviceManifest?.version === stagedManifest.version) return

    this.autoConfiguring.add(adbId)
    try {
      logger.info(
        `Auto-config: updating ${adbId} from client ${deviceManifest?.version ?? 'unknown'} to ${stagedManifest.version}`,
        {
          function: 'maybeAutoConfigure',
          source: 'adbPlatform'
        }
      )
      await this.adbService.configureDevice(adbId, this.adbPort)
    } catch (error) {
      logger.warn(`Auto-config for ${adbId} failed: ${handleError(error)}`, {
        function: 'maybeAutoConfigure',
        source: 'adbPlatform'
      })
    } finally {
      this.autoConfiguring.delete(adbId)
    }
  }

  async stop(): Promise<void> {
    if (!this.isActive) return
    this.isActive = false
    this.clients = []
  }

  isRunning(): boolean {
    return this.isActive
  }

  getClients(): Client[] {
    return this.clients
  }

  getClientById(clientId: string): Client | undefined {
    const internalId = this.getInternalId(clientId)
    return this.clients.find((client) => client.identifiers[this.id]?.id === internalId)
  }

  public async updateClient(
    clientId: string,
    newClient: Partial<Client>,
    notify = true
  ): Promise<Client | undefined> {
    try {
      const internalId = this.getInternalId(clientId)
      const index = this.clients.findIndex(
        (client) => client.identifiers[this.id]?.id === internalId
      )
      if (index === -1) {
        console.error(`Unable to find the client for id ${clientId}`)
        return undefined
      }

      const client = this.clients[index]
      // a deeper merge of clients ensuring no important data is lost
      const updatedClient = ClientIdentificationService.mergeClients(client, newClient as Client)

      this.clients[index] = updatedClient
      if (notify) this.emit(PlatformEvent.CLIENT_UPDATED, updatedClient)
      return updatedClient
    } catch (error) {
      console.error('Error updating client:', error)
      this.emit(
        PlatformEvent.ERROR,
        error instanceof Error
          ? error
          : new Error('Unknown error occurred updating client: ' + handleError(error), {
              cause: error
            })
      )
    }
    return undefined
  }

  async refreshClients(progressMultiplier: number = 1): Promise<boolean> {
    progressBus.startOperation(
      ProgressChannel.REFRESH_CLIENTS,
      'Refreshing ADB',
      'Refreshing ADB',
      [
        {
          channel: ProgressChannel.ST_ADB_REFRESH,
          weight: 100 * progressMultiplier
        },
        {
          channel: ProgressChannel.BLANK, // this is to set the transform on the sub operations
          weight: 100 * (1 - progressMultiplier)
        }
      ]
    )

    await this.refreshDevices()
    progressBus.complete(ProgressChannel.ST_ADB_REFRESH, 'Refreshed ADB Devices')
    progressBus.update(ProgressChannel.REFRESH_CLIENTS, 'Refreshed Devices')
    return true
  }

  async sendData(
    clientId: string,
    _data: DeskThingToDeviceCore & { app?: string }
  ): Promise<boolean> {
    const internalId = this.getInternalId(clientId)
    logger.warn('Unable to send data via ADB! Failed.')
    if (!internalId) return false
    return false
  }

  async broadcastData(_data: DeskThingToDeviceCore & { app?: string }): Promise<void> {
    return
  }

  getStatus(): PlatformStatus {
    return {
      isActive: this.isActive,
      clients: this.clients,
      uptime: this.isActive ? Date.now() - this.startTime : 0
    }
  }
}
