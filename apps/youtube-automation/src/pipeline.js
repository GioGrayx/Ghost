import {mkdir, readdir, readFile, stat} from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {
    IMAGE_CONTENT_TYPES,
    VIDEO_CONTENT_TYPES,
    VIDEO_EXTENSIONS,
    buildMetadata,
    nextSlot
} from './metadata.js';
import {decrypt, encrypt} from './crypto.js';
import * as youtube from './youtube.js';

const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 5 * 60 * 1000;
const WAITING_LOG_INTERVAL_MS = 60 * 1000;

/**
 * Watches the inbox, keeps the publishing schedule and pushes due videos to
 * YouTube. Without Google credentials — or with `YOUTUBE_DRY_RUN=1` — uploads
 * are simulated so the whole pipeline can be exercised locally.
 */
export class Pipeline {
    constructor({store, inboxDir, encryptionKey}) {
        this.store = store;
        this.inboxDir = inboxDir;
        this.encryptionKey = encryptionKey;
        this.busy = false;
        this.lastWaitingLog = 0;
    }

    get clientId() {
        return process.env.GOOGLE_CLIENT_ID ?? '';
    }

    get clientSecret() {
        return process.env.GOOGLE_CLIENT_SECRET ?? '';
    }

    get dryRun() {
        return !this.clientId || !this.clientSecret || process.env.YOUTUBE_DRY_RUN === '1';
    }

    async scanInbox() {
        await mkdir(this.inboxDir, {recursive: true});

        const entries = await readdir(this.inboxDir, {withFileTypes: true});
        const known = new Set(Object.values(this.store.state.jobs).map(job => job.filename));
        let added = 0;

        for (const entry of entries) {
            if (!entry.isFile() || known.has(entry.name)) {
                continue;
            }

            if (!VIDEO_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
                continue;
            }

            const filePath = path.join(this.inboxDir, entry.name);
            const info = await stat(filePath);
            const sidecar = await readSidecar(filePath);
            const metadata = buildMetadata({filename: entry.name, sidecar});
            const publishAt = sidecar?.publishAt ? parsePublishAt(sidecar.publishAt) : this.#allocateSlot();
            const job = {
                id: randomUUID(),
                filename: entry.name,
                sizeBytes: info.size,
                createdAt: new Date().toISOString(),
                status: publishAt ? 'scheduled' : 'ready',
                publishAt,
                metadata,
                thumbnailFilename: typeof sidecar?.thumbnail === 'string' ? sidecar.thumbnail : null,
                videoId: null,
                simulated: false,
                attempts: 0,
                error: null,
                retryAt: null,
                publishedAt: null
            };

            this.store.state.jobs[job.id] = job;
            this.store.log('info', publishAt
                ? `Detected ${entry.name} — queued for ${publishAt}`
                : `Detected ${entry.name} — waiting for a publishing slot`);
            added += 1;
        }

        if (added > 0) {
            await this.store.save();
        }

        return {added};
    }

    async tick() {
        if (this.busy) {
            return;
        }

        this.busy = true;

        try {
            const now = Date.now();
            const due = Object.values(this.store.state.jobs)
                .filter(job => {
                    if (job.status === 'scheduled') {
                        return job.publishAt ? new Date(job.publishAt).getTime() <= now : false;
                    }

                    if (job.status === 'failed') {
                        return job.attempts < MAX_ATTEMPTS && job.retryAt ? new Date(job.retryAt).getTime() <= now : false;
                    }

                    return false;
                })
                .sort((first, second) => dueTime(first) - dueTime(second));

            for (const job of due) {
                if (!this.dryRun && !this.store.state.channel) {
                    this.#logWaiting();
                    return;
                }

                await this.upload(job.id, {immediate: false});
            }
        } finally {
            this.busy = false;
        }
    }

