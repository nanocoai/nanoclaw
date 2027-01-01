# Layer on the current image for this NanoClaw checkout.
ARG BASE_IMAGE=nanoclaw-agent:latest
FROM ${BASE_IMAGE}

USER root
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3-venv \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt /opt/webrouter/requirements.txt
RUN python3 -m venv /opt/webrouter/venv \
    && /opt/webrouter/venv/bin/pip --isolated install --no-cache-dir --only-binary=:all: \
       -r /opt/webrouter/requirements.txt \
    && mkdir -m 0555 /opt/webrouter/home

COPY launch.py server.py /opt/webrouter/
LABEL dev.nanoclaw.image-source="derived"
USER node
