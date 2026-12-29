const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const statusLabels = {
    ready: 'Ready',
    scheduled: 'Scheduled',
    uploading: 'Uploading',
    published: 'Published',
    failed: 'Failed'
};

const state = {data: null, editingId: null};

const elements = {
    channel: document.querySelector('#channel'),
    connect: document.querySelector('#connect'),
    banner: document.querySelector('#banner'),
    stats: document.querySelector('#stats'),
    queue: document.querySelector('#queue'),
    inboxPath: document.querySelector('#inbox-path'),
    log: document.querySelector('#log'),
    days: document.querySelector('#days'),
    slotHour: document.querySelector('#slot-hour'),
    autoSchedule: document.querySelector('#auto-schedule'),
    nextSlot: document.querySelector('#next-slot'),
    settings: document.querySelector('#settings'),
    editor: document.querySelector('#editor'),
    editorForm: document.querySelector('#editor-form'),
    editorFile: document.querySelector('#editor-file'),
    editorTitle: document.querySelector('#editor-title'),
    editorDescription: document.querySelector('#editor-description'),
    editorCount: document.querySelector('#editor-count'),
    editorTags: document.querySelector('#editor-tags'),
    editorPrivacy: document.querySelector('#editor-privacy'),
    editorPublish: document.querySelector('#editor-publish'),
    editorKids: document.querySelector('#editor-kids')
};

start();

async function start() {
    buildHourOptions();
    buildDayOptions();
    bindEvents();
    showQueryMessage();
    await refresh();
    window.setInterval(() => {
        refresh().catch(() => {});
    }, 4000);
}

function bindEvents() {
    document.addEventListener('click', handleClick);
    elements.editorForm.addEventListener('submit', saveJob);
    elements.editorDescription.addEventListener('input', () => {
        elements.editorCount.textContent = `${elements.editorDescription.value.length}/5000`;
    });
    elements.settings.addEventListener('submit', saveSettings);
}

async function handleClick(event) {
    const trigger = event.target.closest('[data-action]');

    if (!trigger) {
        return;
    }

    const {action, id} = trigger.dataset;

    if (action === 'connect') {
        window.location.href = '/auth/youtube';
        return;
    }

    if (action === 'disconnect') {
        await request('/api/channel/disconnect', 'POST', {});
        await refresh();
        return;
    }

    if (action === 'scan') {
        trigger.disabled = true;
        try {
            const result = await request('/api/scan', 'POST', {});
            toast(result.added > 0 ? `Added ${result.added} video${result.added === 1 ? '' : 's'}` : 'No new videos in the inbox');
            await refresh();
        } finally {
            trigger.disabled = false;
        }
        return;
    }

    if (action === 'edit') {
        openEditor(id);
        return;
    }

    if (action === 'cancel-edit') {
        elements.editor.close();
        return;
    }

    if (action === 'upload') {
        trigger.disabled = true;
        try {
            await request(`/api/jobs/${id}/upload`, 'POST', {});
            toast('Upload finished');
            await refresh();
        } finally {
            trigger.disabled = false;
        }
        return;
    }

    if (action === 'retry') {
        await request(`/api/jobs/${id}/retry`, 'POST', {});
        await refresh();
        return;
    }

    if (action === 'unschedule') {
        await request(`/api/jobs/${id}/unschedule`, 'POST', {});
        await refresh();
        return;
    }

    if (action === 'delete') {
        if (!window.confirm('Remove this video from the queue? The file stays in the inbox folder.')) {
            return;
        }

        await request(`/api/jobs/${id}`, 'DELETE');
        await refresh();
    }
}

async function refresh() {
    const response = await fetch('/api/state', {headers: {Accept: 'application/json'}});

    if (!response.ok) {
        throw new Error('Could not read the console state');
    }

    state.data = await response.json();
    render();
}

function render() {
    const data = state.data;

    if (!data) {
        return;
    }

    renderChannel(data);
    renderBanner(data);
    renderStats(data);
    renderQueue(data);
    renderLog(data);
    renderSettings(data);
    elements.inboxPath.textContent = `Watching ${data.inboxDir} · drop .mp4, .mov, .webm, .mkv files here`;
}

function renderChannel(data) {
    const channel = data.channel;

    elements.connect.hidden = Boolean(channel);
    elements.connect.disabled = data.dryRun;
    elements.connect.title = data.dryRun ? 'Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET, then restart' : '';

    if (!channel) {
        elements.channel.innerHTML = '';
        return;
    }

    const avatar = channel.avatarUrl
        ? `<img src="${escapeHtml(channel.avatarUrl)}" alt="">`
        : `<span class="avatar-fallback">${escapeHtml(channel.title.slice(0, 1).toUpperCase())}</span>`;

    elements.channel.innerHTML = `
        <div class="channel-chip">
            ${avatar}
            <div>
                <div class="channel-name">${escapeHtml(channel.title)}</div>
                <div class="channel-meta">${formatCount(channel.subscribers)} subscribers</div>
            </div>
        </div>
        <button class="button button-quiet" type="button" data-action="disconnect">Disconnect</button>
    `;
}

