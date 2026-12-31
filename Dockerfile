# syntax=docker/dockerfile:1@sha256:87999aa3d42bdc6bea60565083ee17e86d1f3339802f543c0d03998580f9cb89

FROM node:22-bookworm-slim@sha256:53ada149d435c38b14476cb57e4a7da73c15595aba79bd6971b547ceb6d018bf AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

FROM deps AS build
COPY tsconfig.json ./
COPY src ./src
RUN npm run build
RUN npm prune --omit=dev --ignore-scripts

FROM node:22-bookworm-slim@sha256:53ada149d435c38b14476cb57e4a7da73c15595aba79bd6971b547ceb6d018bf AS runtime
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8788 \
    SOLANA_RPC_ENDPOINT=https://api.mainnet-beta.solana.com \
    CORS_ALLOW_ORIGIN=* \
    HTTP_BODY_LIMIT_BYTES=65536 \
    RATE_LIMIT_WINDOW_MS=60000 \
    RATE_LIMIT_MAX=120 \
    RATE_LIMIT_MAX_KEYS=20000 \
    RATE_LIMIT_GLOBAL_WINDOW_MS=60000 \
    RATE_LIMIT_GLOBAL_MAX=10000 \
    RPC_RETRY_ATTEMPTS=3 \
    RPC_RETRY_BASE_DELAY_MS=500 \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    LOG_LEVEL=info
WORKDIR /app
COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=node:node /app/package-lock.json ./package-lock.json
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
USER node
EXPOSE 8788
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || '8788') + '/api/indexer/v1/health').then(async(response)=>{if(!response.ok)process.exit(1);const body=await response.json();const age=Math.floor(Date.now()/1000)-body.syncedAt;if(body.ok!==true||body.serviceId!=='si.soramitsu.io'||body.ecosystem!=='solana'||body.chainId!=='solana:mainnet'||body.network!=='mainnet'||body.genesisHash!=='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'||!Number.isSafeInteger(body.latestSlot)||body.latestSlot<=0||!Number.isSafeInteger(body.syncedAt)||age < -30||age > 120)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["npm", "start"]
