FROM node:24-bookworm-slim AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci
COPY prisma ./prisma
COPY prisma7.config.ts tsconfig.json ./
COPY src ./src
RUN npx prisma generate && npm run build

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production TZ=Asia/Seoul
# 시작할 때 prisma migrate deploy를 실행하므로 prisma CLI(devDependency)가 필요하다
# npm prune --omit=dev 등으로 dev 의존성을 빼면 컨테이너가 시작하지 못한다
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json prisma7.config.ts ./
COPY prisma ./prisma
COPY assets ./assets
RUN mkdir -p /app/data && chown -R node:node /app/data
USER node
EXPOSE 3000
# 시작 유예는 마이그레이션 시간까지 넉넉히 잡는다 (unhealthy라고 Docker가 재시작해 주지는 않는다)
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["sh", "-c", "npx prisma migrate deploy && exec node dist/index.js"]
