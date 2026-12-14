FROM node:20-alpine
WORKDIR /app
COPY . .
ENV PORT=9080
EXPOSE 9080
CMD ["node", "server.js"]
