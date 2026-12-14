FROM node:20-alpine
WORKDIR /app
COPY disc-soccer/server/package.json ./
COPY disc-soccer/server/server.js ./
ENV PORT=8080
ENV REGION=Brasil
EXPOSE 8080
CMD ["node", "server.js"]
