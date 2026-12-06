# Security Policy

`dsh-market-automation` is a personally maintained open-source project. Security reports are taken seriously, but this is a best-effort maintenance commitment: no paid support and no SLA.

## How to report a vulnerability

1. **Preferred: GitHub private vulnerability reporting** — open a draft advisory at https://github.com/dieWehmut/dsh-market-automation/security/advisories/new. Only the maintainer can see it; details are not public until it is published.
2. **Fallback: public issue** — if the entry above is not enabled, open an issue at https://github.com/dieWehmut/dsh-market-automation/issues describing the symptom and impact only. Do **not** paste tokens, keys, real account or group identifiers, private host paths, or a directly replayable attack payload.

Please do not send vulnerability details through group chats, social media, or any other public channel.

## Response timeline

| Stage | Target |
| --- | --- |
| Acknowledge receipt | within 7 calendar days |
| Initial assessment (scope and severity) | within 14 calendar days |
| Fix plan or conclusion (whether fixed, target version) | within 30 calendar days |

If a report cannot be reproduced or lacks information, the maintainer replies within the timelines above with what is needed, and the clock restarts once it is provided. Please keep details private until a fix ships (90-day window by default).

## Out of scope

The following are not covered by this policy:

- Vulnerabilities in third-party dependencies (Node.js, npm packages, OneBot implementations). Report those upstream.
- The deployer's own deployment and operations configuration: host paths, SSH keys, access tokens, cron, systemd units, environment variable values. Rotating and hardening those is the deployer's responsibility.
- Issues that require local root or physical access.
- Failures caused by not following the README (for example required environment variables unset, authentication disabled).
- Resource-exhaustion denial of service, and automated scanning or load testing that was not agreed in advance.
- Documentation wording, UI copy, and non-security defects (file these as regular issues).

Do not run verification tests against production systems, other people's instances, or real group chats without the maintainer's agreement.
