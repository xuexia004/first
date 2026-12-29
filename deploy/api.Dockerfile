# Build dist first with npm run build.
FROM node:24-bookworm-slim AS graph
WORKDIR /graph
COPY package.json package-lock.json ./
RUN --mount=type=secret,id=pip_ca \
    if [ -f /run/secrets/pip_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/pip_ca; fi && \
    npm ci --omit=dev --ignore-scripts --no-audit --no-fund --fetch-retries=1 && \
    cp -r node_modules/@colbymchenry/codegraph-linux-$(node -p process.arch) /bundle && \
    chmod -R a+rX /bundle && chmod a+x /bundle/bin/codegraph /bundle/node

FROM python:3.12-slim
COPY --from=graph /bundle/ /opt/codegraph/
ENV CODEGRAPH_BIN=/opt/codegraph/bin/codegraph CODEGRAPH_CACHE_DIR=/var/lib/contriblens/graphs
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
COPY requirements.txt .
# Optional build secret for hosts behind a corporate TLS proxy.
RUN --mount=type=secret,id=pip_ca,target=/etc/ssl/certs/ca-certificates.crt python -m pip install --disable-pip-version-check --no-cache-dir -r requirements.txt
COPY --chown=10001:10001 alembic.ini server.py assistant_local.py github_search.py investigation.py lab.py pr_evidence.py ./
COPY --chown=10001:10001 backend/ backend/
COPY --chown=10001:10001 deploy/bootstrap.py deploy/
COPY --chown=10001:10001 dist/ dist/
RUN install -d -m 700 -o 10001 -g 10001 /var/lib/contriblens/graphs /var/lib/contriblens/identity /var/lib/contriblens/statistics
USER 10001:10001
EXPOSE 3000
CMD ["python", "-m", "backend.app", "--host", "0.0.0.0"]
