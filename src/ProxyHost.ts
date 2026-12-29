import { ProxyTarget } from 'http-proxy';
import internal, { EventEmitter } from 'stream';
import fetch from 'node-fetch';
import { exec } from 'child_process';
import { promisify } from 'util';
import logger from './Logger';
import DockerManager from './DockerManager';

const execAsync = promisify(exec);
const dockerManager = new DockerManager();

const readinessCheckIntervalMs = 250;
const readinessRequestTimeoutMs = 5000;
const readinessMaxWaitMs = 5 * 60 * 1000;
const defaultCommandTimeoutSeconds = 60;

export default class ProxyHost {
  private domain: string[];
  private containerName: string[];
  private displayName: string[];
  private proxyHost: string;
  private proxyPort: number;
  public proxyUseHttps = false;
  public proxyUseCustomMethod: string | undefined;
  private timeoutSeconds: number;
  public stopOnTimeoutIfCpuUsageBelow = Infinity;
  public commandTimeoutSeconds = defaultCommandTimeoutSeconds;
  private startCommand?: string;
  private stopCommand?: string;
  private isCommandManaged: boolean;

  private activeSockets: Set<internal.Duplex> = new Set();
  private containerEventEmitter: EventEmitter | null = null;
  private containerStatsEventEmitter: EventEmitter | null = null;
  private stopped = false;
  private connectionTimeoutId: NodeJS.Timeout | null = null;
  private containerRunning: boolean | undefined = undefined;
  private containerReadyChecking = false;
  private startingHost = false;
  private stoppingHost = false;

  private cpuAverage = 0;
  private cpuAverageCounter = 0;
  private lastContainerCPUUsage = 0;
  private lastSystemCPUUsage = 0;

  constructor(
    domain: string[],
    containerName: string[],
    displayName: string[],
    proxyHost: string,
    proxyPort: number,
    timeoutSeconds: number,
    startCommand?: string,
    stopCommand?: string,
    isCommandManaged = false
  ) {
    this.domain = domain;
    // containerName is optional for command managed hosts, drop empty entries
    this.containerName = containerName.filter(name => typeof name === 'string' && name.length > 0);
    this.displayName = displayName.filter(name => typeof name === 'string' && name.length > 0);
    this.proxyHost = proxyHost;
    this.proxyPort = proxyPort;
    this.timeoutSeconds = timeoutSeconds;
    this.startCommand = startCommand;
    this.stopCommand = stopCommand;
    this.isCommandManaged = isCommandManaged;

    logger.info({
      host: domain,
      container: this.containerName,
      commandManaged: isCommandManaged,
      proxy: {
        host: proxyHost,
        port: proxyPort
      },
      timeoutSeconds
    }, 'Added proxy host');

    if (this.isCommandManaged || this.containerName.length === 0) {
      // The state of a compose stack is not tracked through docker events,
      // the first request runs the start command (which is expected to be idempotent).
      this.containerRunning = false;
      // Start the idle timer right away, so a stack that was already up when ComposeNursery
      // started (or when the config was reloaded) still goes back to sleep if nobody visits.
      if (this.stopCommand) this.startConnectionTimeout();
      return;
    }

    this.initContainerState().catch(err => {
      logger.error({ container: this.containerName, error: err }, 'Initial docker state check failed, is the container name correct?');
    });

    dockerManager.getContainerEventEmitter(this.containerName).then(eventEmitter => {
      if (this.stopped) {
        eventEmitter.emit('stop-stream');
        return;
      }
      this.containerEventEmitter = eventEmitter;
      eventEmitter.on('update', data => {
        // Newer Docker API versions only send "Action", older ones also send "status"
        const action = data.Action ?? data.status;
        logger.debug({ container: this.containerName, action }, 'Received container event');
        if (action === 'stop') {
          this.stopHost();
        } else if (action === 'start') {
          this.startHost();
        }
      });
    }).catch(err => {
      logger.error({ container: this.containerName, error: err }, 'Subscribing to docker events failed');
    });

    dockerManager.getContainerStatsEventEmitter(this.containerName[0]).then(eventEmitter => {
      if (this.stopped) {
        eventEmitter.emit('stop-stream');
        return;
      }
      this.containerStatsEventEmitter = eventEmitter;
      eventEmitter.on('update', data => {
        const cpuStats = data?.cpu_stats;
        if (!this.containerRunning || !cpuStats?.cpu_usage || !cpuStats.system_cpu_usage) return;

        // online_cpus is set on cgroup v2 hosts, where percpu_usage is no longer reported
        const cpuCount = cpuStats.online_cpus || cpuStats.cpu_usage.percpu_usage?.length || 1;
        this.calculateCPUAverage(
          cpuStats.cpu_usage.total_usage,
          cpuStats.system_cpu_usage,
          cpuCount
        );
      });
    }).catch(err => {
      logger.error({ container: this.containerName[0], error: err }, 'Subscribing to docker stats failed');
    });
  }