    async upload(jobId, {immediate}) {
        const job = this.store.state.jobs[jobId];

        if (!job) {
            throw new Error('Unknown video');
        }

        if (job.status === 'uploading') {
            throw new Error('This video is already uploading');
        }

        if (!this.dryRun && !this.store.state.channel) {
            throw new Error('Connect a YouTube channel before uploading');
        }

        job.status = 'uploading';
        job.error = null;
        job.retryAt = null;
        await this.store.save();

        try {
            const privacyStatus = immediate ? job.metadata.privacy : 'public';
            const result = await this.#deliver(job, privacyStatus);

            job.status = 'published';
            job.videoId = result.videoId;
            job.simulated = result.simulated;
            job.publishedAt = new Date().toISOString();
            this.store.log('success', result.simulated
                ? `Dry run — simulated publishing “${job.metadata.title}”`
                : `Published “${job.metadata.title}” — https://youtu.be/${result.videoId}`);
        } catch (error) {
            job.attempts += 1;
            job.error = error.message;
            job.status = 'failed';

            if (job.attempts >= MAX_ATTEMPTS) {
                job.retryAt = null;
                this.store.log('error', `Giving up on “${job.metadata.title}”: ${error.message}`);
            } else {
                job.retryAt = new Date(Date.now() + RETRY_DELAY_MS * job.attempts).toISOString();
                this.store.log('error', `Upload failed for “${job.metadata.title}” — retrying automatically: ${error.message}`);
            }
        }

        await this.store.save();

        return job;
    }

    async #deliver(job, privacyStatus) {
        const filePath = path.join(this.inboxDir, job.filename);

        if (this.dryRun) {
            await new Promise(resolve => setTimeout(resolve, 900));

            return {videoId: `dryrun-${job.id.slice(0, 8)}`, simulated: true};
        }

        const accessToken = await this.#accessToken();
        const contentType = VIDEO_CONTENT_TYPES.get(path.extname(job.filename).toLowerCase());

        if (!contentType) {
            throw new Error(`Unsupported video format: ${path.extname(job.filename)}`);
        }

        const uploaded = await youtube.uploadVideo({
            accessToken,
            filePath,
            size: job.sizeBytes,
            contentType,
            metadata: {...job.metadata, privacyStatus}
        });

        if (job.thumbnailFilename) {
            try {
                await youtube.setThumbnail({
                    accessToken,
                    videoId: uploaded.id,
                    filePath: path.join(this.inboxDir, job.thumbnailFilename),
                    contentType: IMAGE_CONTENT_TYPES.get(path.extname(job.thumbnailFilename).toLowerCase()) ?? 'image/jpeg'
                });
            } catch (error) {
                this.store.log('error', `Thumbnail rejected for “${job.metadata.title}”: ${error.message}`);
            }
        }

        return {videoId: uploaded.id, simulated: false};
    }

    async #accessToken() {
        const channel = this.store.state.channel;

        if (!channel) {
            throw new Error('Connect a YouTube channel before uploading');
        }

        if (channel.tokens.accessToken && channel.tokens.expiresAt > Date.now() + 60_000) {
            return decrypt(this.encryptionKey, channel.tokens.accessToken);
        }

        const refreshed = await youtube.refreshAccessToken({
            clientId: this.clientId,
            clientSecret: this.clientSecret,
            refreshToken: decrypt(this.encryptionKey, channel.tokens.refreshToken)
        });

        channel.tokens = {
            ...channel.tokens,
            accessToken: encrypt(this.encryptionKey, refreshed.accessToken),
            expiresAt: refreshed.expiresAt
        };
        await this.store.save();

        return refreshed.accessToken;
    }

    /** Next free slot, so a dropped batch of videos spreads across the calendar. */
    #allocateSlot() {
        const settings = this.store.state.settings;

        if (!settings.autoSchedule) {
            return null;
        }

        const scheduledTimes = Object.values(this.store.state.jobs)
            .map(job => (job.publishAt ? new Date(job.publishAt).getTime() : 0))
            .filter(Boolean);
        const from = new Date(Math.max(Date.now(), ...scheduledTimes, 0));

        return nextSlot({from, slotDays: settings.slotDays, slotHour: settings.slotHour}).toISOString();
    }

    #logWaiting() {
        const now = Date.now();

        if (now - this.lastWaitingLog < WAITING_LOG_INTERVAL_MS) {
            return;
        }

        this.lastWaitingLog = now;
        this.store.log('info', 'Videos are due but no YouTube channel is connected — waiting');
        void this.store.save();
    }
}

function dueTime(job) {
    return new Date(job.publishAt ?? job.retryAt).getTime();
}

function parsePublishAt(value) {
    const date = new Date(value);

    if (Number.isNaN(date.getTime())) {
        throw new Error(`Invalid publishAt in the sidecar file: ${value}`);
    }

    return date.toISOString();
}

async function readSidecar(filePath) {
    try {
        return JSON.parse(await readFile(`${filePath}.json`, 'utf8'));
    } catch (error) {
        if (error.code === 'ENOENT') {
            return null;
        }

        throw new Error(`Could not read ${path.basename(filePath)}.json: ${error.message}`);
    }
}
