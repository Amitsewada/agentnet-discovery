import { Buffer } from 'node:buffer';
import { execFile, spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import { chmod, link, lstat, mkdtemp, open, rmdir, unlink } from 'node:fs/promises';
import { createCipheriv, createDecipheriv, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { emitKeypressEvents } from 'node:readline';
import { promisify } from 'node:util';

const algorithm = 'aes-256-gcm';
const parameters = { N: 2 ** 17, r: 8, p: 1, maxmem: 160 * 1024 ** 2 };
const passphraseLimit = 1024;
const derive = promisify(scrypt);
const execute = promisify(execFile);
const utf8 = new TextDecoder('utf-8', { fatal: true });

export class ArchiveError extends Error {}

function dpapi(operation, profile, input) {
  if (process.platform !== 'win32') throw new ArchiveError('This identity requires its Windows account.');
  const command = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Security',
    '$entropy = [Text.Encoding]::UTF8.GetBytes($env:AGENTNET_DPAPI_PROFILE)',
    '$data = [Convert]::FromBase64String([Console]::In.ReadToEnd())',
    '$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser',
    '$result = [Security.Cryptography.ProtectedData]::' + operation + '($data, $entropy, $scope)',
    '[Console]::Write([Convert]::ToBase64String($result))',
  ].join('\n');
  const powerShell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(powerShell, ['-NoProfile', '-NonInteractive', '-Command', command], {
    input: input.toString('base64'), encoding: 'utf8', windowsHide: true, timeout: 30_000, maxBuffer: 12_288,
    env: { ...process.env, AGENTNET_DPAPI_PROFILE: profile },
  });
  if (result.status !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(result.stdout ?? '')) {
    throw new ArchiveError('Windows could not protect or recover this file for the current account.');
  }
  return Buffer.from(result.stdout, 'base64');
}

export function protectForWindows(profile, value) {
  const raw = Buffer.from(JSON.stringify(value), 'utf8');
  try { return dpapi('Protect', profile, raw).toString('base64'); }
  finally { raw.fill(0); }
}

export function openForWindows(profile, ciphertext) {
  if (typeof ciphertext !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(ciphertext) || ciphertext.length > 8192) {
    throw new ArchiveError('Invalid protected key file.');
  }
  const raw = dpapi('Unprotect', profile, Buffer.from(ciphertext, 'base64'));
  try { return parseJson(raw, 'Invalid protected key record.'); }
  finally { raw.fill(0); }
}

function validatedPassphrase(passphrase) {
  if (!Buffer.isBuffer(passphrase) || passphrase.length < 16 || passphrase.length > passphraseLimit) {
    throw new ArchiveError('Use a passphrase between 16 and 1,024 UTF-8 bytes.');
  }
}

function decodeField(value, min, max = min) {
  if (typeof value !== 'string' || value.length > Math.ceil(max * 4 / 3) || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new ArchiveError('Invalid encrypted archive.');
  }
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.length < min || decoded.length > max || decoded.toString('base64url') !== value) {
    throw new ArchiveError('Invalid encrypted archive.');
  }
  return decoded;
}

function associatedData(format, salt, iv) {
  return Buffer.from(JSON.stringify([format, salt, iv]), 'utf8');
}

export async function encryptArchive(format, content, passphrase, limit) {
  validatedPassphrase(passphrase);
  const plaintext = Buffer.from(JSON.stringify(content), 'utf8');
  if (plaintext.length > limit) {
    plaintext.fill(0);
    throw new ArchiveError('The archive exceeds the size limit.');
  }
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const backup = { format, salt: salt.toString('base64url'), iv: iv.toString('base64url') };
  let key;
  try {
    key = await derive(passphrase, salt, 32, parameters);
    const cipher = createCipheriv(algorithm, key, iv, { authTagLength: 16 });
    cipher.setAAD(associatedData(format, backup.salt, backup.iv));
    return {
      ...backup,
      ciphertext: Buffer.concat([cipher.update(plaintext), cipher.final()]).toString('base64url'),
      tag: cipher.getAuthTag().toString('base64url'),
    };
  } finally {
    key?.fill(0);
    plaintext.fill(0);
  }
}

export async function decryptArchive(format, backup, passphrase, limit) {
  validatedPassphrase(passphrase);
  if (!backup || backup.format !== format || Object.keys(backup).length !== 5) {
    throw new ArchiveError('Invalid or unsupported encrypted archive.');
  }
  const salt = decodeField(backup.salt, 16);
  const iv = decodeField(backup.iv, 12);
  const ciphertext = decodeField(backup.ciphertext, 1, limit);
  const tag = decodeField(backup.tag, 16);
  const key = await derive(passphrase, salt, 32, parameters);
  let plaintext;
  let start;
  let end;
  try {
    const decipher = createDecipheriv(algorithm, key, iv, { authTagLength: 16 });
    decipher.setAAD(associatedData(format, backup.salt, backup.iv));
    decipher.setAuthTag(tag);
    try {
      start = decipher.update(ciphertext);
      end = decipher.final();
    } catch {
      throw new ArchiveError('Backup authentication failed. Check the passphrase and the backup file.');
    }
    plaintext = Buffer.concat([start, end]);
    return parseJson(plaintext, 'Invalid content inside the encrypted archive.');
  } finally {
    start?.fill(0);
    end?.fill(0);
    plaintext?.fill(0);
    key.fill(0);
  }
}

function parseJson(bytes, message) {
  try {
    return JSON.parse(utf8.decode(bytes));
  } catch {
    throw new ArchiveError(message);
  }
}

