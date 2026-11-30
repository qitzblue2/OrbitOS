ARG BUILD_FROM
FROM $BUILD_FROM
# ORBIT's code comes from GitHub (this App is built on your Home Assistant when you install or update it).
ARG ORBIT_REF=OrbitAI
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates openssl \
 && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
 && apt-get install -y --no-install-recommends nodejs \
 && rm -rf /var/lib/apt/lists/*
RUN mkdir -p /opt/orbit \
 && curl -fsSL "https://codeload.github.com/qitzblue2/OrbitOS/tar.gz/refs/heads/${ORBIT_REF}" | tar -xz --strip-components=1 -C /opt/orbit \
 && cd /opt/orbit && npm ci --omit=dev --no-audit --no-fund
COPY run.sh /run.sh
RUN chmod +x /run.sh
CMD ["/run.sh"]
