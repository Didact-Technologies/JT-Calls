# JT-Calls — Twilio softphone
FROM node:20-slim

WORKDIR /app

# Install deps first for layer caching
COPY package.json package-lock.json* ./
RUN npm install --omit=dev

# App source
COPY . .

# History/settings live on a mounted volume in production
ENV DATA_DIR=/data
RUN mkdir -p /data
VOLUME /data

EXPOSE 3000
CMD ["node", "server.js"]
