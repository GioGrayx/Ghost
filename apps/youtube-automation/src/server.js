import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {Store} from './store.js';
import {Pipeline} from './pipeline.js';
import {encrypt, loadKey} from './crypto.js';
import * as youtube from './youtube.js';
import {DESCRIPTION_LIMIT, PRIVACY_VALUES, TITLE_LIMIT, nextSlot, truncate} from './metadata.js';

const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const publicDir = path.join(rootDir, 'public');
const dataDir = process.env.DATA_DIR ?? path.join(rootDir, 'data');
const inboxDir = process.env.INBOX_DIR ?? path.join(rootDir, 'inbox');
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '0.0.0.0';
const oauthStateTtlMs = 10 * 60 * 1000;

const store = new Store({dataDir});
const encryptionKey = await loadKey(dataDir);
const pipeline = new Pipeline({store, inboxDir, encryptionKey});
const oauthStates = new Map();

const STATIC_FILES = new Map([
    ['/', {file: 'index.html', type: 'text/html; charset=utf-8'}],
    ['/index.html', {file: 'index.html', type: 'text/html; charset=utf-8'}],
    ['/app.js', {file: 'app.js', type: 'text/javascript; charset=utf-8'}],
    ['/styles.css', {file: 'styles.css', type: 'text/css; charset=utf-8'}]
]);

await store.load();
await pipeline.scanInbox();

const server = createServer(async (request, response) => {
    const url = new URL(request.url, `http://${request.headers.host ?? 'localhost'}`);

    try {
        if (request.method === 'GET' && STATIC_FILES.has(url.pathname)) {
            await sendStatic(response, STATIC_FILES.get(url.pathname));
            return;
        }

        if (url.pathname === '/api/state' && request.method === 'GET') {
            sendJson(response, 200, buildState(request));
            return;
        }

        if (url.pathname === '/api/scan' && request.method === 'POST') {
            const result = await pipeline.scanInbox();
            sendJson(response, 200, {...result, state: buildState(request)});
            return;
        }

        if (url.pathname === '/api/settings' && request.method === 'POST') {
            await updateSettings(await readJsonBody(request));
            sendJson(response, 200, buildState(request));
            return;
        }

        if (url.pathname === '/api/channel/disconnect' && request.method === 'POST') {
            store.state.channel = null;
            store.log('info', 'Disconnected the YouTube channel');
            await store.save();
            sendJson(response, 200, buildState(request));
            return;
        }

        if (url.pathname === '/auth/youtube' && request.method === 'GET') {
            await startAuthorization(request, response);
            return;
        }

        if (url.pathname === '/auth/youtube/callback' && request.method === 'GET') {
            await finishAuthorization(request, response, url);
            return;
        }

        const jobRoute = /^\/api\/jobs\/([\w-]+)(?:\/(schedule|upload|retry|unschedule))?$/.exec(url.pathname);

        if (jobRoute) {
            await handleJobRoute(request, response, jobRoute[1], jobRoute[2] ?? null);
            return;
        }

        sendJson(response, 404, {error: 'Not found'});
    } catch (error) {
        sendJson(response, 400, {error: error.message});
    }
});

server.listen(port, host, () => {
    console.log(`YouTube automation console listening on http://${host}:${port}`);
});

setInterval(() => {
    pipeline.scanInbox().catch(error => console.error('Inbox scan failed', error));
}, 60_000).unref();

setInterval(() => {
    pipeline.tick().catch(error => console.error('Scheduler tick failed', error));
}, 15_000).unref();