  private async initContainerState(): Promise<void> {
    const res = await dockerManager.isContainerRunning(this.containerName[0]);
    if (res) this.resetConnectionTimeout();
    this.containerRunning = res;

    const otherContainers = this.containerName.slice(1);
    const otherContainerStates = await Promise.all(
      otherContainers.map(otherContainerName => dockerManager.isContainerRunning(otherContainerName))
    );
    await Promise.all(otherContainerStates.map(async (otherContainerRunning, i) => {
      if (this.containerRunning === otherContainerRunning) return;
      if (otherContainerRunning) {
        logger.debug({ mainContainer: this.containerName[0], container: otherContainers[i] }, 'Stopping other container because main container isn\'t running');
        await dockerManager.stopContainer(otherContainers[i]);
      } else {
        logger.debug({ mainContainer: this.containerName[0], container: otherContainers[i] }, 'Starting other container because main container is running');
        await dockerManager.startContainer(otherContainers[i]);
      }
    }));

    logger.debug({ container: this.containerName, running: res }, 'Initial docker state check done');
  }

  private async stopHost(): Promise<void> {
    if (this.stoppingHost) return;
    this.stoppingHost = true;

    try {
      let stoppedViaCommand = false;
      if (this.stopCommand) {
        stoppedViaCommand = await this.runCommand(this.stopCommand, 'Stop');
      }

      if (!stoppedViaCommand) {
        await Promise.all(this.containerName.map(async (container) => {
          try {
            if (await dockerManager.isContainerRunning(container)) {
              logger.info({ container }, 'Stopping container');
              await dockerManager.stopContainer(container);
              logger.debug({ container }, 'Stopping container complete');
            }
          } catch (err) {
            logger.error({ container, error: err }, 'Stopping container failed');
          }
        }));
      }
    } finally {
      this.containerRunning = false;
      this.stopConnectionTimeout();
      this.stoppingHost = false;
    }
  }

  private async startHost(): Promise<void> {
    if (this.startingHost) return;
    this.startingHost = true;

    try {
      let startedViaCommand = false;
      if (this.startCommand) {
        startedViaCommand = await this.runCommand(this.startCommand, 'Start');
      }

      if (!startedViaCommand) {
        await Promise.all(this.containerName.map(async (container) => {
          try {
            if (!(await dockerManager.isContainerRunning(container))) {
              logger.info({ container }, 'Starting container');
              await dockerManager.startContainer(container);
              logger.debug({ container }, 'Starting container complete');
            }
          } catch (err) {
            logger.error({ container, error: err }, 'Starting container failed');
          }
        }));
      }

      this.checkContainerReady();
    } finally {
      this.startingHost = false;
    }
  }

  private checkContainerReady() {
    if (this.containerReadyChecking) return;

    this.containerReadyChecking = true;
    const startedAt = Date.now();
    let requestInFlight = false;

    const checkInterval = setInterval(() => {
      if (this.stopped || Date.now() - startedAt > readinessMaxWaitMs) {
        clearInterval(checkInterval);
        this.containerReadyChecking = false;
        if (!this.stopped) {
          logger.error({
            domain: this.domain,
            proxyHost: this.proxyHost,
            proxyPort: this.proxyPort,
            waitedSeconds: readinessMaxWaitMs / 1000
          }, 'Target did not become ready in time, the next request will try again');
        }
        return;
      }

      this.resetConnectionTimeout();
      if (requestInFlight) return;
      requestInFlight = true;

      fetch(`http${this.proxyUseHttps ? 's' : ''}://${this.proxyHost}:${this.proxyPort}`, {
        method: this.proxyUseCustomMethod ?? 'HEAD',
        timeout: readinessRequestTimeoutMs,
        redirect: 'manual'
      }).then(res => {
        logger.debug({
          domain: this.domain,
          proxyHost: this.proxyHost,
          proxyPort: this.proxyPort,
          status: res.status
        }, 'Checked if target is ready');

        if (this.containerReadyChecking
          && (res.status === 200 || (res.status >= 300 && res.status <= 399))) {
          clearInterval(checkInterval);
          this.containerReadyChecking = false;
          this.containerRunning = true;

          logger.info({
            domain: this.domain,
            proxyHost: this.proxyHost,
            proxyPort: this.proxyPort,
            secondsToReady: Math.round((Date.now() - startedAt) / 1000)
          }, 'Target is ready');
        }
      }).catch(err => logger.debug({ error: err }, 'Container readiness check failed'))
        .finally(() => {
          requestInFlight = false;
        });
    }, readinessCheckIntervalMs);
  }

