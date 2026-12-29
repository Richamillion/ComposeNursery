import EventEmitter from 'events';
import Docker from 'dockerode';
import logger from './Logger';

type DestroyableStream = NodeJS.ReadableStream & { destroy?: () => void };

export default class DockerManager {
  private docker: Docker;

  constructor() {
    // With no options dockerode reads DOCKER_HOST (and DOCKER_TLS_VERIFY / DOCKER_CERT_PATH),
    // so a docker socket proxy such as tcp://docker-socket-proxy:2375 works.
    // Without DOCKER_HOST it falls back to /var/run/docker.sock.
    this.docker = new Docker();
  }

  private findContainerByName(name: string): Docker.Container {
    return this.docker.getContainer(name);
  }

  public async isContainerRunning(name: string): Promise<boolean> {
    return (await this.findContainerByName(name).inspect()).State.Running;
  }

  public async startContainer(name: string): Promise<void> {
    return this.findContainerByName(name).start();
  }

  public async stopContainer(name: string): Promise<void> {
    return this.findContainerByName(name).stop();
  }

  private static streamToEventEmitter(stream: DestroyableStream, label: string): EventEmitter {
    const eventEmitter = new EventEmitter();
    let buffer = '';

    stream.on('data', (chunk: Buffer) => {
      // Docker sends one JSON object per line, but a chunk can hold several lines or part of one.
      buffer += chunk.toString('utf-8');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      lines.forEach(line => {
        if (!line.trim()) return;
        try {
          eventEmitter.emit('update', JSON.parse(line));
        } catch (err) {
          logger.error({ error: err, label }, 'JSON parsing of Docker stream failed');
        }
      });
    });

    stream.on('error', (err: Error) => {
      logger.warn({ error: err, label }, 'Docker stream error');
    });

    eventEmitter.on('stop-stream', () => {
      stream.removeAllListeners('data');
      if (typeof stream.destroy === 'function') stream.destroy();
    });

    return eventEmitter;
  }

  public async getContainerEventEmitter(names: string[]): Promise<EventEmitter> {
    const readableStream = await this.docker.getEvents({
      filters: {
        type: ['container'],
        container: names
      }
    });

    return DockerManager.streamToEventEmitter(readableStream, 'events');
  }

  public async getContainerStatsEventEmitter(name: string): Promise<EventEmitter> {
    const statsStream = await this.findContainerByName(name)
      .stats({ stream: true }) as unknown as DestroyableStream;

    return DockerManager.streamToEventEmitter(statsStream, 'stats');
  }
}
