# No-Show Restaurant : image Docker (Coolify ou tout serveur avec Docker)
FROM node:22-alpine
WORKDIR /app
COPY server.js index.html ./
ENV HOST=0.0.0.0 \
    PORT=8087 \
    DATA_DIR=/data \
    TRUST_PROXY=1 \
    SECURE_COOKIE=1
RUN mkdir -p /data
VOLUME ["/data"]
EXPOSE 8087
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:8087/robots.txt >/dev/null || exit 1
CMD ["node", "server.js"]
