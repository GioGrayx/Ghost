import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {
    buildDescription,
    buildMetadata,
    nextSlot,
    tagsFromTitle,
    titleFromFilename,
    truncate
} from '../src/metadata.js';

describe('titleFromFilename', () => {
    it('turns a filename into a readable title', () => {
        assert.equal(titleFromFilename('my-first-video.mp4'), 'My First Video');
        assert.equal(titleFromFilename('Ghost_2.0_release-notes.webm'), 'Ghost 2.0 Release Notes');
    });

    it('falls back when the filename has no words', () => {
        assert.equal(titleFromFilename('---.mp4'), 'Untitled video');
    });
});

describe('tagsFromTitle', () => {
    it('deduplicates, drops short words and keeps the character budget', () => {
        assert.deepEqual(tagsFromTitle('Ghost CMS and Ghost CMS tips'), ['ghost', 'cms', 'and', 'tips']);
    });

    it('never exceeds the 500 character tag budget', () => {
        const tags = tagsFromTitle(Array.from({length: 40}, () => 'averylongtagname').join(' '));
        const total = tags.reduce((sum, tag) => sum + tag.length, 0) + Math.max(tags.length - 1, 0);

        assert.ok(total <= 500);
    });
});

describe('truncate', () => {
    it('counts characters, not UTF-16 units', () => {
        assert.equal(truncate('🐛🐛🐛', 2), '🐛🐛');
        assert.equal(truncate('short', 10), 'short');
    });
});

describe('buildMetadata', () => {
    it('derives title, tags and hashtags from the filename', () => {
        const metadata = buildMetadata({filename: 'weekly-ghost-update.mp4', sidecar: null});

        assert.equal(metadata.title, 'Weekly Ghost Update');
        assert.deepEqual(metadata.tags, ['weekly', 'ghost', 'update']);
        assert.equal(metadata.privacy, 'public');
        assert.match(metadata.description, /#weekly #ghost #update/);
    });

    it('lets a sidecar override everything it sets', () => {
        const metadata = buildMetadata({
            filename: 'raw-cut.mp4',
            sidecar: {
                title: 'Release notes for 6.0',
                description: 'All the changes.',
                tags: ['release', 'ghost'],
                privacy: 'unlisted',
                chapters: [{time: '00:00', label: 'Intro'}]
            }
        });

        assert.equal(metadata.title, 'Release notes for 6.0');
        assert.equal(metadata.description, 'All the changes.');
        assert.deepEqual(metadata.tags, ['release', 'ghost']);
        assert.equal(metadata.privacy, 'unlisted');
    });

    it('ignores an unknown privacy value', () => {
        const metadata = buildMetadata({filename: 'clip.mp4', sidecar: {privacy: 'everyone'}});

        assert.equal(metadata.privacy, 'public');
    });

    it('keeps chapters out of the generated description when none are given', () => {
        assert.doesNotMatch(buildDescription({title: 'Clip', tags: ['clip'], chapters: []}), /Chapters/);
    });
});

describe('nextSlot', () => {
    it('picks the next configured weekday at the configured hour', () => {
        const from = new Date(2026, 0, 5, 10, 0, 0);
        const slot = nextSlot({from, slotDays: [3], slotHour: 18});

        assert.equal(slot.getDay(), 3);
        assert.equal(slot.getHours(), 18);
        assert.ok(slot.getTime() > from.getTime());
    });

    it('moves to the following week when today has already passed', () => {
        const from = new Date(2026, 0, 5, 19, 0, 0);
        const slot = nextSlot({from, slotDays: [1], slotHour: 18});

        assert.equal(slot.getDay(), 1);
        assert.equal(slot.getDate(), 12);
    });

    it('rejects an empty calendar', () => {
        assert.throws(() => nextSlot({from: new Date(), slotDays: [], slotHour: 18}), /at least one weekday/);
    });
});
