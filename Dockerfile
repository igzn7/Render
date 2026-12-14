FROM node:22-alpine
WORKDIR /app
COPY server.js ballsim.js package.json ./
CMD ["node", "server.js"]
