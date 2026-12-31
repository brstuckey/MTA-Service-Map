# =====================================================================
#  NOTE: TRIAL build — experimental containerization of the app.
#  Not production-ready; should not be deployed or used by anyone yet.
# =====================================================================
#
# MTA Service Map — stdlib-only Python server, no build step.
#
# Debian-based image on purpose: server.py uses zoneinfo("America/New_York"),
# which needs the system tz database. python:3.12-slim explicitly installs
# tzdata (and ca-certificates for the outbound MTA feed fetch); Alpine
# images do NOT ship tzdata and would crash on that line.
FROM python:3.12-slim

# Run unprivileged — port 8080 is > 1024, so root is not needed.
RUN useradd --create-home --uid 10001 appuser

WORKDIR /app

# Copy the app. .dockerignore keeps .git/, dev/, install.sh, etc. out.
COPY --chown=appuser:appuser . .

USER appuser

ENV PORT=8080
EXPOSE 8080

# Liveness check on "/" — deliberately not /api/alerts, which depends on
# outbound access to the MTA feed being up.
HEALTHCHECK --interval=60s --timeout=5s --start-period=10s --retries=3 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/', timeout=4)"

CMD ["python", "server.py"]
