FROM node:24-bookworm-slim
WORKDIR /srv/auth
COPY --chmod=0444 src/network/relay-auth/*.ts ./
USER 10001:10001
RUN node -e "if (+process.versions.node.split('.')[1] < 15) process.exit(1)" && node -e "import('./server.ts')"
CMD ["node", "server.ts"]
