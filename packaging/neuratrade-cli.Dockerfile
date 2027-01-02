# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183

FROM ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09 AS runtime-base

RUN groupadd --system neuratrade \
    && useradd --system --gid neuratrade --create-home --home /home/neuratrade --shell /usr/sbin/nologin neuratrade

COPY --chmod=0755 bin/neuratrade-ts /opt/neuratrade/neuratrade-ts

USER neuratrade

FROM runtime-base AS bridge-smoke

COPY --chmod=0755 blood/libneuratrade-blood.so /opt/neuratrade/libneuratrade-blood.so
COPY --chmod=0755 bin/neuratrade-blood-bridge-check /opt/neuratrade/neuratrade-blood-bridge-check
ENV NEURATRADE_BLOOD_LIBRARY=/opt/neuratrade/libneuratrade-blood.so
ENV NEURATRADE_BLOOD_BRIDGE_ENABLE=1
ENTRYPOINT ["/opt/neuratrade/neuratrade-blood-bridge-check"]

FROM runtime-base AS runtime

ENTRYPOINT ["/opt/neuratrade/neuratrade-ts"]
