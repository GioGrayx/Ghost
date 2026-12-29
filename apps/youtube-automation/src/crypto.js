import {createCipheriv, createDecipheriv, randomBytes} from 'node:crypto';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';

const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;

/**
 * OAuth tokens grant upload access to the channel, so they are encrypted at
 * rest. `TOKEN_ENCRYPTION_KEY` (64 hex characters) wins when set; otherwise a
 * key is generated next to the state file, which only protects tokens from a
 * leaked state copy, not from access to the data directory.
 */
export async function loadKey(dataDir) {
    const configuredKey = process.env.TOKEN_ENCRYPTION_KEY;

    if (configuredKey) {
        const key = Buffer.from(configuredKey, 'hex');

        if (key.length !== KEY_BYTES) {
            throw new Error('TOKEN_ENCRYPTION_KEY must be 64 hex characters (32 bytes)');
        }

        return key;
    }

    const keyFile = path.join(dataDir, 'encryption.key');

    try {
        const stored = Buffer.from((await readFile(keyFile, 'utf8')).trim(), 'hex');

        if (stored.length !== KEY_BYTES) {
            throw new Error(`${keyFile} does not hold a 32 byte key`);
        }

        return stored;
    } catch (error) {
        if (error.code !== 'ENOENT') {
            throw error;
        }

        await mkdir(dataDir, {recursive: true});
        const generated = randomBytes(KEY_BYTES);
        await writeFile(keyFile, generated.toString('hex'), {mode: 0o600});

        return generated;
    }
}

export function encrypt(key, plaintext) {
    const iv = randomBytes(12);
    const cipher = createCipheriv(ALGORITHM, key, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);

    return [iv, cipher.getAuthTag(), encrypted].map(part => part.toString('base64')).join('.');
}

export function decrypt(key, payload) {
    const [iv, authTag, encrypted] = payload.split('.').map(part => Buffer.from(part, 'base64'));
    const decipher = createDecipheriv(ALGORITHM, key, iv);
    decipher.setAuthTag(authTag);

    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
}
