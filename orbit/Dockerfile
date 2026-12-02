ARG BUILD_FROM
FROM $BUILD_FROM
# Built ready-made by GitHub Actions (.github/workflows/build-ha-app.yml), so Home Assistant only downloads it.
# ORBIT_REF: the branch or commit to package.
ARG ORBIT_REF=OrbitAI
ARG BUILD_ARCH=aarch64
ARG BUILD_VERSION=dev
LABEL io.hass.type="addon" io.hass.name="ORBIT" io.hass.arch="${BUILD_ARCH}" io.hass.version="${BUILD_VERSION}" \
      org.opencontainers.image.source="https://github.com/qitzblue2/OrbitOS" org.opencontainers.image.description="ORBIT AI for Home Assistant"
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates openssl \
 && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
 && apt-get install -y --no-install-recommends nodejs \
 && rm -rf /var/lib/apt/lists/*
RUN mkdir -p /opt/orbit \
 && curl -fsSL "https://codeload.github.com/qitzblue2/OrbitOS/tar.gz/${ORBIT_REF}" | tar -xz --strip-components=1 -C /opt/orbit \
 && cd /opt/orbit && npm ci --omit=dev --no-audit --no-fund
COPY run.sh /run.sh
RUN chmod +x /run.sh
CMD ["/run.sh"]
