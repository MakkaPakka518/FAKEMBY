FROM node:24-alpine
WORKDIR /app
COPY server.js .
RUN mkdir -p /app/data && chown node:node /app/data
ENV PORT=8096 HOST=0.0.0.0 DATA_DIR=/app/data
EXPOSE 8096
VOLUME ["/app/data"]
USER node
CMD ["node", "server.js"]
