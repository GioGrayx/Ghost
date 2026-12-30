import {open, readFile} from 'node:fs/promises';

const AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DATA_API = 'https://www.googleapis.com/youtube/v3';
const UPLOAD_API = 'https://www.googleapis.com/upload/youtube/v3';
const CHUNK_SIZE = 8 * 1024 * 1024;

export const SCOPES = [
    'https://www.googleapis.com/auth/youtube.upload',
    'https://www.googleapis.com/auth/youtube.readonly'
];

export function buildAuthorizeUrl({clientId, redirectUri, state}) {
    const url = new URL(AUTHORIZE_URL);
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', SCOPES.join(' '));
    url.searchParams.set('access_type', 'offline');
    url.searchParams.set('prompt', 'consent');
    url.searchParams.set('include_granted_scopes', 'true');
    url.searchParams.set('state', state);

    return url.toString();
}

export async function exchangeCode({clientId, clientSecret, code, redirectUri}) {
    const payload = await requestToken({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code'
    });

    if (!payload.refresh_token) {
        throw new Error('Google returned no refresh token — remove this app from your Google account permissions and connect again');
    }

    return {
        refreshToken: payload.refresh_token,
        accessToken: payload.access_token,
        expiresAt: Date.now() + (payload.expires_in ?? 3600) * 1000
    };
}

export async function refreshAccessToken({clientId, clientSecret, refreshToken}) {
    const payload = await requestToken({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token'
    });

    return {
        accessToken: payload.access_token,
        expiresAt: Date.now() + (payload.expires_in ?? 3600) * 1000
    };
}

export async function fetchChannel(accessToken) {
    const url = new URL(`${DATA_API}/channels`);
    url.searchParams.set('part', 'snippet,statistics');
    url.searchParams.set('mine', 'true');

    const response = await fetch(url, {headers: {Authorization: `Bearer ${accessToken}`}});
    const payload = await readJson(response);

    if (!response.ok) {
        throw new Error(describeError(payload, 'Could not read the YouTube channel'));
    }

    const channel = payload.items?.[0];

    if (!channel) {
        throw new Error('This Google account has no YouTube channel');
    }

    return {
        id: channel.id,
        title: channel.snippet.title,
        avatarUrl: channel.snippet.thumbnails?.default?.url ?? null,
        subscribers: Number(channel.statistics?.subscriberCount ?? 0),
        videos: Number(channel.statistics?.videoCount ?? 0)
    };
}

/**
 * Resumable upload: YouTube hands back a session URL, then the file is sent in
 * chunks so an interrupted transfer continues instead of starting over.
 */
export async function uploadVideo({accessToken, filePath, size, contentType, metadata}) {
    if (size <= 0) {
        throw new Error('The video file is empty');
    }

    const session = await fetch(`${UPLOAD_API}/videos?uploadType=resumable&part=snippet,status`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json; charset=UTF-8',
            'X-Upload-Content-Length': String(size),
            'X-Upload-Content-Type': contentType
        },
        body: JSON.stringify({
            snippet: {
                title: metadata.title,
                description: metadata.description,
                tags: metadata.tags,
                categoryId: metadata.categoryId
            },
            status: {
                privacyStatus: metadata.privacyStatus,
                selfDeclaredMadeForKids: metadata.madeForKids,
                embeddable: true
            }
        })
    });

    if (!session.ok) {
        throw new Error(describeError(await readJson(session), 'YouTube refused to start the upload'));
    }

    const uploadUrl = session.headers.get('location');

    if (!uploadUrl) {
        throw new Error('YouTube did not return an upload URL');
    }

    const handle = await open(filePath, 'r');

    try {
        let offset = 0;

        while (offset < size) {
            const length = Math.min(CHUNK_SIZE, size - offset);
            const chunk = Buffer.alloc(length);
            await handle.read(chunk, 0, length, offset);
            const end = offset + length - 1;

            const response = await fetch(uploadUrl, {
                method: 'PUT',
                headers: {
                    'Content-Type': contentType,
                    'Content-Range': `bytes ${offset}-${end}/${size}`
                },
                body: chunk
            });

            if (response.status === 308) {
                offset = resumeOffset(response, end + 1);
                continue;
            }

            const payload = await readJson(response);

            if (!response.ok) {
                throw new Error(describeError(payload, `YouTube rejected the upload (${response.status})`));
            }

            if (!payload.id) {
                throw new Error('YouTube accepted the upload without returning a video id');
            }

            return payload;
        }
    } finally {
        await handle.close();
    }

    throw new Error('The upload ended without a response from YouTube');
}

export async function setThumbnail({accessToken, videoId, filePath, contentType}) {
    const image = await readFile(filePath);
    const response = await fetch(`${UPLOAD_API}/thumbnails/set?videoId=${encodeURIComponent(videoId)}`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': contentType
        },
        body: image
    });

    if (!response.ok) {
        throw new Error(describeError(await readJson(response), 'YouTube rejected the thumbnail'));
    }
}

async function requestToken(params) {
    const response = await fetch(TOKEN_URL, {
        method: 'POST',
        headers: {'Content-Type': 'application/x-www-form-urlencoded'},
        body: new URLSearchParams(params)
    });
    const payload = await readJson(response);

    if (!response.ok) {
        throw new Error(describeError(payload, 'Google rejected the token request'));
    }

    return payload;
}

async function readJson(response) {
    const text = await response.text();

    if (!text) {
        return {};
    }

    try {
        return JSON.parse(text);
    } catch {
        return {error: {message: text.slice(0, 300)}};
    }
}

function describeError(payload, fallback) {
    const message = payload?.error?.message ?? payload?.error_description ?? payload?.error;

    return typeof message === 'string' && message ? message : fallback;
}

function resumeOffset(response, fallback) {
    const range = response.headers.get('range');
    const match = range ? /bytes=0-(\d+)/.exec(range) : null;

    return match ? Number(match[1]) + 1 : fallback;
}
