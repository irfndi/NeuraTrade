# syntax=docker/dockerfile:1

FROM ubuntu:24.04 AS runtime

RUN groupadd --system neuratrade \
    && useradd --system --gid neuratrade --create-home --home /home/neuratrade --shell /usr/sbin/nologin neuratrade

COPY --chmod=0755 bin/neuratrade-ts /opt/neuratrade/neuratrade-ts
COPY --chmod=0755 blood/libneuratrade-blood.so /opt/neuratrade/libneuratrade-blood.so

ENV NEURATRADE_BLOOD_LIBRARY=/opt/neuratrade/libneuratrade-blood.so
USER neuratrade
ENTRYPOINT ["/opt/neuratrade/neuratrade-ts"]

FROM runtime AS bridge-smoke

COPY --chmod=0755 bin/neuratrade-blood-bridge-check /opt/neuratrade/neuratrade-blood-bridge-check
ENTRYPOINT ["/opt/neuratrade/neuratrade-blood-bridge-check"]
