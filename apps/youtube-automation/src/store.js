import {mkdir, readFile, rename, writeFile} from 'node:fs/promises';
import path from 'node:path';

const LOG_LIMIT = 250;

const createEmptyState = () => ({
    version: 1,
    channel: null,
    settings: {
        autoSchedule: true,
        slotDays: [1, 3, 5],
        slotHour: 18
    },
    jobs: {},
    log: []
});

/**
 * JSON-file backed state for the automation console. One process owns the file,
 * so a single serialised writer is enough to keep it consistent.
 */
export class Store {
    constructor({dataDir}) {
        this.file = path.join(dataDir, 'state.json');
        this.state = createEmptyState();
        this.pendingWrite = Promise.resolve();
    }

    async load() {
        await mkdir(path.dirname(this.file), {recursive: true});

        try {
            const raw = await readFile(this.file, 'utf8');
            const parsed = JSON.parse(raw);
            this.state = {
                ...createEmptyState(),
                ...parsed,
                settings: {...createEmptyState().settings, ...parsed.settings}
            };
        } catch (error) {
            if (error.code !== 'ENOENT') {
                throw error;
            }

            await this.#write();
        }

        return this.state;
    }

    async save() {
        this.pendingWrite = this.pendingWrite.then(() => this.#write());
        await this.pendingWrite;

        return this.state;
    }

    /** Appends an activity entry. Callers persist with `save()`. */
    log(level, message) {
        this.state.log.unshift({at: new Date().toISOString(), level, message});

        if (this.state.log.length > LOG_LIMIT) {
            this.state.log.length = LOG_LIMIT;
        }
    }

    async #write() {
        const temporaryFile = `${this.file}.tmp`;
        await writeFile(temporaryFile, `${JSON.stringify(this.state, null, 2)}\n`, {mode: 0o600});
        await rename(temporaryFile, this.file);
    }
}
