#!/usr/bin/env bash
# Run the real-ngit e2e inside a fresh user+network namespace: only loopback exists,
# so nothing can reach a public relay even by mistake.
set -euo pipefail
cd "$(dirname "$0")/../.."
exec unshare -rn bash -c 'ip link set lo up && export PATH=$HOME/.local/bin:$PATH NGIT_MCP_E2E=1 && npx vitest run test/e2e ${E2E_FILTER:-}'
