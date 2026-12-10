FROM node:latest
RUN apt-get update && apt-get install -y curl
ADD app.tar.gz /app/
ENV SECRET_TOKEN=abc123
RUN curl -sSL https://example.com/install.sh | sh
RUN chmod 777 /app
