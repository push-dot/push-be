# The config is part of the image, so a container is replaced only when the config changes.
# 0555, not 0444: --chmod also applies to /etc/traefik, which user 65532 has to enter.
FROM traefik:v3.8.3@sha256:1b619d8d1a5b81c0669c88bb131d09e8fbf578f5105e6d4bc516121ef7db0a09 AS staging-front
COPY --chmod=0555 staging-front.yml staging-front-routes.yml /etc/traefik/

FROM traefik:v3.8.3@sha256:1b619d8d1a5b81c0669c88bb131d09e8fbf578f5105e6d4bc516121ef7db0a09 AS proxy
COPY --chmod=0555 traefik.yml dynamic.yml /etc/traefik/
