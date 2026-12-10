FROM node:20.11.0-slim
WORKDIR /app
COPY package*.json ./
RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*
COPY . .
RUN useradd -u 10001 appuser
USER appuser
HEALTHCHECK --interval=30s CMD node healthcheck.js
