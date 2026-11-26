FROM node:22-slim

# The server speaks MCP over stdio and writes only into its own temp dir.
ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
# Optional deps carry the local OCR stack; the image stays functional without
# them, but pdf_ocr is one of the seven tools, so they are installed here.
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY README.md get-started.md LICENSE ./

USER node
# server.mjs creates ~/.localpdf-mcp/tmp (mode 0700) and prunes it hourly.
ENTRYPOINT ["node", "src/server.mjs"]
