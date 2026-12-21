# Security

## Report a vulnerability

Use the private reporting form of this repository: open the **Security** tab and choose **Report a vulnerability**. Do not open a public issue for a vulnerability.

A fix is published as a new release.

## Supported versions

The latest release gets security fixes.

## What the monitor exposes

- `/health` is open. It answers `{"status":"up"}` or `{"status":"down"}` and nothing else.
- The sign-in page and its stylesheet, script and fonts are open.
- The dashboard and its data ask for a session from the identity provider you configure.
- The dashboard is read-only. Endpoints change only through `config.yaml`.

## What the monitor requests

The monitor sends GET or HEAD requests to the addresses in `config.yaml`. It follows at most 5 redirects, also to other hosts. Headers from `config.yaml` are sent to the configured address only. Of an answer, the monitor stores the status, the response time and whether the expectations were met. It does not store or show the body.
