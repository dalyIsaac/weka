# The images for the shell completion tests (see completion.test.mts). The build
# context is a folder with the packed weka as weka.tgz, and the scripts beside
# this file.
#
#   current: bash 5.2, zsh 5.9, fish 4.0 and PowerShell 7
#   old:     bash 3.2, as macOS has, and fish 3.6

FROM node:22-trixie-slim@sha256:45721e27b64d8e502e2f73c1662ecc4ec1e21da6c750402cbff7b508b4e42298 AS current
ARG TARGETARCH
ARG POWERSHELL_VERSION=7.7.1
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl fish git tmux zsh \
  && rm -rf /var/lib/apt/lists/*
RUN case "$TARGETARCH" in \
    amd64) arch=x64 sha=a65a8c81e51dbc4d4f492c737b0a0c635444107748bfb470b04819932dde79eb ;; \
    arm64) arch=arm64 sha=e406d329edfec0a7c14b97acfce69c58365a4c709c8b682f1b4f71c0988d8ea1 ;; \
    *) echo "no PowerShell for $TARGETARCH" >&2; exit 1 ;; \
  esac \
  && curl -fsSL -o /tmp/powershell.tar.gz "https://github.com/PowerShell/PowerShell/releases/download/v${POWERSHELL_VERSION}/powershell-${POWERSHELL_VERSION}-linux-${arch}.tar.gz" \
  && echo "$sha  /tmp/powershell.tar.gz" | sha256sum --check \
  && mkdir -p /opt/powershell \
  && tar -xzf /tmp/powershell.tar.gz -C /opt/powershell \
  && chmod +x /opt/powershell/pwsh \
  && ln -s /opt/powershell/pwsh /usr/local/bin/pwsh \
  && rm /tmp/powershell.tar.gz
COPY weka.tgz /tmp/
RUN npm install --global /tmp/weka.tgz
COPY driver.mjs repo.sh /opt/test/
COPY kaka.mjs /opt/kaka/
RUN chmod 755 /opt/kaka/kaka.mjs \
  && ln -s /usr/local/lib/node_modules /opt/kaka/node_modules \
  && ln -s /opt/kaka/kaka.mjs /usr/local/bin/kaka
COPY weka-spy /opt/spy/weka
COPY weka-spy /opt/spy/kaka
RUN chmod 755 /opt/spy/weka /opt/spy/kaka
ENV PATH=/opt/spy:$PATH LANG=C.UTF-8 DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1 POWERSHELL_TELEMETRY_OPTOUT=1 POWERSHELL_UPDATECHECK=Off
USER node

FROM bash:3.2.57@sha256:cf0cad9724a4ef6abc3a94e83bb3b7622770ed3063f4a4827339c0ab62d2b643 AS bash32
# Alpine builds bash against musl, so its libraries come along.
RUN mkdir /out && cp /usr/local/bin/bash /out/ && cp /lib/ld-musl-*.so.1 /usr/lib/libncursesw.so.6 /out/

FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS old
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates fish git tmux \
  && rm -rf /var/lib/apt/lists/*
COPY --from=bash32 /out/ /opt/bash32/
RUN mv /opt/bash32/ld-musl-*.so.1 /lib/ && ln -s /opt/bash32/libncursesw.so.6 /usr/local/lib/
COPY weka.tgz /tmp/
RUN npm install --global /tmp/weka.tgz
COPY driver.mjs repo.sh /opt/test/
COPY kaka.mjs /opt/kaka/
RUN chmod 755 /opt/kaka/kaka.mjs \
  && ln -s /usr/local/lib/node_modules /opt/kaka/node_modules \
  && ln -s /opt/kaka/kaka.mjs /usr/local/bin/kaka
COPY weka-spy /opt/spy/weka
COPY weka-spy /opt/spy/kaka
RUN chmod 755 /opt/spy/weka /opt/spy/kaka
ENV PATH=/opt/spy:$PATH LANG=C.UTF-8
USER node
