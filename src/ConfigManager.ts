import fs from 'fs';
import path from 'path';
import Chokidar from 'chokidar';
import YAML from 'yaml';
import logger from './Logger';
import EventEmitter from 'events';
import ProxyHost from './ProxyHost';

const defaultProxyListeningPort = 80;
const placeholderServerListeningPort = 8080;

type ProxyHostConfig = {
  domain: string | string[]
  containerName: string | string[]
  displayName: string | string[]
  proxyHost: string
  proxyPort: number
  proxyUseHttps: boolean
  proxyUseCustomMethod: string
  timeoutSeconds: number
  stopOnTimeoutIfCpuUsageBelow?: number
  startCommand?: string
  stopCommand?: string
  commandTimeoutSeconds?: number
}
type ApplicationConfig = {
  proxyListeningPort: number,
  proxyHosts: ProxyHostConfig[]
}

export default class ConfigManager {
  private configFile = 'config/config.yml';
  private proxyHosts: Map<string, ProxyHost>;
  private proxyListeningPort: number | null;
  private eventEmitter: EventEmitter;

  constructor(proxyHosts: Map<string, ProxyHost>) {
    this.proxyHosts = proxyHosts;
    this.proxyListeningPort = null;
    this.eventEmitter = new EventEmitter();
    this.createIfNotExist();
    this.parseConfig();
    this.watch();
  }

  private static parsePort(p: number): number | null {
    if (Number.isInteger(p) && p >= 0 && p <= 49151) {
      return p;
    }

    logger.warn({ portString: p }, 'Parsing proxy listening port failed! Is a valid value used (0-49151)?');
    return null;
  }

  // eslint-disable-next-line no-unused-vars
  public on(event: string, cb: (...args: unknown[]) => void): void {
    this.eventEmitter.on(event, cb);
  }

  public getProxyListeningPort(): number {
    if (this.proxyListeningPort
      && this.proxyListeningPort !== placeholderServerListeningPort) {
      return this.proxyListeningPort;
    }
    if (this.proxyListeningPort === placeholderServerListeningPort) {
      logger.warn({ placeholderServerListeningPort, desiredProxyListeningPort: this.proxyListeningPort }, "Can't use the same port as the internal placeholder server uses");
    }

    if (process.env.CN_PORT) {
      this.proxyListeningPort = ConfigManager.parsePort(parseInt(process.env.CN_PORT, 10));
      if (this.proxyListeningPort
        && this.proxyListeningPort !== placeholderServerListeningPort) {
        return this.proxyListeningPort;
      }
    }

    logger.warn({ port: defaultProxyListeningPort }, 'Using default proxy listening port');
    this.proxyListeningPort = defaultProxyListeningPort;
    return this.proxyListeningPort;
  }

  private createIfNotExist(): void {
    if (!fs.existsSync(this.configFile)) {
      fs.mkdirSync(path.dirname(this.configFile), { recursive: true });
      fs.closeSync(fs.openSync(this.configFile, 'w'));
      logger.error('config.yml is missing, empty config file was created');
    }
  }

  private watch(): void {
    Chokidar.watch(this.configFile).on('change', () => {
      logger.info('Config changed, reloading hosts');
      setTimeout(() => this.parseConfig(), 500);
    });
  }

  private parseConfig(): void {
    let config: ApplicationConfig;
    try {
      const fileContent = fs.readFileSync(this.configFile, 'utf-8');
      config = YAML.parse(fileContent);
    } catch (err) {
      // Keep running with the previous hosts, an invalid edit should not take everything down
      logger.error({ error: err }, 'Config could not be read or parsed, keeping the previous config');
      return;
    }

    if (!config || !Array.isArray(config.proxyHosts)) {
      logger.error({ invalidProperty: 'proxyHosts' }, 'Config is invalid, missing property');
    } else {
      this.loadProxyHosts(config.proxyHosts);
      if (config.proxyListeningPort) {
        const prevPort = this.proxyListeningPort;
        this.proxyListeningPort = ConfigManager.parsePort(config.proxyListeningPort);
        if (prevPort !== null && prevPort !== this.proxyListeningPort) {
          this.eventEmitter.emit('port-update');
        }
      }
    }
  }

  private loadProxyHosts(proxyHosts: ProxyHostConfig[]): void {
    logger.info('(Re)loading hosts, clearing all existing hosts first');
    this.clearOldProxyHosts();
    proxyHosts.forEach(proxyHostConfig => {
      const problem = ConfigManager.validateProxyHost(proxyHostConfig);
      if (problem) {
        logger.error({ proxyHost: proxyHostConfig, problem }, 'Config contains invalid proxyHost object, skipping it');
      } else {
        const proxyHost = new ProxyHost(
          proxyHostConfig.domain instanceof Array
            ? proxyHostConfig.domain
            : [proxyHostConfig.domain],
          proxyHostConfig.containerName instanceof Array
            ? proxyHostConfig.containerName
            : [proxyHostConfig.containerName],
          proxyHostConfig.displayName instanceof Array
            ? proxyHostConfig.displayName
            : [proxyHostConfig.displayName],
          proxyHostConfig.proxyHost,
          proxyHostConfig.proxyPort,
          proxyHostConfig.timeoutSeconds,
          proxyHostConfig.startCommand,
          proxyHostConfig.stopCommand,
          !!(proxyHostConfig.startCommand && proxyHostConfig.stopCommand)
        );

        if (proxyHostConfig.proxyUseHttps) {
          proxyHost.proxyUseHttps = proxyHostConfig.proxyUseHttps;
        }

        if (proxyHostConfig.proxyUseCustomMethod) {
          proxyHost.proxyUseCustomMethod = proxyHostConfig.proxyUseCustomMethod;
        }

        if (proxyHostConfig.commandTimeoutSeconds) {
          proxyHost.commandTimeoutSeconds = proxyHostConfig.commandTimeoutSeconds;
        }

        if (proxyHostConfig.stopOnTimeoutIfCpuUsageBelow) {
          proxyHost.stopOnTimeoutIfCpuUsageBelow = proxyHostConfig.stopOnTimeoutIfCpuUsageBelow as number;
        }

        if (proxyHostConfig.domain instanceof Array) {
          proxyHostConfig.domain.forEach(domain => {
            this.proxyHosts.set(
              domain,
              proxyHost
            );
          });
        } else {
          this.proxyHosts.set(
            proxyHostConfig.domain as string,
            proxyHost
          );
        }
      }
    });
  }

  private clearOldProxyHosts(): void {
    this.proxyHosts.forEach(proxyHost => {
      proxyHost.stopConnectionTimeout();
      proxyHost.stopContainerEventEmitter();
    });
    this.proxyHosts.clear();
  }

  // Returns a description of the problem, or null when the proxyHost entry is valid
  private static validateProxyHost(proxyHostConfig: Record<string, unknown>): string | null {
    if (!proxyHostConfig || typeof proxyHostConfig !== 'object') return 'entry is not an object';
    if (!proxyHostConfig.domain) return 'domain is missing';
    if (!proxyHostConfig.containerName && (!proxyHostConfig.startCommand || !proxyHostConfig.stopCommand)) {
      return 'set containerName, or both startCommand and stopCommand';
    }
    if (!proxyHostConfig.proxyHost) return 'proxyHost is missing';
    if (!Number.isInteger(proxyHostConfig.proxyPort)) return 'proxyPort is missing or not a number';
    if (typeof proxyHostConfig.timeoutSeconds !== 'number' || proxyHostConfig.timeoutSeconds <= 0) {
      return 'timeoutSeconds is missing or not a positive number';
    }

    return null;
  }
}
