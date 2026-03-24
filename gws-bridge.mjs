#!/usr/bin/env node

import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const KEYCHAIN_SERVICE =
  process.env.GEMINI_WORKSPACE_KEYCHAIN_SERVICE ||
  'gemini-cli-workspace-oauth';
const KEYCHAIN_ACCOUNT =
  process.env.GEMINI_WORKSPACE_KEYCHAIN_ACCOUNT || 'main-account';
const EXTENSION_ROOT = process.env.GEMINI_WORKSPACE_EXTENSION_ROOT;
const CLOUD_FUNCTION_URL = (
  process.env.WORKSPACE_CLOUD_FUNCTION_URL ||
  'https://google-workspace-extension.geminicli.com'
).replace(/\/+$/, '');

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

function normalizeTokenPayload(payload) {
  if (payload?.token?.refreshToken) {
    return payload.token;
  }

  if (payload?.refresh_token) {
    return {
      accessToken: payload.access_token,
      refreshToken: payload.refresh_token,
      expiresAt: payload.expiry_date,
      tokenType: payload.token_type || 'Bearer',
      scope: payload.scope,
    };
  }

  if (payload?.refreshToken) {
    return payload;
  }

  return null;
}

function loadCredentialsFromJsonInput() {
  const inlineJson = process.env.GEMINI_WORKSPACE_CREDENTIALS_JSON;
  const credentialsFile = process.env.GEMINI_WORKSPACE_CREDENTIALS_FILE;
  const raw = inlineJson
    || (credentialsFile ? readFileSync(credentialsFile, 'utf8') : null);

  if (!raw) {
    return null;
  }

  try {
    const parsed = JSON.parse(raw);
    const token = normalizeTokenPayload(parsed);

    if (!token?.refreshToken) {
      fail(
        'Provided Gemini Workspace credentials JSON does not contain a refresh token.',
      );
    }

    return token;
  } catch (error) {
    if (error instanceof Error) {
      fail(
        `Failed to parse provided Gemini Workspace credentials JSON. ${error.message}`,
      );
    }
    fail('Failed to parse provided Gemini Workspace credentials JSON.');
  }
}

function loadCredentialsFromMacKeychain() {
  try {
    const raw = execFileSync(
      '/usr/bin/security',
      [
        'find-generic-password',
        '-s',
        KEYCHAIN_SERVICE,
        '-a',
        KEYCHAIN_ACCOUNT,
        '-w',
      ],
      { encoding: 'utf8' },
    ).trim();

    const parsed = JSON.parse(raw);
    const token = normalizeTokenPayload(parsed);

    if (!token?.refreshToken) {
      fail(
        `Keychain item ${KEYCHAIN_SERVICE}/${KEYCHAIN_ACCOUNT} does not contain a refresh token.`,
      );
    }

    return token;
  } catch (error) {
    if (error instanceof Error) {
      fail(
        `Unable to read Gemini Workspace credentials from macOS Keychain (${KEYCHAIN_SERVICE}/${KEYCHAIN_ACCOUNT}). ${error.message}`,
      );
    }
    fail('Unable to read Gemini Workspace credentials from macOS Keychain.');
  }
}

function decryptFileStorage(rootDir) {
  const tokenFilePath = path.join(rootDir, 'gemini-cli-workspace-token.json');
  const masterKeyPath = path.join(rootDir, '.gemini-cli-workspace-master-key');

  const encryptedData = readFileSync(tokenFilePath, 'utf8').trim();
  const masterKey = readFileSync(masterKeyPath);
  const salt = `${os.hostname()}-${os.userInfo().username}-gemini-cli-workspace`;
  const encryptionKey = crypto.scryptSync(masterKey, salt, 32);

  const parts = encryptedData.split(':');
  if (parts.length !== 3) {
    fail(`Invalid encrypted token file format at ${tokenFilePath}.`);
  }

  const [ivHex, authTagHex, ciphertextHex] = parts;
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    encryptionKey,
    Buffer.from(ivHex, 'hex'),
  );
  decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));

  let decrypted = decipher.update(ciphertextHex, 'hex', 'utf8');
  decrypted += decipher.final('utf8');

  const tokenMap = JSON.parse(decrypted);
  const token = normalizeTokenPayload(tokenMap?.[KEYCHAIN_ACCOUNT]);

  if (!token?.refreshToken) {
    fail(
      `Encrypted token file at ${tokenFilePath} does not contain ${KEYCHAIN_ACCOUNT}.`,
    );
  }

  return token;
}

function loadCredentialsFromExtensionRoot() {
  if (!EXTENSION_ROOT) {
    return null;
  }

  try {
    return decryptFileStorage(EXTENSION_ROOT);
  } catch (error) {
    if (error instanceof Error) {
      fail(
        `Failed to load file-backed Gemini Workspace credentials. ${error.message}`,
      );
    }
    fail('Failed to load file-backed Gemini Workspace credentials.');
  }
}

function loadStoredToken() {
  const fromJson = loadCredentialsFromJsonInput();
  if (fromJson) {
    return fromJson;
  }

  const fromRoot = loadCredentialsFromExtensionRoot();
  if (fromRoot) {
    return fromRoot;
  }

  return loadCredentialsFromMacKeychain();
}

async function refreshAccessToken(refreshToken) {
  const response = await fetch(`${CLOUD_FUNCTION_URL}/refreshToken`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ refresh_token: refreshToken }),
  });

  if (!response.ok) {
    const body = await response.text();
    fail(
      `Token refresh failed against ${CLOUD_FUNCTION_URL}/refreshToken (${response.status}). ${body}`,
    );
  }

  return response.json();
}

function printScopeSummary(scope) {
  if (!scope) {
    console.error('warning: refreshed token did not include scope metadata.');
    return;
  }

  const scopes = scope.split(/\s+/).filter(Boolean);
  console.error(
    `using ${scopes.length} granted scope(s) from Gemini Workspace auth`,
  );
}

async function main() {
  const args = process.argv.slice(2);
  const printTokenOnly = args[0] === '--print-token';
  const commandArgs = printTokenOnly ? args.slice(1) : args;

  const storedToken = loadStoredToken();
  const refreshed = await refreshAccessToken(storedToken.refreshToken);
  const accessToken = refreshed.access_token;

  if (!accessToken) {
    fail('Refresh succeeded but no access_token was returned.');
  }

  printScopeSummary(refreshed.scope || storedToken.scope);

  if (printTokenOnly) {
    process.stdout.write(accessToken);
    return;
  }

  const gwsArgs = commandArgs.length > 0 ? commandArgs : ['auth', 'status'];
  const child = spawn('gws', gwsArgs, {
    stdio: 'inherit',
    env: {
      ...process.env,
      GOOGLE_WORKSPACE_CLI_TOKEN: accessToken,
    },
  });

  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 1);
  });
}

main().catch((error) => {
  if (error instanceof Error) {
    fail(error.message);
  }
  fail('Unexpected failure.');
});
