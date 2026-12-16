FROM node:24-alpine
WORKDIR /app
COPY server.js updater.js package.json VERSION CHANGELOG.md docker-entrypoint.sh ./
RUN mkdir -p /app/data && chown -R node:node /app && chmod +x /app/docker-entrypoint.sh
ENV PORT=8096 HOST=0.0.0.0 DATA_DIR=/app/data
EXPOSE 8096
VOLUME ["/app/data"]
USER node
CMD ["/app/docker-entrypoint.sh"]