async function handleJobRoute(request, response, jobId, action) {
    const job = store.state.jobs[jobId];

    if (!job) {
        sendJson(response, 404, {error: 'Unknown video'});
        return;
    }

    if (request.method === 'PATCH' && !action) {
        await updateJob(job, await readJsonBody(request));
        sendJson(response, 200, buildState(request));
        return;
    }

    if (request.method === 'DELETE' && !action) {
        delete store.state.jobs[jobId];
        store.log('info', `Removed ${job.filename} from the queue — the file is still in the inbox`);
        await store.save();
        sendJson(response, 200, buildState(request));
        return;
    }

    if (request.method !== 'POST' || !action) {
        sendJson(response, 405, {error: 'Method not allowed'});
        return;
    }

    if (action === 'schedule') {
        const body = await readJsonBody(request);
        const publishAt = new Date(body.publishAt);

        if (Number.isNaN(publishAt.getTime())) {
            throw new Error('Pick a valid publishing date and time');
        }

        job.publishAt = publishAt.toISOString();
        job.status = 'scheduled';
        job.attempts = 0;
        job.error = null;
        job.retryAt = null;
        store.log('info', `“${job.metadata.title}” scheduled for ${job.publishAt}`);
        await store.save();
        sendJson(response, 200, buildState(request));
        return;
    }

    if (action === 'unschedule') {
        if (job.status === 'published') {
            throw new Error('This video is already published');
        }

        job.publishAt = null;
        job.status = 'ready';
        await store.save();
        sendJson(response, 200, buildState(request));
        return;
    }

    if (action === 'retry') {
        job.attempts = 0;
        job.error = null;
        job.retryAt = null;
        job.status = job.publishAt ? 'scheduled' : 'ready';
        await store.save();
        sendJson(response, 200, buildState(request));
        return;
    }

    if (action === 'upload') {
        const uploaded = await pipeline.upload(jobId, {immediate: true});
        sendJson(response, 200, {...buildState(request), uploaded});
        return;
    }

    sendJson(response, 404, {error: 'Not found'});
}

async function updateJob(job, body) {
    if (typeof body.title === 'string') {
        const title = body.title.trim();

        if (!title) {
            throw new Error('A video needs a title');
        }

        job.metadata.title = truncate(title, TITLE_LIMIT);
    }

    if (typeof body.description === 'string') {
        job.metadata.description = truncate(body.description, DESCRIPTION_LIMIT);
    }

    if (Array.isArray(body.tags)) {
        job.metadata.tags = body.tags
            .map(tag => String(tag).trim())
            .filter(Boolean)
            .slice(0, 15);
    }

    if (PRIVACY_VALUES.includes(body.privacy)) {
        job.metadata.privacy = body.privacy;
    }

    if (typeof body.madeForKids === 'boolean') {
        job.metadata.madeForKids = body.madeForKids;
    }

    // A published video keeps its publishing state: editing it must not queue
    // the same file for a second upload.
    if (job.status === 'published') {
        await store.save();
        return;
    }

    if (body.publishAt === null) {
        job.publishAt = null;
        job.status = 'ready';
    } else if (typeof body.publishAt === 'string') {
        const publishAt = new Date(body.publishAt);

        if (Number.isNaN(publishAt.getTime())) {
            throw new Error('Pick a valid publishing date and time');
        }

        job.publishAt = publishAt.toISOString();
        job.status = 'scheduled';
        job.attempts = 0;
        job.error = null;
        job.retryAt = null;
    }

    await store.save();
}

async function updateSettings(body) {
    const settings = store.state.settings;

    if (Array.isArray(body.slotDays)) {
        const days = [...new Set(body.slotDays.map(Number))].filter(day => Number.isInteger(day) && day >= 0 && day <= 6);

        if (days.length === 0) {
            throw new Error('Pick at least one publishing day');
        }

        settings.slotDays = days.sort();
    }

    if (body.slotHour !== undefined) {
        const hour = Number(body.slotHour);

        if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
            throw new Error('Publishing hour must be between 0 and 23');
        }

        settings.slotHour = hour;
    }

    if (typeof body.autoSchedule === 'boolean') {
        settings.autoSchedule = body.autoSchedule;
    }

    store.log('info', `Publishing calendar updated: ${settings.slotDays.join(', ')} at ${settings.slotHour}:00`);
    await store.save();
}

async function startAuthorization(request, response) {
    if (pipeline.dryRun) {
        throw new Error('Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET, then restart the app');
    }

    const state = randomBytes(16).toString('hex');
    oauthStates.set(state, Date.now());
    const redirectUri = `${resolveBaseUrl(request)}/auth/youtube/callback`;

    response.writeHead(302, {
        Location: youtube.buildAuthorizeUrl({clientId: pipeline.clientId, redirectUri, state})
    });
    response.end();
}

