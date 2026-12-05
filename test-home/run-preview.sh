#!/bin/sh
printf 'WRAPPER start=%s pid=%s\n' "$(date -u +%FT%TZ)" "$$"
export DSH_HOME=/root/dsh工作区/dsh-plugin-automation/test-home
/opt/dsh/node/bin/node /root/.dsh/profiles/web/node_modules/dsh-deep-ptc-mode/lib/preview.mjs --package /root/dsh工作区/dsh-plugin-automation --profile minimal --no-credentials --cli /opt/dsh/node/bin/dsh --keep --state /root/dsh工作区/dsh-plugin-automation/test-home/state.json
printf 'WRAPPER exit=%s end=%s\n' "$?" "$(date -u +%FT%TZ)"