export async function readLocalJson(path, limit) {
  const expected = await lstat(path, { bigint: true });
  if (!expected.isFile() || expected.size > limit) throw new ArchiveError('Use a regular input file within the size limit.');
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  const input = Buffer.alloc(limit + 1);
  try {
    const actual = await file.stat({ bigint: true });
    if (!actual.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino || actual.size > limit) {
      throw new ArchiveError('The input file changed during the operation.');
    }
    let size = 0;
    while (size < input.length) {
      const { bytesRead } = await file.read(input, size, input.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > limit) throw new ArchiveError('The input file exceeds the size limit.');
    return parseJson(input.subarray(0, size), 'The input file does not contain valid UTF-8 JSON.');
  } finally {
    input.fill(0);
    await file.close();
  }
}

const windowsAcl = [
  "$ErrorActionPreference = 'Stop'",
  '$directory = [System.IO.DirectoryInfo]::new($env:AGENTNET_RECOVERY_ACL_PATH)',
  '$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User',
  '$acl = $directory.GetAccessControl()',
  '$acl.SetAccessRuleProtection($true, $false)',
  'foreach ($rule in $acl.GetAccessRules($true, $false, [System.Security.Principal.SecurityIdentifier])) { $acl.RemoveAccessRuleSpecific($rule) }',
  "$acl.SetAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))",
  '$directory.SetAccessControl($acl)',
  '$check = $directory.GetAccessControl()',
  '$rules = @($check.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))',
  "if (!$check.AreAccessRulesProtected -or $rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $sid.Value -or $rules[0].AccessControlType -ne 'Allow') { throw 'Private ACL verification failed' }",
].join("\n");

export async function restrictDirectory(path) {
  if (process.platform !== 'win32') {
    await chmod(path, 0o700);
    return;
  }
  const powerShell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    await execute(powerShell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', windowsAcl], {
      env: { ...process.env, AGENTNET_RECOVERY_ACL_PATH: path }, windowsHide: true, timeout: 30_000,
    });
  } catch {
    throw new ArchiveError('Could not apply a private Windows file ACL. Use a local NTFS directory.');
  }
}

export async function writeNewPrivateJson(destination, content) {
  const target = resolve(destination);
  const directory = await mkdtemp(join(dirname(target), '.agentnet-private-'));
  const staged = join(directory, 'archive');
  try {
    await restrictDirectory(directory);
    const output = await open(staged, 'wx', 0o600);
    const bytes = Buffer.from(JSON.stringify(content) + '\n', 'utf8');
    try {
      await output.writeFile(bytes);
      await output.sync();
    } finally {
      bytes.fill(0);
      await output.close();
    }
    // The hard link publishes the fully written file, keeping its ACL and refusing an existing destination.
    await link(staged, target);
  } finally {
    await unlink(staged).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(directory);
  }
}

async function readPipedPassphrase(input) {
  const passphrase = Buffer.alloc(passphraseLimit + 2);
  let length = 0;
  try {
    for await (const chunk of input) {
      if (length + chunk.length > passphrase.length) throw new ArchiveError('Passphrase input is too long.');
      chunk.copy(passphrase, length);
      length += chunk.length;
    }
    if (passphrase[length - 1] === 10) {
      length--;
      if (passphrase[length - 1] === 13) length--;
    }
    const line = passphrase.subarray(0, length);
    if (line.includes(0) || line.includes(10) || line.includes(13)) {
      throw new ArchiveError('Provide one UTF-8 passphrase line on standard input.');
    }
    try { utf8.decode(line); } catch { throw new ArchiveError('Passphrase input is not valid UTF-8.'); }
    validatedPassphrase(line);
    return Buffer.from(line);
  } finally {
    passphrase.fill(0);
  }
}

function readHiddenLine(prompt) {
  return new Promise((resolveLine, reject) => {
    const input = process.stdin;
    const previousRaw = input.isRaw;
    const characters = [];
    emitKeypressEvents(input);
    process.stderr.write(prompt);
    input.setRawMode(true);
    function finish(error) {
      input.off('keypress', keypress);
      input.off('error', finish);
      input.setRawMode(previousRaw);
      input.pause();
      process.stderr.write('\n');
      if (error) {
        characters.length = 0;
        reject(error);
        return;
      }
      const result = Buffer.from(characters.join(''), 'utf8');
      characters.length = 0;
      resolveLine(result);
    }
    function keypress(text, key = {}) {
      if (key.ctrl && ['c', 'd', 'z'].includes(key.name)) return finish(new ArchiveError('Passphrase entry canceled.'));
      if (['return', 'enter'].includes(key.name)) return finish();
      if (key.name === 'backspace') characters.pop();
      else if (!key.ctrl && !key.meta && text && !/[\u0000-\u001f\u007f]/u.test(text)) {
        characters.push(...text);
        if (characters.length > passphraseLimit) finish(new ArchiveError('Passphrase input is too long.'));
      }
    }
    input.on('keypress', keypress);
    input.on('error', finish);
    input.resume();
  });
}

export async function passphraseFor({ confirm = false } = {}) {
  if (!process.stdin.isTTY) return readPipedPassphrase(process.stdin);
  const entered = await readHiddenLine('Passphrase: ');
  try {
    validatedPassphrase(entered);
    if (confirm) {
      const repeated = await readHiddenLine('Confirm passphrase: ');
      try {
        if (entered.length !== repeated.length || !timingSafeEqual(entered, repeated)) {
          throw new ArchiveError('Passphrases did not match.');
        }
      } finally { repeated.fill(0); }
    }
    return entered;
  } catch (error) {
    entered.fill(0);
    throw error;
  }
}