async function finishAuthorization(request, response, url) {
    const state = url.searchParams.get('state');
    const code = url.searchParams.get('code');
    const denied = url.searchParams.get('error');
    const issuedAt = oauthStates.get(state);
    oauthStates.delete(state);

    if (!issuedAt || Date.now() - issuedAt > oauthStateTtlMs) {
        throw new Error('This connect link expired — start the connection again');
    }

    if (denied) {
        redirectTo(response, `/?error=${encodeURIComponent('Google access was declined')}`);
        return;
    }

    if (!code) {
        throw new Error('Google did not return an authorization code');
    }

    const redirectUri = `${resolveBaseUrl(request)}/auth/youtube/callback`;
    const tokens = await youtube.exchangeCode({
        clientId: pipeline.clientId,
        clientSecret: pipeline.clientSecret,
        code,
        redirectUri
    });
    const channel = await youtube.fetchChannel(tokens.accessToken);

    store.state.channel = {
        id: channel.id,
        title: channel.title,
        avatarUrl: channel.avatarUrl,
        subscribers: channel.subscribers,
        videos: channel.videos,
        connectedAt: new Date().toISOString(),
        tokens: {
            refreshToken: encrypt(encryptionKey, tokens.refreshToken),
            accessToken: encrypt(encryptionKey, tokens.accessToken),
            expiresAt: tokens.expiresAt
        }
    };
    store.log('success', `Connected YouTube channel “${channel.title}”`);
    await store.save();
    redirectTo(response, '/?connected=1');
}

function buildState(request) {
    const state = store.state;
    const settings = state.settings;
    let nextSlotPreview = null;

    try {
        nextSlotPreview = nextSlot({
            from: new Date(),
            slotDays: settings.slotDays,
            slotHour: settings.slotHour
        }).toISOString();
    } catch {
        nextSlotPreview = null;
    }

    return {
        channel: state.channel
            ? {
                id: state.channel.id,
                title: state.channel.title,
                avatarUrl: state.channel.avatarUrl,
                subscribers: state.channel.subscribers,
                videos: state.channel.videos,
                connectedAt: state.channel.connectedAt
            }
            : null,
        jobs: Object.values(state.jobs).sort((first, second) => new Date(second.createdAt) - new Date(first.createdAt)),
        settings,
        log: state.log.slice(0, 60),
        dryRun: pipeline.dryRun,
        credentialsConfigured: Boolean(pipeline.clientId && pipeline.clientSecret),
        inboxDir,
        redirectUri: `${resolveBaseUrl(request)}/auth/youtube/callback`,
        nextSlotPreview
    };
}

function resolveBaseUrl(request) {
    const configured = process.env.PUBLIC_BASE_URL;

    if (configured) {
        return configured.replace(/\/+$/, '');
    }

    if (request.headers.origin) {
        return request.headers.origin;
    }

    if (request.headers.referer) {
        try {
            return new URL(request.headers.referer).origin;
        } catch {
            // A malformed referer falls through to the forwarded host.
        }
    }

    const protocol = request.headers['x-forwarded-proto'] ?? 'http';
    const hostHeader = request.headers['x-forwarded-host'] ?? request.headers.host;

    return `${protocol}://${hostHeader}`;
}

function sendJson(response, status, payload) {
    const body = JSON.stringify(payload);
    response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
    });
    response.end(body);
}

function redirectTo(response, location) {
    response.writeHead(302, {Location: location});
    response.end();
}

async function sendStatic(response, entry) {
    const body = await readFile(path.join(publicDir, entry.file));
    response.writeHead(200, {
        'Content-Type': entry.type,
        'Cache-Control': 'no-store'
    });
    response.end(body);
}

async function readJsonBody(request) {
    const chunks = [];

    for await (const chunk of request) {
        chunks.push(chunk);
    }

    const raw = Buffer.concat(chunks).toString('utf8');

    if (!raw) {
        return {};
    }

    if (raw.length > 1_000_000) {
        throw new Error('Request body is too large');
    }

    return JSON.parse(raw);
}
