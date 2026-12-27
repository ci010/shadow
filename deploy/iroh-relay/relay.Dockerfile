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
# BuildKit can also apply the COPY mode to the new destination directory.
RUN chmod 0555 /etc/relay && chmod 0444 /etc/relay/relay.toml /etc/relay/start.sh
USER 10001:10001
RUN test -r /etc/relay/start.sh && test -r /etc/relay/relay.toml
ENTRYPOINT ["/bin/sh", "/etc/relay/start.sh"]
