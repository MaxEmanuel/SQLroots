#!/bin/sh
# umbra-sql of the public Docker image, as a local command: UMBRA=bench/umbra-docker.sh
# CPUS: cores of the container (it does not inherit those of taskset); PARALLEL: threads
exec docker run --rm -i --user "$(id -u):$(id -g)" ${CPUS:+--cpuset-cpus="$CPUS"} -e PARALLEL="${PARALLEL:-1}" \
  -v /tmp:/tmp:ro -v "$HOME:$HOME:ro" "${UMBRA_IMAGE:-umbradb/umbra:26.11}" umbra-sql "$@"
