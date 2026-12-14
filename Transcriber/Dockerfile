ARG default_image=node:26-bookworm
FROM $default_image

# we need gst-plugins-bad for MPEG2 codec
RUN apt-get update && apt-get install -y \
        gosu \
        autoconf \
        automake \
        tcl \
        cmake \
        libtool \
        build-essential \
        ffmpeg \
        gstreamer1.0-tools \
        gstreamer1.0-plugins \
        gstreamer1.0-plugins-base \
        gstreamer1.0-plugins-bad \
        gstreamer1.0-plugins-good \
        gstreamer1.0-libav \
        libgstreamer-plugins-base1.0-dev \
        libgstreamer1.0-dev \
        libsrt1.5-gnutls \
        srt-tools \
        libsrt-gnutls-dev \
        libssl-dev \
        netcat-openbsd \
        espeak-ng \
    && rm -rf /var/lib/apt/lists/*

# Download AWS credential helper for IAM Roles Anywhere (v1.7.1 supports --pkcs8-password)
RUN mkdir -p /usr/src/app/transcriber/bin && \
    wget -O /usr/src/app/transcriber/bin/aws_signing_helper \
    https://rolesanywhere.amazonaws.com/releases/1.7.1/X86_64/Linux/Amzn2023/aws_signing_helper && \
    chmod +x /usr/src/app/transcriber/bin/aws_signing_helper

COPY lib/ /usr/src/app/lib
COPY Transcriber/ /usr/src/app/transcriber
COPY .envdefault /usr/src/app/

# linto-node-srt builds libsrt from a GitHub clone at install time. GitHub answers
# the HTTP/2 `git-upload-pack` POST of bookworm's git/libcurl (2.39 / 7.88) with a
# 401 (2026-09), which npm surfaces as "git dep preparation failed"; HTTP/1.1 is
# accepted, so pin it for the build.
RUN git config --global http.version HTTP/1.1

RUN cd /usr/src/app/lib && npm ci
RUN cd /usr/src/app/transcriber && npm ci

COPY wait-for-it.sh /
COPY Transcriber/docker-entrypoint.sh /

WORKDIR /usr/src/app/transcriber

HEALTHCHECK --interval=60s --timeout=3s --start-period=30s CMD ./healthcheck.sh
ENTRYPOINT ["/docker-entrypoint.sh"]
CMD ["npm start"]
