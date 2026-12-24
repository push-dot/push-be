# The config is part of the image, so a container is replaced only when the config changes.
# 0555, not 0444: --chmod also applies to /etc/traefik, which user 65532 has to enter.
FROM traefik:v3.8.1@sha256:e7db1d52872c35deece0a5094549bd49ff8f63f940b88b92b9fc6a48a80c729a AS staging-front
COPY --chmod=0555 staging-front.yml staging-front-routes.yml /etc/traefik/

FROM traefik:v3.8.1@sha256:e7db1d52872c35deece0a5094549bd49ff8f63f940b88b92b9fc6a48a80c729a AS proxy
COPY --chmod=0555 traefik.yml dynamic.yml /etc/traefik/
