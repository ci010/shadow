# syntax=docker/dockerfile:1.7
FROM scratch AS release-amd64
ADD --checksum=sha256:5bae9cb4a5cc08a727d2dc8cb1572908daf1311db60daff863b60cb021f53704 https://github.com/n0-computer/iroh/releases/download/v1.7.0/iroh-relay-v1.7.0-x86_64-unknown-linux-musl.tar.gz /release.tar.gz

FROM scratch AS release-arm64
ADD --checksum=sha256:20ce9b66f2f288e6c7ae7debd3db798c9ae0d3a6d2ed3d16d7ef825377062171 https://github.com/n0-computer/iroh/releases/download/v1.7.0/iroh-relay-v1.7.0-aarch64-unknown-linux-musl.tar.gz /release.tar.gz

FROM release-${TARGETARCH} AS release
FROM alpine:3.23
RUN --mount=type=bind,from=release,source=/release.tar.gz,target=/release.tar.gz \
    tar -xzf /release.tar.gz -C /usr/local/bin ./iroh-relay && chmod 755 /usr/local/bin/iroh-relay
COPY --chmod=0444 relay.toml start.sh /etc/relay/
USER 10001:10001
ENTRYPOINT ["/bin/sh", "/etc/relay/start.sh"]
