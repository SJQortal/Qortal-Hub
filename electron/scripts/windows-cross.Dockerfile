FROM node:22-bookworm AS node-tools
FROM golang:1.26.0-bookworm AS go-tools
FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update -o APT::Update::Error-Mode=any \
    && apt-get install -y --no-install-recommends \
       ca-certificates curl gnupg git xvfb xauth unzip file \
       osslsigncode p7zip-full python3 cabextract \
    && rm -rf /var/lib/apt/lists/*
# CPython 3.12 uses CopyFile2, which aborts under Ubuntu's Wine 9. Use WineHQ 11
# with signed APT metadata rather than patching Python's filesystem functions.
ARG WINE_VERSION=11.0.0.0~noble-1
RUN dpkg --add-architecture i386 \
    && mkdir -p /etc/apt/keyrings \
    && curl -fsSL https://dl.winehq.org/wine-builds/winehq.key \
       | gpg --dearmor -o /etc/apt/keyrings/winehq.gpg
RUN echo 'deb [signed-by=/etc/apt/keyrings/winehq.gpg] https://dl.winehq.org/wine-builds/ubuntu/ noble main' \
       > /etc/apt/sources.list.d/winehq.list \
    && apt-get update -o APT::Update::Error-Mode=any \
    && apt-get install -y --install-recommends "winehq-stable=${WINE_VERSION}" \
    && rm -rf /var/lib/apt/lists/*
COPY --from=node-tools /usr/local/bin/node /usr/local/bin/node
COPY --from=node-tools /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx
COPY --from=go-tools /usr/local/go /usr/local/go
ENV PATH="/usr/local/go/bin:${PATH}"

# Official CPython NuGet distribution includes pip and venv, without an MSI or
# Windows Git installation. Reticulum is installed from a pinned source archive.
RUN curl -fL --retry 3 \
      https://api.nuget.org/v3-flatcontainer/python/3.12.10/python.3.12.10.nupkg \
      -o /tmp/python.nupkg \
    && echo '0eb85c2dfccccf1b17352de4c397f69194035b7d37149eacc16f1147d93de3b8  /tmp/python.nupkg' | sha256sum -c - \
    && unzip -q /tmp/python.nupkg -d /opt/windows-python \
    && rm /tmp/python.nupkg

# Three files of Microsoft's C++ runtime that Qortino's engine needs
# (scripts/qortino-msvc-runtime.cjs), unmodified from Microsoft's own package.
RUN mkdir -p /tmp/vc /opt/msvc-runtime \
    && curl -fL --retry 3 \
      https://download.visualstudio.microsoft.com/download/pr/ced55bd0-7b56-4221-832d-ba87f2f40e8c/CC0FF0EB1DC3F5188AE6300FAEF32BF5BEEBA4BDD6E8E445A9184072096B713B/VC_redist.x64.exe \
      -o /tmp/vc/redist.exe \
    && echo 'cc0ff0eb1dc3f5188ae6300faef32bf5beeba4bdd6e8e445a9184072096b713b  /tmp/vc/redist.exe' | sha256sum -c - \
    && cabextract -q -d /tmp/vc -F 'a*' /tmp/vc/redist.exe \
    && for part in /tmp/vc/a*; do \
         cabextract -q -d /tmp/vc -F '*140*.dll_amd64' "$part" 2>/dev/null || true; \
       done \
    && for name in msvcp140 vcruntime140 vcruntime140_1; do \
         mv "/tmp/vc/${name}.dll_amd64" "/opt/msvc-runtime/${name}.dll" || exit 1; \
       done \
    && rm -rf /tmp/vc
ENV QORTAL_WINDOWS_PYTHON=/opt/windows-python/tools/python.exe \
    QORTAL_MSVC_RUNTIME_DIR=/opt/msvc-runtime \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    WINEDEBUG=-all \
    WINEARCH=win64 \
    WINEDLLOVERRIDES="mscoree,mshtml=" \
    PYTHONLEGACYWINDOWSSTDIO=1 \
    PYTHONIOENCODING=utf-8
# Python and Electron need neither Mono nor Gecko. Disable their first-run
# installer dialogs so fresh Wine prefixes can initialize unattended.
# Wine also needs a UTF-8 Unix locale for Unicode paths in source archives.
WORKDIR /workspace