  private startConnectionTimeout(): void {
    this.connectionTimeoutId = setTimeout(() => this.onConnectionTimeout(), this.timeoutSeconds * 1000);
  }

  private resetConnectionTimeout(): void {
    logger.debug({
      domain: this.domain,
      timeoutSeconds: this.timeoutSeconds
    }, 'Resetting connection timeout');
    this.stopConnectionTimeout();
    this.startConnectionTimeout();
    this.resetCPUAverage();
  }

  private onConnectionTimeout(): void {
    if (this.activeSockets.size > 0) {
      logger.debug({
        domain: this.domain,
        activeSocketCount: this.activeSockets.size
      }, 'Reached timeout but there are still active sockets');
      this.resetConnectionTimeout();
      return;
    }
    if (this.cpuAverage > this.stopOnTimeoutIfCpuUsageBelow) {
      logger.debug({
        domain: this.domain,
        container: this.containerName[0],
        cpuUsageAverage: this.cpuAverage
      }, 'Reached timeout but the container cpu usage is above the minimum configured');
      this.resetConnectionTimeout();
      return;
    }

    logger.info({ domain: this.domain, timeoutSeconds: this.timeoutSeconds }, 'Idle timeout reached, stopping');
    this.stopHost();
  }

  private calculateCPUAverage(cpuUsage: number, systemCPUUsage: number, cpuCount: number): void {
    let cpuPercentage = 0;
    const cpuDelta = cpuUsage - this.lastContainerCPUUsage;
    const systemDelta = systemCPUUsage - this.lastSystemCPUUsage;

    if (cpuDelta > 0 && systemDelta > 0) {
      cpuPercentage = (cpuDelta / systemDelta) * cpuCount * 100;

      // using exponential weighted moving average
      const factor = 30; // if 1, then average = current value
      this.cpuAverageCounter += 1;
      this.cpuAverage += (cpuPercentage - this.cpuAverage) / Math.min(this.cpuAverageCounter, factor);
    }

    this.lastContainerCPUUsage = cpuUsage;
    this.lastSystemCPUUsage = systemCPUUsage;
  }

  private resetCPUAverage(): void {
    this.cpuAverage = 0;
    this.cpuAverageCounter = 0;
  }

  private async runCommand(command: string, label: string): Promise<boolean> {
    try {
      const { stdout, stderr } = await execAsync(command, { timeout: this.commandTimeoutSeconds * 1000 });
      logger.info({
        domain: this.domain, label, stdout, stderr
      }, `${label} command executed`);
      return true;
    } catch (error) {
      logger.error({ domain: this.domain, label, error }, `${label} command failed`);
      return false;
    }
  }

  public getHeaders(): { [header: string]: string; } {
    const nameToUse = this.displayName[0] ?? this.containerName[0] ?? this.domain[0];
    return {
      'x-container-nursery-container-name': nameToUse
    };
  }

  public getTarget(): ProxyTarget {
    return {
      protocol: this.proxyUseHttps && this.containerRunning ? 'https:' : 'http:',
      host: this.containerRunning ? this.proxyHost : '127.0.0.1',
      port: this.containerRunning ? this.proxyPort : 8080
    };
  }

  public isRunning(): boolean {
    return !!this.containerRunning;
  }

  public newConnection(): void {
    if (!this.containerRunning) {
      this.startHost();
    } else {
      this.resetConnectionTimeout();
    }
  }

  public newSocketConnection(socket: internal.Duplex): void {
    if (!this.containerRunning) {
      this.startHost();
    } else {
      this.resetConnectionTimeout();
    }

    this.activeSockets.add(socket);
    socket.once('close', () => {
      this.resetConnectionTimeout();
      this.activeSockets.delete(socket);
    });
  }

  public stopConnectionTimeout(): void {
    if (this.connectionTimeoutId) {
      clearTimeout(this.connectionTimeoutId);
      this.connectionTimeoutId = null;
    }
  }

  public stopContainerEventEmitter(): void {
    this.stopped = true;
    [this.containerEventEmitter, this.containerStatsEventEmitter].forEach(eventEmitter => {
      if (!eventEmitter) return;
      eventEmitter.emit('stop-stream');
      eventEmitter.removeAllListeners();
    });
    this.containerEventEmitter = null;
    this.containerStatsEventEmitter = null;
  }
}
