# Annolux Arena 截图环境镜像：网站 + 判分 + 无头 Chromium，开箱即用。
# 体积优先：slim 基础镜像，只装 Chromium 无头版（不装完整浏览器），中文字体用体积很小的文泉驿微米黑。
#
# 国内网络构建（三个下载源都换成国内镜像）：
#   docker build -t annolux-arena:0.4.0 \
#     --build-arg APT_MIRROR=http://mirrors.aliyun.com \
#     --build-arg NPM_REGISTRY=https://registry.npmmirror.com \
#     --build-arg PLAYWRIGHT_DOWNLOAD_HOST=https://cdn.npmmirror.com/binaries/playwright .
FROM node:22-bookworm-slim

ARG APT_MIRROR=""
ARG NPM_REGISTRY=""
ARG PLAYWRIGHT_DOWNLOAD_HOST=""
ENV DEBIAN_FRONTEND=noninteractive \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    NODE_ENV=production

# 1. 换 apt 源（可选）
RUN if [ -n "$APT_MIRROR" ]; then sed -i "s#http://deb.debian.org#${APT_MIRROR}#g" /etc/apt/sources.list.d/debian.sources; fi \
 && printf 'Acquire::Retries "10";\nAcquire::http::Timeout "60";\nAcquire::http::Pipeline-Depth "0";\nAcquire::Queue-Mode "access";\n' > /etc/apt/apt.conf.d/80-retries

WORKDIR /app

# 2. npm 依赖（只有 playwright-core 一个）
COPY package.json package-lock.json ./
RUN if [ -n "$NPM_REGISTRY" ]; then npm config set registry "$NPM_REGISTRY"; fi \
 && npm ci --omit=dev --no-audit --no-fund \
 && npm cache clean --force

# 3. Chromium 运行所需的系统库 + 中文字体 + 阿拉伯语字体（只留 Noto 阿拉伯语字形，不影响中文和拉丁字母的渲染）
RUN apt-get update \
 && npx playwright-core install-deps chromium \
 && apt-get install -y --no-install-recommends fonts-wqy-microhei fonts-noto-core \
 && find /usr/share/fonts/truetype/noto -type f ! -name 'NotoSansArabic*' ! -name 'NotoNaskhArabic*' -delete \
 && (apt-get purge -y --auto-remove fonts-noto-color-emoji fonts-freefont-ttf fonts-ipafont-gothic fonts-tlwg-loma-otf fonts-unifont xfonts-scalable || true) \
 && rm -rf /var/lib/apt/lists/*

# 4. 下载 Chromium 无头版（单独一步，失败时一眼看出是下载问题）
RUN if [ -z "$PLAYWRIGHT_DOWNLOAD_HOST" ]; then unset PLAYWRIGHT_DOWNLOAD_HOST; fi \
 && npx playwright-core install --only-shell chromium \
 && rm -rf /tmp/*

COPY core ./core
COPY sites ./sites
COPY tasks ./tasks
COPY harness ./harness
COPY i18n ./i18n
COPY tsconfig.json MANIFEST.json ./
RUN node --no-warnings sites/shop/seed.ts \
 && ANNOLUX_LOCALE=en-US node --no-warnings sites/shop/seed.ts \
 && ANNOLUX_LOCALE=ar-SA node --no-warnings sites/shop/seed.ts \
 && mkdir -p /app/runs /home/node/.cache/config /home/node/.cache/fontconfig /home/node/.cache/local \
 && chown -R root:root /app /ms-playwright /home/node \
 && chmod -R a+rX,a-w /app /ms-playwright \
 && chmod 0755 /home/node \
 && chown -R node:node /app/runs /home/node/.cache \
 && chmod -R u+rwX,go-rwx /app/runs /home/node/.cache

# 默认仅监听 127.0.0.1；对外映射端口时需显式传入 -e ENV_HOST=0.0.0.0 -e ANNOLUX_CONTROL_TOKEN=<随机密钥>
# 评测时建议同时传入 -e ANNOLUX_SEED_SALT=<随机秘密盐>
ENV ENV_HOST=127.0.0.1 \
    ENV_PORT=8090 \
    HOME=/home/node \
    XDG_CACHE_HOME=/home/node/.cache \
    XDG_CONFIG_HOME=/home/node/.cache/config \
    XDG_DATA_HOME=/home/node/.cache/local
USER node
EXPOSE 8090
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s CMD node -e "fetch('http://127.0.0.1:8090/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--no-warnings", "harness/serve_env.ts"]
