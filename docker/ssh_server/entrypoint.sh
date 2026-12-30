#!/usr/bin/env bash
# entrypoint.sh
# - Starts one test SSH server inside its container
# - Makes the host key on the first start, and gives the test account its password
set -euo pipefail

# - The host key lives in a volume, so a known hosts entry stays right after a rebuild
if [[ ! -f /etc/ssh/keys/ssh_host_ed25519_key ]]; then
  ssh-keygen -q -t ed25519 -N '' -f /etc/ssh/keys/ssh_host_ed25519_key
fi

# - Stops when Compose mounted no password, which happens when its key is empty
if [[ ! -s /run/secrets/test_ssh_password ]]; then
  echo "FOLIO_TEST_SSH_PASSWORD is empty; fill it in core/sysconf/.env" >&2
  exit 1
fi

# - Sets the password through standard input, so it never shows in a process list
printf 'folio:%s\n' "$(cat /run/secrets/test_ssh_password)" | chpasswd

# - The jump host stands for a machine without uv
if [[ "${FOLIO_TEST_HAS_UV:-yes}" == "no" ]]; then
  rm -f /home/folio/.local/bin/uv
fi

# - Runs the server in the foreground, with its log on standard error
mkdir -p /run/sshd
exec /usr/sbin/sshd -D -e
