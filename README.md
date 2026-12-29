# Compose Nursery
<p align="center"><img src="logo512.png" height="250"></p>

Compose Nursery is an HTTP reverse proxy that puts Docker containers and Compose stacks to sleep when nobody is using them and wakes them up on the next request. It is a fork of [ContainerNursery](https://github.com/ItsEcholot/ContainerNursery) that adds start and stop commands, so a whole `docker compose` stack can sleep and wake as one.

## How it works

1. A request comes in for a domain from `config.yml` (usually forwarded by your main reverse proxy, such as Nginx Proxy Manager, Traefik or Caddy, which has to pass the original `Host` header through).
2. If the app is asleep, Compose Nursery starts it (by container name, or by running `startCommand`) and shows a "Waking up..." page that reloads by itself once the app answers.
3. While the app is awake, requests are proxied straight through.
4. After `timeoutSeconds` with no requests, no open WebSocket connections and (optionally) low CPU use, the app is stopped again (by container name, or by running `stopCommand`).

## Running it

The image is `richamillion/composenursery` on Docker Hub (also `ghcr.io/richamillion/composenursery`), for amd64 and arm64. `latest` is always a tested version; each version also has its own tag, such as `2026.12.29.12`.

### docker run

```bash
docker run -d --name composenursery \
  -p 80:80 \
  -v /path/to/config:/app/config \
  -v /path/to/immich:/app/immich \
  -v /var/run/docker.sock:/var/run/docker.sock \
  richamillion/composenursery
```

On the first start an empty `config.yml` is created in the config folder. Copy [config/config.yml.example](config/config.yml.example) as a starting point. Changes to `config.yml` are picked up without a restart.

### docker compose with a socket proxy (recommended)

Mounting the Docker socket gives full control of the host. A socket proxy such as [docker-socket-proxy](https://github.com/Tecnativa/docker-socket-proxy) limits what Compose Nursery can do. Set `DOCKER_HOST` and leave the socket mount out:

```yaml
services:
  composenursery:
    image: richamillion/composenursery:latest
    restart: unless-stopped
    ports:
      - "80:80"
    environment:
      DOCKER_HOST: tcp://docker-socket-proxy:2375
    volumes:
      - /path/to/config:/app/config
      - /path/to/immich:/app/immich
    depends_on:
      - docker-socket-proxy

  docker-socket-proxy:
    image: tecnativa/docker-socket-proxy
    restart: unless-stopped
    environment:
      CONTAINERS: 1   # inspect, stats
      EVENTS: 1       # container start/stop events
      POST: 1         # start and stop containers
      # docker compose up/down also needs these:
      IMAGES: 1
      NETWORKS: 1
      VOLUMES: 1
      INFO: 1
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
```

If you only use `containerName` entries, `CONTAINERS`, `EVENTS` and `POST` are enough.

## Compose stacks

`startCommand` and `stopCommand` run inside the Compose Nursery container, which has the Docker CLI and the compose plugin installed. The compose file has to be mounted into the container:

```yaml
startCommand: "docker compose -f /app/immich/docker-compose.yml -p immich up -d"
stopCommand: "docker compose -f /app/immich/docker-compose.yml -p immich down"
```

Two things to watch for:

- **Relative paths.** Docker Compose resolves `./data` and `.env` relative to the compose file's path inside the Compose Nursery container, then asks the host's Docker to mount that path. If the stack uses relative paths, mount its folder at the same path inside the container as on the host (for example `-v /opt/stacks/immich:/opt/stacks/immich`) and point `-f` at that path, or use absolute host paths in the compose file.
- **Project name.** Use the same `-p` project name the stack already runs under, or Compose creates a second copy.

`down` removes the stack's containers and networks; `stop` and `up -d` keep them. Both work.

Compose stacks are not tracked through Docker events, so the first request after Compose Nursery starts always runs `startCommand`. That is safe because `up -d` does nothing for a running stack.

## Configuration

A minimal `config.yml` with one container that sleeps after an hour:

```yaml
proxyListeningPort: 80
proxyHosts:
  - domain: calibre.example.com
    containerName: calibre
    proxyHost: 192.168.1.11      # or the container name on a shared Docker network
    proxyPort: 8081
    timeoutSeconds: 3600
```

Point your main reverse proxy at Compose Nursery for that domain, keeping the original `Host` header. [config/config.yml.example](config/config.yml.example) has a compose-stack example too.

`config.yml` has a `proxyListeningPort` (default 80, can't be 8080, which the placeholder page uses) and a list of `proxyHosts`:

| Option | Required | Description |
| --- | --- | --- |
| `domain` | yes | Host name, or a list of host names, that this entry answers. |
| `containerName` | yes, unless both commands are set | Container name, or a list. The first one is the main container whose state and CPU use are watched, the others are started and stopped with it. |
| `startCommand` / `stopCommand` | yes, unless `containerName` is set | Shell commands that start and stop the app, usually `docker compose ... up -d` and `... down`. If a command fails, the containers in `containerName` are used as a fallback. |
| `commandTimeoutSeconds` | no | How long a start or stop command may run before it counts as failed. Default 60. Raise it if `up -d` has to pull images. |
| `proxyHost` / `proxyPort` | yes | Where the app listens once it is awake (an IP, or a container name on a shared network). |
| `timeoutSeconds` | yes | Idle time before the app is stopped. |
| `displayName` | no | Name shown on the "Waking up..." page. Defaults to the container name. |
| `proxyUseHttps` | no | Talk to the app over HTTPS (certificates are not checked). |
| `proxyUseCustomMethod` | no | HTTP method used to check that the app is ready (default `HEAD`). Use `GET` for apps that reject `HEAD`. |
| `stopOnTimeoutIfCpuUsageBelow` | no | Keep the app awake while the main container's average CPU use is above this percentage. Only works for `containerName` entries without start/stop commands. |

### Environment variables

| Variable | Description |
| --- | --- |
| `DOCKER_HOST` | Docker endpoint, for example `tcp://docker-socket-proxy:2375`. Defaults to `/var/run/docker.sock`. |
| `CN_PORT` | Listening port, used when `config.yml` doesn't set `proxyListeningPort`. |
| `CN_LOG_LEVEL` | `trace`, `debug`, `info` (default), `warn` or `error`. |
| `CN_LOG_JSON` | Set to `true` for JSON logs instead of the coloured format. |

## Development

```bash
npm ci
npm run watch   # runs src/index.ts with ts-node and restarts on changes
npm run lint
npm run build
```

## License

Copyright (C) 2026 [Richamillion](https://github.com/Richamillion). Licensed under the [GNU General Public License v3.0](LICENSE): you can use, share and change it, as long as you keep this credit and share your changes under the same license.

Compose Nursery is based on [ContainerNursery](https://github.com/ItsEcholot/ContainerNursery) by Marc Berchtold (ItsEcholot), released under the MIT License. That notice is kept in [LICENSE-MIT](LICENSE-MIT) and still covers the original ContainerNursery code.
