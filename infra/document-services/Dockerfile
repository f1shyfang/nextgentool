FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    clamav-daemon clamav-freshclam supervisor ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/env/package.json packages/env/package.json
COPY apps/web/package.json apps/web/package.json
RUN HUSKY=0 pnpm install --frozen-lockfile --filter @repo/web...
COPY packages/env packages/env
COPY apps/web/src apps/web/src
COPY apps/web/scripts apps/web/scripts
COPY apps/web/tsconfig.json apps/web/tsconfig.json
COPY infra/document-services/clamd.conf /etc/clamav/clamd.conf
COPY infra/document-services/supervisord.conf /etc/supervisor/conf.d/document-services.conf
COPY infra/document-services/start.sh /usr/local/bin/start-document-services
RUN chmod 755 /usr/local/bin/start-document-services \
    && mkdir -p /run/clamav /var/lib/clamav \
    && chown clamav:clamav /run/clamav /var/lib/clamav
ENV NODE_ENV=production CLAMAV_HOST=127.0.0.1 CLAMAV_PORT=3310
EXPOSE 8080
CMD ["/usr/local/bin/start-document-services"]
