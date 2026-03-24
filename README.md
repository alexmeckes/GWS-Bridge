# GWS Bridge

`gws-bridge` lets you run the
[Google Workspace CLI](https://github.com/googleworkspace/cli) using the OAuth
session from the
[Gemini Workspace extension](https://github.com/gemini-cli-extensions/workspace).

It works by:

1. loading a stored Gemini Workspace refresh token
2. calling the Workspace auth backend's `/refreshToken` endpoint
3. launching `gws` with a fresh `GOOGLE_WORKSPACE_CLI_TOKEN`

## Why this exists

The self-hosted Workspace extension auth flow and `gws` do not share the same
credential format.

The extension stores a refresh token and refreshes it through its own backend.
`gws` expects either its own OAuth/ADC flow or a bearer token in
`GOOGLE_WORKSPACE_CLI_TOKEN`.

This bridge is the adapter between those two models.

## Requirements

- `node` 18+
- `gws` installed and on `PATH`
- a working Gemini Workspace auth session
- a Workspace auth backend that supports `POST /refreshToken`

## Credential sources

The bridge looks for credentials in this order:

1. `GEMINI_WORKSPACE_CREDENTIALS_JSON`
2. `GEMINI_WORKSPACE_CREDENTIALS_FILE`
3. `GEMINI_WORKSPACE_EXTENSION_ROOT`
4. macOS Keychain item `gemini-cli-workspace-oauth` / `main-account`

The extension-root mode reads the encrypted file storage used by the Workspace
extension (`gemini-cli-workspace-token.json` plus
`.gemini-cli-workspace-master-key`).

## Usage

Run any `gws` command through the bridge:

```bash
node ./gws-bridge.mjs drive files list --params '{"pageSize":5}'
```

Print only the refreshed bearer token:

```bash
node ./gws-bridge.mjs --print-token
```

If you want a shorter command:

```bash
chmod +x ./gws-bridge.mjs
./gws-bridge.mjs drive files list --params '{"pageSize":5}'
```

## Environment

- `WORKSPACE_CLOUD_FUNCTION_URL`
- `GEMINI_WORKSPACE_KEYCHAIN_SERVICE`
- `GEMINI_WORKSPACE_KEYCHAIN_ACCOUNT`
- `GEMINI_WORKSPACE_CREDENTIALS_JSON`
- `GEMINI_WORKSPACE_CREDENTIALS_FILE`
- `GEMINI_WORKSPACE_EXTENSION_ROOT`

Example with a self-hosted Workspace auth backend:

```bash
export WORKSPACE_CLOUD_FUNCTION_URL="https://your-workspace-oauth-handler.run.app"
export GEMINI_WORKSPACE_EXTENSION_ROOT="/absolute/path/to/workspace-extension"

node ./gws-bridge.mjs drive files list --params '{"pageSize":5}'
```

## Scope note

If you self-host the Workspace extension auth flow and request broader
Workspace scopes, do not mix `userinfo.profile` / `userinfo.email` into the
same web OAuth request. In testing here, that caused Google to mint an
identity-only token instead of the broader Workspace grant.

If you need extra scopes, widen the Workspace extension's scope list, update
the OAuth consent screen / Data Access config to match, re-authenticate, and
then run the bridge again.
