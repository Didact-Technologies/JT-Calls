# JT-Calls — Twilio softphone
FROM node:20-slim

WORKDIR /app

# Install deps first for layer caching
COPY package.json package-lock.json* ./
RUN npm install --omit=dev

# App source
COPY . .

# History/settings live on a Railway Volume mounted at /data in production.
# (Railway rejects the Dockerfile VOLUME instruction — attach the volume in
# the Railway dashboard instead.)
ENV DATA_DIR=/data
RUN mkdir -p /data

EXPOSE 3000
CMD ["node", "server.js"]
