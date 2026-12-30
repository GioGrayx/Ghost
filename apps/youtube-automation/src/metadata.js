import path from 'node:path';

export const TITLE_LIMIT = 100;
export const DESCRIPTION_LIMIT = 5000;
export const TAG_COUNT_LIMIT = 15;
export const TAG_CHARS_LIMIT = 500;
const FALLBACK_TITLE = 'Untitled video';
const DEFAULT_CATEGORY_ID = '22';

export const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.m4v', '.webm', '.mkv', '.avi']);

export const VIDEO_CONTENT_TYPES = new Map([
    ['.mp4', 'video/mp4'],
    ['.m4v', 'video/x-m4v'],
    ['.mov', 'video/quicktime'],
    ['.webm', 'video/webm'],
    ['.mkv', 'video/x-matroska'],
    ['.avi', 'video/x-msvideo']
]);

export const IMAGE_CONTENT_TYPES = new Map([
    ['.png', 'image/png'],
    ['.jpg', 'image/jpeg'],
    ['.jpeg', 'image/jpeg'],
    ['.webp', 'image/webp']
]);

export const PRIVACY_VALUES = ['public', 'unlisted', 'private'];

export function truncate(value, limit) {
    const characters = [...value];

    if (characters.length <= limit) {
        return value;
    }

    return characters.slice(0, limit).join('');
}

export function titleFromFilename(filename) {
    const withoutExtension = filename.slice(0, filename.length - path.extname(filename).length);
    const words = withoutExtension.split(/[-_\s]+/).filter(Boolean);
    const title = words
        .map(word => word.replace(/^([a-z])/, letter => letter.toUpperCase()))
        .join(' ')
        .trim();

    return title ? truncate(title, TITLE_LIMIT) : FALLBACK_TITLE;
}

export function tagsFromTitle(title) {
    const words = title
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter(word => [...word].length >= 3);
    const tags = [];
    let usedCharacters = 0;

    for (const tag of [...new Set(words)]) {
        if (tags.length >= TAG_COUNT_LIMIT) {
            break;
        }

        const nextLength = tags.length === 0 ? tag.length : usedCharacters + 1 + tag.length;

        if (nextLength > TAG_CHARS_LIMIT) {
            break;
        }

        tags.push(tag);
        usedCharacters = nextLength;
    }

    return tags;
}

export function hashtagsFromTags(tags) {
    return tags
        .slice(0, 3)
        .map(tag => `#${tag.replace(/[^\p{L}\p{N}]/gu, '')}`)
        .filter(hashtag => hashtag.length > 1);
}

export function buildDescription({title, tags, chapters}) {
    const sections = [`${title} — new video.`];

    if (chapters.length > 0) {
        sections.push(`Chapters\n${chapters.map(chapter => `${chapter.time} ${chapter.label}`).join('\n')}`);
    }

    const hashtags = hashtagsFromTags(tags);

    if (hashtags.length > 0) {
        sections.push(hashtags.join(' '));
    }

    return truncate(sections.join('\n\n'), DESCRIPTION_LIMIT);
}

/**
 * Metadata for a newly detected video. A `<video>.json` sidecar next to the
 * file overrides anything the automation would have guessed.
 */
export function buildMetadata({filename, sidecar}) {
    const suppliedTitle = typeof sidecar?.title === 'string' ? sidecar.title.trim() : '';
    const title = suppliedTitle ? truncate(suppliedTitle, TITLE_LIMIT) : titleFromFilename(filename);
    const suppliedTags = Array.isArray(sidecar?.tags)
        ? sidecar.tags.map(tag => String(tag).trim()).filter(Boolean).slice(0, TAG_COUNT_LIMIT)
        : [];
    const tags = suppliedTags.length > 0 ? suppliedTags : tagsFromTitle(title);
    const chapters = Array.isArray(sidecar?.chapters)
        ? sidecar.chapters.filter(chapter => chapter?.time && chapter?.label).map(chapter => ({
            time: String(chapter.time),
            label: String(chapter.label)
        }))
        : [];
    const description = typeof sidecar?.description === 'string' && sidecar.description.trim()
        ? truncate(sidecar.description, DESCRIPTION_LIMIT)
        : buildDescription({title, tags, chapters});
    const privacy = PRIVACY_VALUES.includes(sidecar?.privacy) ? sidecar.privacy : 'public';

    return {
        title,
        description,
        tags,
        categoryId: typeof sidecar?.categoryId === 'string' ? sidecar.categoryId : DEFAULT_CATEGORY_ID,
        privacy,
        madeForKids: sidecar?.madeForKids === true
    };
}

/** The first configured publishing slot strictly after `from`, in server local time. */
export function nextSlot({from, slotDays, slotHour}) {
    if (!Array.isArray(slotDays) || slotDays.length === 0) {
        throw new Error('slotDays must name at least one weekday');
    }

    for (let offset = 0; offset < 14; offset += 1) {
        const candidate = new Date(from);
        candidate.setDate(candidate.getDate() + offset);
        candidate.setHours(slotHour, 0, 0, 0);

        if (candidate.getTime() > from.getTime() && slotDays.includes(candidate.getDay())) {
            return candidate;
        }
    }

    throw new Error('No publishing slot found within two weeks');
}
