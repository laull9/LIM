ARG NODE_IMAGE=node:26-bookworm-slim
ARG UBUNTU_IMAGE=ubuntu:24.04
FROM ${NODE_IMAGE} AS web-build
RUN npm install --global pnpm@11.20.0
WORKDIR /build/web
COPY web/package.json web/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY web/ ./
RUN pnpm build

FROM ${UBUNTU_IMAGE} AS server-build
ARG XMAKE_VERSION=3.1.2
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl build-essential git pkg-config clang-20 clang-tools-20 llvm-20 \
    g++-14 libsqlite3-dev libpq-dev libssl-dev libcurl4-openssl-dev libfido2-dev \
    libgrpc++-dev libprotobuf-dev protobuf-compiler protobuf-compiler-grpc zlib1g-dev \
    && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL "https://github.com/xmake-io/xmake/releases/download/v${XMAKE_VERSION}/xmake-v${XMAKE_VERSION}.gz.run" -o /tmp/xmake.run \
    && sh /tmp/xmake.run --noexec --quiet --target /tmp/xmake \
    && cd /tmp/xmake \
    && ./configure --prefix=/usr/local && make -j"$(nproc)" && make install \
    && rm -rf /tmp/xmake /tmp/xmake.run
ENV XMAKE_ROOT=y
ENV PATH=/usr/lib/llvm-20/bin:$PATH
WORKDIR /build/lim
COPY xmake.lua xmake-requires.lock ./
COPY apps/ apps/
COPY src/ src/
COPY third_party/ third_party/
COPY scripts/xmake/ scripts/xmake/
COPY tests/ tests/
RUN xmake f -y -m release --toolchain=clang --bin=/usr/lib/llvm-20/bin --runtimes=stdc++_shared -o /build/out \
    && xmake build -y lim-server \
    && install -Dm755 "$(find /build/out -type f -name lim-server)" /out/lim-server \
    && /usr/lib/llvm-20/bin/llvm-strip /out/lim-server

FROM ${UBUNTU_IMAGE} AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates caddy curl jq libcurl4t64 libfido2-1 libpq5 libsqlite3-0 \
    libgrpc++1.51t64 libprotobuf32t64 libstdc++6 libatomic1 zlib1g \
    libssl3t64 openssl tini util-linux \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -m 0700 -o 10001 -g 10001 /data
COPY --from=server-build /out/lim-server /usr/local/bin/lim-server
COPY --from=web-build /build/web/dist/ /srv/lim/
COPY deploy/Caddyfile /etc/caddy/Caddyfile
COPY --chmod=755 deploy/entrypoint.sh /usr/local/bin/lim-entrypoint
RUN /usr/local/bin/lim-server --help > /dev/null
ENV HOME=/data
USER 10001:10001
WORKDIR /data
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=4s --start-period=15s \
    CMD ["curl", "-fsS", "--max-time", "3", "http://127.0.0.1:8080/health/ready"]
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/lim-entrypoint"]
