# Build stage: install all dependencies and compile the TypeScript sources
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# Runtime stage: only production dependencies, the compiled app and the Docker CLI
FROM node:24-alpine
# docker-cli and the compose plugin run startCommand/stopCommand, bash and curl are handy in those commands
RUN apk add --no-cache bash curl docker-cli docker-cli-compose docker-compose
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/build ./build
COPY package.json ./
COPY views ./views
COPY config/config.yml.example ./config/config.yml.example
# The license texts travel with the image: GPL-3.0 for the project, MIT for the original ContainerNursery code
COPY LICENSE LICENSE-MIT ./

EXPOSE 80
# Runs as root on purpose: it needs the Docker socket (or a socket proxy, see the README)
CMD ["node", "build/index.js"]
