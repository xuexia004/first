# Build dist first with npm run build.
FROM python:3.12-slim
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
COPY requirements.txt .
# Optional build secret for hosts behind a corporate TLS proxy.
RUN --mount=type=secret,id=pip_ca,target=/etc/ssl/certs/ca-certificates.crt python -m pip install --disable-pip-version-check --no-cache-dir -r requirements.txt
COPY --chown=10001:10001 alembic.ini server.py assistant_local.py github_search.py investigation.py lab.py pr_evidence.py ./
COPY --chown=10001:10001 backend/ backend/
COPY --chown=10001:10001 deploy/bootstrap.py deploy/
COPY --chown=10001:10001 dist/ dist/
RUN mkdir -p /var/lib/contriblens/identity && chmod 700 /var/lib/contriblens/identity && chown 10001:10001 /var/lib/contriblens/identity
USER 10001:10001
EXPOSE 3000
CMD ["python", "-m", "backend.app", "--host", "0.0.0.0"]
