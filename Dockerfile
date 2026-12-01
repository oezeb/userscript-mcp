# userscript-mcp in HTTP mode: one long-running server, MCP at /mcp on the bridge port.
# See docker-compose.yml; publish the port on the host's loopback only.

FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production \
    USERSCRIPT_MCP_HTTP=1 \
    USERSCRIPT_MCP_BIND_HOST=0.0.0.0 \
    USERSCRIPT_MCP_HOME=/data
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 17345
CMD ["node", "dist/server.js", "--http"]