function renderBanner(data) {
    const query = new URLSearchParams(window.location.search);

    if (query.get('error')) {
        showBanner('error', query.get('error'));
        return;
    }

    if (query.get('connected')) {
        showBanner('success', 'Channel connected. Scheduled videos will publish automatically.');
        return;
    }

    if (data.dryRun) {
        showBanner('info', data.credentialsConfigured
            ? 'Dry run is on: uploads are simulated. Unset YOUTUBE_DRY_RUN to publish for real.'
            : 'Dry run: add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to publish to YouTube. Uploads are simulated until then.');
        return;
    }

    if (!data.channel) {
        showBanner('info', 'Connect your YouTube channel to publish for real.');
        return;
    }

    elements.banner.hidden = true;
}

function showBanner(kind, message) {
    elements.banner.className = `banner ${kind}`;
    elements.banner.textContent = message;
    elements.banner.hidden = false;
}

function renderStats(data) {
    const jobs = data.jobs;
    const cards = [
        {label: 'In queue', value: jobs.filter(job => job.status === 'ready').length},
        {label: 'Scheduled', value: jobs.filter(job => job.status === 'scheduled').length},
        {label: 'Published', value: jobs.filter(job => job.status === 'published').length},
        {label: 'Needs attention', value: jobs.filter(job => job.status === 'failed').length, accent: true}
    ];

    elements.stats.innerHTML = cards.map(card => `
        <div class="stat">
            <div class="stat-label">${card.label}</div>
            <div class="stat-value${card.accent && card.value > 0 ? ' accent' : ''}">${card.value}</div>
        </div>
    `).join('');
}

function renderQueue(data) {
    if (data.jobs.length === 0) {
        elements.queue.innerHTML = `
            <div class="empty">
                <strong>No videos yet</strong>
                Drop a video file into <code>${escapeHtml(data.inboxDir)}</code>, then press Scan inbox.
                A matching <code>video.mp4.json</code> file can set the title, description, tags and publish time.
            </div>
        `;
        return;
    }

    const rows = data.jobs.map(job => `
        <tr>
            <td>
                <div class="video-title">${escapeHtml(job.metadata.title)}</div>
                <div class="video-file">${escapeHtml(job.filename)} · ${formatBytes(job.sizeBytes)}${job.simulated ? ' · simulated' : ''}</div>
                ${job.error ? `<div class="video-file" style="color:var(--danger)">${escapeHtml(job.error)}</div>` : ''}
            </td>
            <td><span class="pill pill-${job.status}">${statusLabels[job.status]}</span></td>
            <td>${publishCell(job)}</td>
            <td>
                <div class="row-actions">
                    ${job.videoId && !job.simulated ? `<a class="button button-quiet" href="https://youtu.be/${escapeHtml(job.videoId)}" target="_blank" rel="noreferrer">Open</a>` : ''}
                    <button class="button" type="button" data-action="edit" data-id="${job.id}">Edit</button>
                    ${job.status === 'failed' ? `<button class="button" type="button" data-action="retry" data-id="${job.id}">Retry</button>` : ''}
                    ${job.status === 'ready' || job.status === 'failed' ? `<button class="button button-primary" type="button" data-action="upload" data-id="${job.id}">Upload now</button>` : ''}
                    ${job.status === 'scheduled' ? `<button class="button button-quiet" type="button" data-action="unschedule" data-id="${job.id}">Unschedule</button>` : ''}
                    <button class="button button-danger" type="button" data-action="delete" data-id="${job.id}">Remove</button>
                </div>
            </td>
        </tr>
    `).join('');

    elements.queue.innerHTML = `
        <div class="table-wrap">
            <table>
                <thead>
                    <tr>
                        <th>Video</th>
                        <th>Status</th>
                        <th>Publishes</th>
                        <th></th>
                    </tr>
                </thead>
                <tbody>${rows}</tbody>
            </table>
        </div>
    `;
}

function publishCell(job) {
    if (job.status === 'published') {
        return `<span class="muted small">${formatDate(job.publishedAt)}</span>`;
    }

    if (job.retryAt) {
        return `<span class="muted small">Retrying ${formatDate(job.retryAt)}</span>`;
    }

    if (!job.publishAt) {
        return '<span class="muted small">Not scheduled</span>';
    }

    return `<span class="small">${formatDate(job.publishAt)}</span>`;
}

function renderLog(data) {
    if (data.log.length === 0) {
        elements.log.innerHTML = '<li><span class="log-dot"></span><span class="muted">Nothing has happened yet.</span><span></span></li>';
        return;
    }

    elements.log.innerHTML = data.log.map(entry => `
        <li class="log-${entry.level}">
            <span class="log-dot"></span>
            <span>${escapeHtml(entry.message)}</span>
            <span class="log-time">${formatTime(entry.at)}</span>
        </li>
    `).join('');
}

