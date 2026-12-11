# Enquiry email service - small Node image. The model runs in the separate "ollama" container.
FROM node:20-slim

WORKDIR /app

# Install dependencies first (cached until package*.json changes)
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY service.js ./
COPY lib ./lib
COPY test ./test

# state/ (last processed email per mailbox) and logs/ are mounted as volumes (see docker-compose.yml)
RUN mkdir -p state logs && chown -R node:node /app
USER node

CMD ["node", "service.js"]
