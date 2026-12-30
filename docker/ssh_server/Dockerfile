# Test SSH server: OpenSSH 9.6 on Ubuntu 24.04, with one test account named folio
# - The account has uv, a uv project with NumPy and no ipykernel, and ipykernel in uv's cache

# - The official release archive of uv for each processor, checked against its published SHA-256
FROM ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391 AS uv_arm64
ADD --checksum=sha256:416984484783a357170c43f98e7d2d203f1fb595d6b3b95131513c53e50986ef \
    https://github.com/astral-sh/uv/releases/download/0.9.21/uv-aarch64-unknown-linux-gnu.tar.gz /uv.tar.gz

FROM ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391 AS uv_amd64
ADD --checksum=sha256:0a1ab27383c28ef1c041f85cbbc609d8e3752dfb4b238d2ad97b208a52232baf \
    https://github.com/astral-sh/uv/releases/download/0.9.21/uv-x86_64-unknown-linux-gnu.tar.gz /uv.tar.gz

FROM uv_${TARGETARCH} AS uv_program
RUN tar -xzf /uv.tar.gz --strip-components=1 -C /usr/local/bin

FROM ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391

# - The server package at an exact version
# - The tools that give a file extended permissions and attributes, which a save has to keep
# - The host keys made during the install are deleted, so each server makes its own at start
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        acl=2.3.2-1build1.1 \
        attr=1:2.5.2-1ubuntu0.1 \
        openssh-client=1:9.6p1-3ubuntu13.20 \
        openssh-server=1:9.6p1-3ubuntu13.20 \
        openssh-sftp-server=1:9.6p1-3ubuntu13.20 \
    && rm -rf /var/lib/apt/lists/* /etc/ssh/ssh_host_* \
    && useradd --create-home --shell /bin/bash folio

# - The uv project of the notebook tests, on a Python that uv fetches
# - One throwaway run fills uv's cache with ipykernel, so the tests need no network
# - The date holds back every package made later, so a rebuild gives the same versions
COPY --from=uv_program --chown=folio:folio /usr/local/bin/uv /home/folio/.local/bin/uv
COPY --chown=folio:folio notebook_project /home/folio/notebook_project
USER folio
RUN export UV_EXCLUDE_NEWER=2026-12-20T00:00:00Z \
    && cd /home/folio/notebook_project \
    && mkdir -p notebooks/deep \
    && /home/folio/.local/bin/uv sync --python 3.12.12 \
    && /home/folio/.local/bin/uv run --no-project --no-config --python .venv/bin/python \
        --with ipykernel python -c 'import ipykernel' \
    && find .venv -name '__pycache__' -prune -exec rm -rf {} +
USER root

COPY sshd_config /etc/ssh/sshd_config
COPY --chmod=755 entrypoint.sh /usr/local/bin/entrypoint.sh

EXPOSE 22
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