function renderSettings(data) {
    const settings = data.settings;

    for (const input of elements.days.querySelectorAll('input')) {
        input.checked = settings.slotDays.includes(Number(input.value));
    }

    elements.slotHour.value = String(settings.slotHour);
    elements.autoSchedule.checked = settings.autoSchedule;
    elements.nextSlot.textContent = data.nextSlotPreview
        ? `Next free slot: ${formatDate(data.nextSlotPreview)}`
        : 'No slot available — pick at least one publishing day.';
}

function buildHourOptions() {
    elements.slotHour.innerHTML = Array.from({length: 24}, (unused, hour) => {
        const label = `${String(hour).padStart(2, '0')}:00`;
        return `<option value="${hour}">${label}</option>`;
    }).join('');
}

function buildDayOptions() {
    elements.days.innerHTML = dayNames.map((name, index) => `
        <label class="day">
            <input type="checkbox" value="${index}">
            <span>${name.slice(0, 3)}</span>
        </label>
    `).join('');
}

async function saveSettings(event) {
    event.preventDefault();

    const slotDays = [...elements.days.querySelectorAll('input:checked')].map(input => Number(input.value));

    await request('/api/settings', 'POST', {
        slotDays,
        slotHour: Number(elements.slotHour.value),
        autoSchedule: elements.autoSchedule.checked
    });
    toast('Calendar saved');
    await refresh();
}

function openEditor(jobId) {
    const job = state.data.jobs.find(candidate => candidate.id === jobId);

    if (!job) {
        return;
    }

    state.editingId = jobId;
    elements.editorFile.textContent = job.filename;
    elements.editorTitle.value = job.metadata.title;
    elements.editorDescription.value = job.metadata.description;
    elements.editorCount.textContent = `${job.metadata.description.length}/5000`;
    elements.editorTags.value = job.metadata.tags.join(', ');
    elements.editorPrivacy.value = job.metadata.privacy;
    elements.editorKids.checked = job.metadata.madeForKids;
    elements.editorPublish.value = job.publishAt ? toDateTimeInput(job.publishAt) : '';
    elements.editor.showModal();
    elements.editorTitle.focus();
}

async function saveJob(event) {
    event.preventDefault();

    if (!state.editingId) {
        return;
    }

    const publishAt = elements.editorPublish.value;

    await request(`/api/jobs/${state.editingId}`, 'PATCH', {
        title: elements.editorTitle.value,
        description: elements.editorDescription.value,
        tags: elements.editorTags.value.split(',').map(tag => tag.trim()).filter(Boolean),
        privacy: elements.editorPrivacy.value,
        madeForKids: elements.editorKids.checked,
        publishAt: publishAt ? new Date(publishAt).toISOString() : null
    });

    elements.editor.close();
    state.editingId = null;
    toast('Saved');
    await refresh();
}

async function request(path, method, body) {
    const response = await fetch(path, {
        method,
        headers: {'Content-Type': 'application/json'},
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    const payload = await response.json();

    if (!response.ok) {
        toast(payload.error ?? 'Something went wrong');
        throw new Error(payload.error ?? 'Request failed');
    }

    return payload;
}

function showQueryMessage() {
    const query = new URLSearchParams(window.location.search);

    if (!query.has('connected') && !query.has('error')) {
        return;
    }

    window.history.replaceState({}, '', '/');
}

let toastTimer = null;

function toast(message) {
    let element = document.querySelector('.toast');

    if (!element) {
        element = document.createElement('div');
        element.className = 'toast';
        document.body.append(element);
    }

    element.textContent = message;
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => element.remove(), 3200);
}

function formatDate(value) {
    if (!value) {
        return '—';
    }

    return new Intl.DateTimeFormat(undefined, {dateStyle: 'medium', timeStyle: 'short'}).format(new Date(value));
}

function formatTime(value) {
    return new Intl.DateTimeFormat(undefined, {hour: '2-digit', minute: '2-digit'}).format(new Date(value));
}

function formatCount(value) {
    return new Intl.NumberFormat(undefined, {notation: 'compact'}).format(value);
}

function formatBytes(value) {
    if (value < 1024) {
        return `${value} B`;
    }

    const units = ['KB', 'MB', 'GB'];
    let size = value / 1024;
    let unit = 0;

    while (size >= 1024 && unit < units.length - 1) {
        size /= 1024;
        unit += 1;
    }

    return `${size.toFixed(1)} ${units[unit]}`;
}

function toDateTimeInput(isoValue) {
    const date = new Date(isoValue);
    const pad = value => String(value).padStart(2, '0');

    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function escapeHtml(value) {
    return String(value)
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;');
}
