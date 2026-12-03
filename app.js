import { exportSessionVideo, pickAudioSource } from './video_export.js'; // musi być pierwszy (podsłuch audio)
import { ChordAnalyzer } from './chord_analyzer.js';
import { PianoView } from './piano_view.js';
import { MidiManager } from './midi_manager.js';
import { SessionRecorder } from './session_recorder.js';
import { Settings } from './settings.js';
import { Visualizer, FALL_SPEED, FALL_ZONE_HEIGHT, OVERLAP } from './visualizer.js';
import { Notation } from './notation.js';
import { INSTRUMENTS } from './piano_sampler.js';

const analyzer = new ChordAnalyzer();
const pianoView = new PianoView('piano-container');
const recorder = new SessionRecorder();
const visualizer = new Visualizer('notes-canvas', 'piano-container');
const settings = new Settings(pianoView, visualizer);
const notation = new Notation(analyzer);

window.notation = notation; // tylko do testów w konsoli
pianoView.onChange = (n, down) => {
    if (down) notation.pressed.add(n); else notation.pressed.delete(n);
    if (notation.visible) notation.drawLive();
};

function animate() {
    visualizer.update();
    requestAnimationFrame(animate);
}
animate();

let activeNotes = [];
let currentPreferredSign = "sharp";
const chordDisplay = document.getElementById("chord-display");
const sustainPedal = document.getElementById("sustain-pedal");

function updateAnalysis() {
    notation.setSign(currentPreferredSign);
    if (chordDisplay) {
        pianoView.updateLabelsSign(currentPreferredSign);
        // gdy nic nie gra, pole akordu jest puste (znika też ramka w Record)
        chordDisplay.innerText = activeNotes.length
            ? analyzer.analyze(activeNotes, currentPreferredSign)
            : '';
    }
}

function updateAccidentalButtons() {
    const sharpBtn = document.getElementById('btn-sharp');
    const flatBtn = document.getElementById('btn-flat');
    if (currentPreferredSign === "sharp") {
        sharpBtn?.classList.add('active');
        flatBtn?.classList.remove('active');
    } else {
        sharpBtn?.classList.remove('active');
        flatBtn?.classList.add('active');
    }
}

const midiManager = new MidiManager(
    (note, velocity) => {
        recorder.recordEvent('noteOn', note, velocity);
        if (!activeNotes.includes(note)) activeNotes.push(note);
        pianoView.pressKey(note, currentPreferredSign);
        visualizer.addFallingNote(note);
        updateAnalysis();
    },
    (note) => {
        recorder.recordEvent('noteOff', note, 0);
        activeNotes = activeNotes.filter(n => n !== note);
        pianoView.releaseKey(note);
        visualizer.finalizeNote(note);
        updateAnalysis();
    },
    (isPressed) => {
        recorder.recordEvent('sustain', 64, isPressed ? 64 : 0);
        if (!notation.player) notation.pedal(isPressed);
        if (sustainPedal) {
            if (isPressed) sustainPedal.classList.add('active');
            else sustainPedal.classList.remove('active');
        }
    }
);

// ===== WYBÓR BRZMIENIA =====
const instSelect = document.createElement('select');
instSelect.id = 'instrument-select';
instSelect.style.cssText = 'background:#1a1a1a;color:#eee;border:1px solid #333;border-radius:6px;padding:6px 10px;margin-left:10px;';
instSelect.innerHTML = Object.entries(INSTRUMENTS)
    .map(([id, i]) => `<option value="${id}">${i.name}</option>`).join('');
instSelect.addEventListener('change', () => midiManager.setInstrument(instSelect.value));
document.querySelector('.recorder-controls')?.appendChild(instSelect);

notation.hooks = {
    on: (note) => {
        midiManager.sendMidiMessage(144, note, 90);
        pianoView.pressKey(note, currentPreferredSign);
    },
    off: (note) => {
        midiManager.sendMidiMessage(128, note, 0);
        pianoView.releaseKey(note);
    },
    pedal: (down) => {
        midiManager.sendMidiMessage(176, 64, down ? 127 : 0);
        sustainPedal?.classList.toggle('active', down);
    },
    stopAll: () => {
        midiManager.resetSustain();
        for (let n = 0; n <= 127; n++) {
            pianoView.releaseKey(n);
            midiManager.stopNoteAudio(n);
            if (midiManager.isOnline && midiManager.outputs) midiManager.sendMidiMessage(128, n, 0);
        }
    }
};

let playbackState = null;
let playbackRAF = null;
let playbackElapsedAtPause = 0;
let playbackStartTime = 0;
let playbackEvents = [];

// stan trybu pełnoekranowego (patrz sekcja PEŁNY EKRAN)
let fsPhase = null;               // null | ready | count | play | done
let fsSession = null;
let fsUseSampler = false;
let fsSoundSwapped = false;
let fsStartingPlayback = false;

const btnRecord = document.getElementById('btn-record');
const btnPlay   = document.getElementById('btn-play');
const btnStop   = document.getElementById('btn-stop');

// ===== SUWAK PRZEWIJANIA =====
const seekStyle = document.createElement('style');
seekStyle.textContent = `
.seek-wrap { display: none; align-items: center; gap: 10px; min-width: 300px; }
.seek-wrap.show { display: flex; }
.seek-wrap input { flex: 1; accent-color: #00d2ff; cursor: pointer; }
.seek-time { font-size: 12px; color: #888; font-variant-numeric: tabular-nums; }
.view-live .seek-wrap, .view-notes .seek-wrap { display: none !important; }
`;
document.head.appendChild(seekStyle);

const seekWrap = document.createElement('div');
seekWrap.className = 'seek-wrap';
seekWrap.innerHTML = `
    <span class="seek-time" id="seek-current">00:00</span>
    <input type="range" id="seek-slider" min="0" max="1000" value="0" step="10">
    <span class="seek-time" id="seek-total">00:00</span>
`;
const controlsBar = document.querySelector('.recorder-controls');
if (controlsBar) controlsBar.insertAdjacentElement('afterend', seekWrap);

const seekSlider = seekWrap.querySelector('#seek-slider');
const seekCurrent = seekWrap.querySelector('#seek-current');
const seekTotal = seekWrap.querySelector('#seek-total');
let seekDragging = false;

function updateSeekUI(elapsed) {
    if (seekDragging) return;
    const t = Math.max(0, elapsed);
    seekSlider.value = Math.min(t, Number(seekSlider.max));
    seekCurrent.textContent = formatTime(t);
}

// nuty, które brzmią w chwili T
function notesAt(T) {
    const set = new Set();
    playbackEvents.forEach(e => {
        if (e.type === 'noteOn' && e.timestamp <= T && e.timestamp + (e.duration || 0) > T) {
            set.add(e.note);
        }
    });
    return [...set];
}

function applySeek(T) {
    // wyczyść obraz i dźwięk
    visualizer.clear();
    midiManager.resetSustain();
    if (midiManager.isOnline && midiManager.outputs) {
        midiManager.sendMidiMessage(176, 64, 0);
    }
    if (sustainPedal) sustainPedal.classList.remove('active');
    for (let note = 0; note <= 127; note++) {
        pianoView.releaseKey(note);
        midiManager.stopNoteAudio(note);
    }

    const previewTime = getPreviewTime();
    const hitLine = visualizer.getHitLine();
    const pxPerMs = visualizer.speed * 60 / 1000;

    playbackEvents.forEach(e => {
        e.played = e.timestamp < T;
        e.visualized = e.timestamp - previewTime < T;

        // nuty, które już spadają, ale jeszcze nie dotarły do klawiatury
        if (!e.played && e.visualized && e.type === 'noteOn') {
            visualizer.queueUpcomingNote(e.note, e.duration, e.eventId);
            const ghost = visualizer.upcomingNotes[visualizer.upcomingNotes.length - 1];
            if (ghost) ghost.y = hitLine - (e.timestamp - T) * pxPerMs;
        }
    });

    // akord i klawisze dla nut brzmiących w chwili T
    activeNotes = notesAt(T);
    activeNotes.forEach(n => pianoView.pressKey(n, currentPreferredSign));
    updateAnalysis();
}

seekSlider.addEventListener('pointerdown', () => { seekDragging = true; });
seekSlider.addEventListener('input', () => {
    const T = Number(seekSlider.value);
    seekCurrent.textContent = formatTime(T);
    // akord zmienia się na żywo podczas przeciągania
    activeNotes = notesAt(T);
    updateAnalysis();
});
seekSlider.addEventListener('change', () => {
    seekDragging = false;
    if (!playbackState) return;
    const T = Number(seekSlider.value);

    if (playbackState === 'playing') {
        cancelAnimationFrame(playbackRAF);
        applySeek(T);
        startPlaybackLoop(playbackEvents, T);
    } else { // pauza: przewiń, ale zostań w pauzie
        applySeek(T);
        playbackElapsedAtPause = T;
    }
});

function setPlaybackState(state) {
    playbackState = state;
    seekWrap.classList.toggle('show', !!state);
    if (state === 'playing') {
        btnPlay.innerHTML = '<span class="btn-icon">⏸</span><span class="btn-label">Pauza</span>';
        btnPlay.classList.add('playing');
        btnStop.style.display = 'flex';
    } else if (state === 'paused') {
        btnPlay.innerHTML = '<span class="btn-icon">▶</span><span class="btn-label">Wznów</span>';
        btnPlay.classList.remove('playing');
        btnStop.style.display = 'flex';
    } else {
        btnPlay.innerHTML = '<span class="btn-icon">▶</span><span class="btn-label">Odtwórz</span>';
        btnPlay.classList.remove('playing');
        btnStop.style.display = 'none';
    }
}

function stopPlayback() {
    if (playbackRAF) cancelAnimationFrame(playbackRAF);
    playbackRAF = null;
    playbackElapsedAtPause = 0;
    visualizer.paused = false;
    visualizer.clear();
    visualizer.setPlaybackMode(false);

    if (sustainPedal) sustainPedal.classList.remove('active');
    midiManager.resetSustain();
    if (midiManager.isOnline && midiManager.outputs) {
        midiManager.sendMidiMessage(176, 64, 0);
    }
    for (let note = 0; note <= 127; note++) {
        pianoView.releaseKey(note);
        midiManager.stopNoteAudio(note); // zatrzymaj audio fallback
        if (midiManager.isOnline && midiManager.outputs) {
            midiManager.sendMidiMessage(128, note, 0);
        }
    }

    playbackEvents = [];
    activeNotes = [];
    if (chordDisplay) chordDisplay.innerText = '';
    setPlaybackState(null);

    // koniec odtwarzania w pełnym ekranie
    if (fsPhase === 'play' && !fsStartingPlayback) { fsPhase = 'done'; fsOnDone(); }
}

function getPreviewTime() {
    const TOTAL_FALL = visualizer.fallZoneHeight + visualizer.overlap;   // zależy od trybu (w pełnym ekranie strefa jest wyższa)
    return (TOTAL_FALL / visualizer.speed / 60) * 1000;
}

function startPlaybackLoop(events, startElapsed = 0, startDelay = 0) {
    const startTime = performance.now() - startElapsed + startDelay;
    playbackStartTime = startTime;

    let lastSustainState = false;

    function frame() {
        const elapsed = performance.now() - startTime;
        updateSeekUI(elapsed);
        events.forEach(event => {
            const previewTime = getPreviewTime();

            if (!event.visualized && elapsed >= (event.timestamp - previewTime)) {
                if (event.type === 'noteOn') {
                    visualizer.queueUpcomingNote(event.note, event.duration, event.eventId);
                    event.visualized = true;
                }
            }

            if (!event.played && elapsed >= event.timestamp) {
                if (event.type === 'noteOn') {
                    midiManager.sendMidiMessage(144, event.note, event.velocity);
                    pianoView.pressKey(event.note, currentPreferredSign);
                    visualizer.addFallingNoteWithDuration(event.note, event.duration, event.eventId);
                    if (!activeNotes.includes(event.note)) activeNotes.push(event.note);
                    updateAnalysis();
                }
                else if (event.type === 'noteOff') {
                    midiManager.sendMidiMessage(128, event.note, 0);
                    pianoView.releaseKey(event.note);
                    activeNotes = activeNotes.filter(n => n !== event.note);
                    updateAnalysis();
                }
                else if (event.type === 'sustain') {
                    const isPressed = (event.velocity !== 0);
                    if (lastSustainState !== isPressed) {
                        lastSustainState = isPressed;
                        midiManager.sendMidiMessage(176, 64, isPressed ? 127 : 0);
                        if (sustainPedal) {
                            if (isPressed) sustainPedal.classList.add('active');
                            else sustainPedal.classList.remove('active');
                        }
                    }
                }
                event.played = true;
            }
        });

        if (events.some(e => !e.played)) {
            playbackRAF = requestAnimationFrame(frame);
        } else {
            if (sustainPedal) sustainPedal.classList.remove('active');
            stopPlayback();
        }
    }

    playbackRAF = requestAnimationFrame(frame);
}

function playBack(events) {
    stopPlayback(); // zatrzymaj wszystko przed nowym odtwarzaniem

    visualizer.setPlaybackMode(true);
    visualizer.clear();

    const sortedEvents = [...events].sort((a, b) => a.timestamp - b.timestamp);

    const filteredEvents = [];
    let lastVelocity = null;
    for (const event of sortedEvents) {
        if (event.type === 'sustain') {
            if (lastVelocity !== event.velocity) {
                filteredEvents.push(event);
                lastVelocity = event.velocity;
            }
        } else {
            filteredEvents.push(event);
        }
    }

    const processed = filteredEvents.map((e, i) => ({
        ...e,
        index: i,
        played: false,
        visualized: false
    }));

    processed.forEach((event, i) => {
        event.eventId = i;
        if (event.type === 'noteOn') {
            const offEvent = processed.find(e =>
                e.type === 'noteOff' &&
                e.note === event.note &&
                e.timestamp > event.timestamp
            );
            event.duration = offEvent ? offEvent.timestamp - event.timestamp : 300;
        }
    });

    playbackEvents = processed;
    const totalMs = processed.length ? processed[processed.length - 1].timestamp : 0;
    seekSlider.max = totalMs;
    seekSlider.value = 0;
    seekTotal.textContent = formatTime(totalMs);
    seekCurrent.textContent = '00:00';

    const previewTime = getPreviewTime();
    const firstNoteTime = processed.find(e => e.type === 'noteOn')?.timestamp || 0;
    const delay = Math.max(0, previewTime - firstNoteTime);

    setPlaybackState('playing');
    startPlaybackLoop(processed, 0, delay);
}

btnPlay.addEventListener('click', () => {
    if (playbackState === 'playing') {
        cancelAnimationFrame(playbackRAF);
        playbackElapsedAtPause = performance.now() - playbackStartTime;
        visualizer.paused = true;
        midiManager.resetSustain();
        // zatrzymaj dźwięki przy pauzie
        for (let note = 0; note <= 127; note++) {
            midiManager.stopNoteAudio(note);
        }
        setPlaybackState('paused');
    } else if (playbackState === 'paused') {
        visualizer.paused = false;
        setPlaybackState('playing');
        startPlaybackLoop(playbackEvents, playbackElapsedAtPause);
    } else {
        const sessions = SessionRecorder.getSessions();
        if (sessions.length > 0) playBack(sessions[sessions.length - 1].events);
    }
});

btnStop.addEventListener('click', () => {
    stopPlayback();
});

document.getElementById('btn-sharp')?.addEventListener('click', () => {
    currentPreferredSign = "sharp";
    pianoView.updateLabelsSign("sharp");
    updateAnalysis();
    updateAccidentalButtons();
});

document.getElementById('btn-flat')?.addEventListener('click', () => {
    currentPreferredSign = "flat";
    pianoView.updateLabelsSign("flat");
    updateAnalysis();
    updateAccidentalButtons();
});

// ===== MENU BOCZNE =====
const menuToggle = document.getElementById('menu-toggle');
const sideMenu = document.getElementById('side-menu');
const menuOverlay = document.getElementById('menu-overlay');
const closeMenu = document.getElementById('close-menu');
const menuItems = document.querySelectorAll('.menu-item');

function toggleMenu(open) {
    if (open === undefined) {
        sideMenu.classList.toggle('open');
        menuOverlay.classList.toggle('active');
    } else if (open) {
        sideMenu.classList.add('open');
        menuOverlay.classList.add('active');
    } else {
        sideMenu.classList.remove('open');
        menuOverlay.classList.remove('active');
    }
}

const VIEWS = {
    live:   { logo: 'LIVE',          color: '#4ade80', paused: true  },
    notes:  { logo: 'NUTY',          color: '#4dadf7', paused: true  },
    record: { logo: 'ROLAND STUDIO', color: '#ffd700', paused: false },
};

function switchView(view) {
    const v = VIEWS[view];
    menuItems.forEach(i => i.classList.toggle('active', i.dataset.view === view));

    const main = document.querySelector('.app-main-content');
    main.classList.remove(...Object.keys(VIEWS).map(k => 'view-' + k));
    main.classList.add('view-' + view);
    notation.setVisible(view === 'notes');

    if (view !== 'record') {
        if (recorder.recording) btnRecord.click();   // zatrzymuje i zapisuje nagranie
        if (playbackState) stopPlayback();
        visualizer.clear();
    }
    visualizer.paused = v.paused;
    visualizer.setPlaybackMode(false);

    const logo = document.querySelector('.app-logo');
    logo.textContent = v.logo;
    logo.style.color = v.color;

    if (view === 'record') window.renderRecordings();

    // przy zmianie zakładki nie zostają stare nuty ani akord
    if (!playbackState) activeNotes = [];
    updateAnalysis();
}

menuToggle.addEventListener('click', () => toggleMenu());
closeMenu.addEventListener('click', () => toggleMenu(false));
menuOverlay.addEventListener('click', () => toggleMenu(false));

menuItems.forEach(item => {
    item.addEventListener('click', () => {
        const view = item.dataset.view;
        switchView(view);
        toggleMenu(false);
    });
});

// Domyślnie LIVE
document.querySelector('.app-main-content').classList.add('view-live');
document.querySelector('.app-logo').textContent = 'LIVE';
document.querySelector('.app-logo').style.color = '#4ade80';
visualizer.paused = true;
visualizer.setPlaybackMode(false);

// ========================================================
// ZARZĄDZANIE SESJAMI
// ========================================================

function formatTime(ms) {
    if (!ms || ms < 0) return '00:00';
    const totalSeconds = Math.floor(ms / 1000);
    const minutes = String(Math.floor(totalSeconds / 60)).padStart(2, '0');
    const seconds = String(totalSeconds % 60).padStart(2, '0');
    return `${minutes}:${seconds}`;
}

function formatDate(timestamp) {
    const date = new Date(timestamp);
    return date.toLocaleDateString('pl-PL', {
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
    });
}

const selectedSessions = new Set();

const renderRecordingsList = () => {
    const list = document.getElementById('recordings-list');
    if (!list) return;

    const sessions = SessionRecorder.getSessions();

    if (sessions.length === 0) {
        list.innerHTML = `
            <li class="session-empty">
                <span>🎵</span>
                Nagraj swoją pierwszą sesję!
            </li>
        `;
        return;
    }

    list.innerHTML = sessions.map((s, index) => {
        let duration = '00:00';
        if (s.events && s.events.length > 0) {
            const first = s.events[0]?.timestamp || 0;
            const last = s.events[s.events.length - 1]?.timestamp || 0;
            duration = formatTime(last - first);
        }

        const name = s.name || `Sesja ${index + 1}`;
        const date = s.timestamp ? formatDate(s.timestamp) : formatDate(Date.now());
        const noteCount = s.events ? s.events.filter(e => e.type === 'noteOn').length : 0;

        return `
            <li>
                <div class="session-info">
                    <div class="session-name"><input type="checkbox" class="session-sel" ${selectedSessions.has(s.id) ? 'checked' : ''} onchange="window.toggleSessionSel(${s.id}, this.checked)" style="margin-right:8px;accent-color:#00d2ff;cursor:pointer;vertical-align:middle;">${name}</div>
                    <div class="session-meta">
                        <span>📅 ${date}</span>
                        <span>⏱ ${duration}</span>
                        <span>🎹 ${noteCount} nut</span>
                    </div>
                </div>
                <div class="session-actions">
                    <button class="btn-play-session" onclick="window.playSession(${s.id})" title="Odtwórz">▶</button>
                    <button class="btn-video-session" onclick="window.exportVideo(${s.id})" title="Pobierz jako wideo (MP4)">🎬</button>
                    <button class="btn-fs-session" onclick="window.fullscreenSession(${s.id})" title="Pełny ekran (do nagrania ekranu)">⛶</button>
                    ${notation.hasScoreFor(s.id) ? '' : `<button class="btn-notes-session" onclick="window.sessionToNotes(${s.id})" title="Zamień na nuty">🎼</button>`}
                    <button class="btn-rename-session" onclick="window.renameSession(${s.id})" title="Zmień nazwę">✎</button>
                    <button class="btn-download-session" onclick="window.downloadSession(${s.id})" title="Pobierz tę sesję">⬇</button>
                    <button class="btn-delete-session" onclick="window.deleteSession(${s.id})" title="Usuń">✕</button>
                </div>
            </li>
        `;
    }).join('');
};

// ===== zaznaczanie i usuwanie wielu sesji =====
const bulkStyle = document.createElement('style');
bulkStyle.textContent = `
#session-bulk { display: flex; align-items: center; gap: 14px; margin: 10px 0; flex-wrap: wrap; font-size: 13px; color: #aaa; }
#session-bulk[hidden] { display: none; }
#session-bulk label { display: flex; align-items: center; gap: 6px; cursor: pointer; }
#session-bulk input { accent-color: #00d2ff; cursor: pointer; }
#session-bulk button { background: #0d0d11; color: #aaa; border: 1px solid #2b2b36; border-radius: 6px; padding: 8px 14px; cursor: pointer; font-size: 13px; }
#session-bulk button:not(:disabled) { color: #ff6b6b; border-color: #ff6b6b; }
#session-bulk button:disabled { opacity: .4; cursor: default; }
`;
document.head.appendChild(bulkStyle);

function updateSessionBar() {
    const list = document.getElementById('recordings-list');
    if (!list || !list.parentNode) return;

    let bar = document.getElementById('session-bulk');
    if (!bar) {
        bar = document.createElement('div');
        bar.id = 'session-bulk';
        bar.innerHTML = `
            <label><input type="checkbox" id="session-selall"> Zaznacz wszystkie</label>
            <button id="session-delsel" disabled>🗑 Usuń zaznaczone (0)</button>`;
        list.parentNode.insertBefore(bar, list);

        bar.querySelector('#session-selall').addEventListener('change', (e) => {
            if (e.target.checked) SessionRecorder.getSessions().forEach(s => selectedSessions.add(s.id));
            else selectedSessions.clear();
            window.renderRecordings();
        });
        bar.querySelector('#session-delsel').addEventListener('click', () => {
            const ids = [...selectedSessions];
            if (!ids.length) return;
            if (!confirm(`Usunąć zaznaczone sesje (${ids.length})? Znikną też powiązane zapisy w zakładce Nuty.`)) return;
            const left = SessionRecorder.getSessions().filter(s => !ids.includes(s.id));
            localStorage.setItem('piano_sessions', JSON.stringify(left));
            notation.removeLinkedScores(ids);
            selectedSessions.clear();
            window.renderRecordings();
        });
    }

    const ids = SessionRecorder.getSessions().map(s => s.id);
    [...selectedSessions].forEach(id => { if (!ids.includes(id)) selectedSessions.delete(id); });
    const n = selectedSessions.size;
    bar.hidden = !ids.length;
    const all = bar.querySelector('#session-selall');
    all.checked = ids.length > 0 && n === ids.length;
    all.indeterminate = n > 0 && n < ids.length;
    const del = bar.querySelector('#session-delsel');
    del.disabled = !n;
    del.textContent = `🗑 Usuń zaznaczone (${n})`;
}

window.toggleSessionSel = (id, on) => {
    if (on) selectedSessions.add(id); else selectedSessions.delete(id);
    updateSessionBar();
};

window.renderRecordings = () => {
    renderRecordingsList();
    updateSessionBar();
};

window.downloadSession = (id) => {
    const sessions = SessionRecorder.getSessions();
    const session = sessions.find(s => s.id === id);
    if (!session) { alert('Sesja nie istnieje!'); return; }

    const data = JSON.stringify(session, null, 2);
    const blob = new Blob([data], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const name = (session.name || `sesja_${id}`).replace(/\s+/g, '_');
    a.download = `${name}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
};

window.downloadAllSessions = () => {
    const sessions = SessionRecorder.getSessions();
    if (sessions.length === 0) { alert('Brak sesji do pobrania!'); return; }

    const data = JSON.stringify(sessions, null, 2);
    const blob = new Blob([data], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `wszystkie_sesje_${new Date().toISOString().slice(0,10)}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
};

window.importSessions = (file) => {
    const reader = new FileReader();
    reader.onload = (event) => {
        try {
            const data = JSON.parse(event.target.result);
            let sessions = [];
            if (data.id && data.events) sessions = [data];
            else if (Array.isArray(data)) sessions = data;
            else throw new Error('Nieprawidłowy format');

            let imported = 0;
            const existing = SessionRecorder.getSessions();
            sessions.forEach(session => {
                if (session.events && session.events.length > 0) {
                    session.id = Date.now() + imported;
                    if (!session.name) session.name = `Sesja ${existing.length + imported + 1}`;
                    if (!session.timestamp) session.timestamp = Date.now();
                    existing.push(session);
                    imported++;
                }
            });

            localStorage.setItem('piano_sessions', JSON.stringify(existing));
            window.renderRecordings();
            alert(`✅ Zaimportowano ${imported} sesji!`);
        } catch (error) {
            alert('❌ Błąd importu: nieprawidłowy plik');
            console.error(error);
        }
    };
    reader.readAsText(file);
};

document.getElementById('btn-export-all')?.addEventListener('click', window.downloadAllSessions);
document.getElementById('btn-import-sessions')?.addEventListener('click', () => {
    document.getElementById('file-input').click();
});
document.getElementById('file-input')?.addEventListener('change', (e) => {
    if (e.target.files[0]) {
        window.importSessions(e.target.files[0]);
        e.target.value = '';
    }
});

window.deleteSession = (id) => {
    if (confirm('Czy na pewno chcesz usunąć tę sesję? (zniknie też powiązany zapis w zakładce Nuty)')) {
        SessionRecorder.deleteSession(id);
        notation.removeLinkedScore(id);
        window.renderRecordings();
    }
};

window.renameSession = (id) => {
    const sessions = SessionRecorder.getSessions();
    const s = sessions.find(x => x.id === id);
    if (!s) return;

    const name = prompt('Nowa nazwa sesji:', s.name || '');
    if (name === null) return;          // kliknięto Anuluj
    const trimmed = name.trim();
    if (!trimmed) return;               // pusta nazwa = bez zmian

    s.name = trimmed;
    localStorage.setItem('piano_sessions', JSON.stringify(sessions));
    notation.renameLinkedScore(id, trimmed);
    window.renderRecordings();
};

window.playSession = (id) => {
    const s = SessionRecorder.getSessions().find(x => x.id === id);
    if (s) playBack(s.events);
};

// ===== PEŁNY EKRAN (do nagrywania ekranu własnym programem) =====
const fsStyle = document.createElement('style');
fsStyle.textContent = `
body.fs-mode { overflow: hidden; }
body.fs-mode.fs-idle, body.fs-mode.fs-idle * { cursor: none !important; }
body.fs-mode .top-navigation-bar, body.fs-mode .side-menu, body.fs-mode .menu-overlay,
body.fs-mode #recordings-section { display: none !important; }
/* oryginalna plansza z pedałami w lewym górnym rogu, pomniejszona */
body.fs-mode .bottom-bar { position: fixed; top: 24px; left: 30px; width: auto; margin: 0; padding: 0;
    z-index: 30000; display: block !important; pointer-events: none; }
body.fs-mode .bottom-bar .recorder-controls { display: none !important; }
body.fs-mode .pedals-board { transform: scale(0.55); transform-origin: top left; }
body.fs-mode .app-main-content { margin-top: 0; height: 100vh; justify-content: flex-end; }
body.fs-mode #piano-wrapper { margin: 0 auto !important; }
body.fs-mode #chord-display { top: 24px; right: 30px; }

#fs-controls { display: none; position: fixed; top: 16px; left: 50%; transform: translateX(-50%); gap: 10px;
    flex-wrap: wrap; justify-content: center; align-items: center; width: min(640px, 92vw); padding: 10px;
    border-radius: 12px; background: rgba(13, 13, 17, 0.8); box-sizing: border-box;
    z-index: 30000; opacity: 0; transition: opacity .25s; pointer-events: none; }
body.fs-mode #fs-controls { display: flex; }
#fs-controls.show { opacity: 1; pointer-events: auto; }
#fs-controls .seek-wrap { flex-basis: 100%; min-width: 0; }
#fs-controls button, #fs-overlay button { background: #0d0d11; color: #00d2ff; border: 1px solid #00d2ff;
    border-radius: 8px; padding: 10px 20px; font-size: 15px; cursor: pointer; font-family: inherit; }
#fs-controls button:hover, #fs-overlay button:hover { background: #00d2ff; color: #000; }
#fs-controls button[data-a="exit"], #fs-overlay button[data-a="exit"] { color: #ff6b6b; border-color: #ff6b6b; }
#fs-controls button[data-a="exit"]:hover, #fs-overlay button[data-a="exit"]:hover { background: #ff6b6b; color: #fff; }

#fs-overlay { display: none; position: fixed; inset: 0; z-index: 30001; flex-direction: column; align-items: center;
    justify-content: center; gap: 16px; color: #fff; font-family: 'Segoe UI', system-ui, sans-serif; text-align: center; padding: 20px; box-sizing: border-box; }
#fs-overlay[data-mode="ready"] { display: flex; background: rgba(0, 0, 0, 0.7); }
#fs-overlay[data-mode="count"] { display: flex; pointer-events: none; }
#fs-overlay[data-mode="count"] .fs-ready-only { display: none; }
#fs-overlay[data-mode="ready"] .fs-big { display: none; }
#fs-overlay .fs-big { font-size: 160px; font-weight: 800; color: #00d2ff; text-shadow: 0 0 30px rgba(0, 210, 255, 0.6); line-height: 1; }
#fs-overlay .fs-title { font-size: 22px; font-weight: 700; }
#fs-overlay .fs-hint { font-size: 14px; color: #bbb; max-width: 480px; line-height: 1.5; }
#fs-overlay .fs-opt { font-size: 14px; color: #ddd; display: flex; align-items: center; gap: 8px; cursor: pointer; }
#fs-overlay .fs-btns { display: flex; gap: 12px; }
`;
document.head.appendChild(fsStyle);

const fsControls = document.createElement('div');
fsControls.id = 'fs-controls';
fsControls.innerHTML = `
    <button data-a="toggle">⏸ Pauza</button>
    <button data-a="restart">↻ Od nowa</button>
    <button data-a="exit">✕ Zamknij</button>`;
const fsOverlay = document.createElement('div');
fsOverlay.id = 'fs-overlay';
fsOverlay.innerHTML = `
    <div class="fs-big" id="fs-big"></div>
    <div class="fs-ready-only fs-title" id="fs-title"></div>
    <div class="fs-ready-only fs-hint">Włącz nagrywanie ekranu, potem kliknij Start (lub naciśnij Spację). Sesja rusza od razu po kliknięciu. Podczas odtwarzania ruszenie myszką pokazuje przyciski.</div>
    <label class="fs-ready-only fs-opt" id="fs-opt"><input type="checkbox" id="fs-sampler"> Dźwięk z aplikacji (zamiast z pianina)</label>
    <div class="fs-ready-only fs-btns">
        <button data-a="start">▶ Start</button>
        <button data-a="exit">✕ Zamknij</button>
    </div>`;
document.body.append(fsControls, fsOverlay);

let fsTimer = null;
let fsHideTimer = null;

function fsToggleLabel(text) {
    fsControls.querySelector('[data-a="toggle"]').textContent = text;
}

function applyFsLayout() {
    if (!document.body.classList.contains('fs-mode')) return;
    const cont = document.getElementById('piano-container');
    if (!cont) return;
    // strefa spadania = cała wysokość ekranu nad klawiaturą
    visualizer.fallZoneHeight = Math.max(300, Math.round(window.innerHeight - cont.getBoundingClientRect().height));
    visualizer.resize();
}

function fsRestoreSound() {
    if (fsSoundSwapped) { midiManager.isOnline = true; fsSoundSwapped = false; }
}

function fsPlay() {
    if (!fsSession) return;
    if (fsUseSampler && midiManager.isOnline) { fsSoundSwapped = true; midiManager.isOnline = false; }
    fsStartingPlayback = true;
    try { playBack(fsSession.events); } finally { fsStartingPlayback = false; }
    fsPhase = 'play';
    fsToggleLabel('⏸ Pauza');
}

function fsCountdown() {
    clearInterval(fsTimer);
    clearTimeout(fsHideTimer);
    if (fsOverlay.dataset.mode === 'ready') fsUseSampler = fsOverlay.querySelector('#fs-sampler').checked;
    fsPhase = 'count';
    if (playbackState) stopPlayback();
    fsRestoreSound();
    fsControls.classList.remove('show');
    document.body.classList.add('fs-idle');
    fsOverlay.dataset.mode = '';
    fsPlay();   // start od razu, bez odliczania
}

// wołane z stopPlayback(), gdy odtwarzanie w pełnym ekranie dobiegło końca
function fsOnDone() {
    fsRestoreSound();
    fsToggleLabel('↻ Jeszcze raz');
    document.body.classList.remove('fs-idle');
    fsControls.classList.add('show');
}

function fsToggle() {
    if (fsPhase === 'play' && playbackState) {
        btnPlay.click();
        fsToggleLabel(playbackState === 'paused' ? '▶ Wznów' : '⏸ Pauza');
    } else if (fsPhase === 'done') {
        fsCountdown();
    }
}

function exitFullscreenMode() {
    clearInterval(fsTimer);
    clearTimeout(fsHideTimer);
    fsPhase = null;
    document.body.classList.remove('fs-mode', 'fs-idle');
    if (controlsBar) controlsBar.insertAdjacentElement('afterend', seekWrap);   // suwak wraca na miejsce
    fsOverlay.dataset.mode = '';
    fsControls.classList.remove('show');
    if (playbackState) stopPlayback();
    fsRestoreSound();
    fsSession = null;
    visualizer.fallZoneHeight = FALL_ZONE_HEIGHT;
    visualizer.resize();
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
}

window.fullscreenSession = async (id) => {
    const s = SessionRecorder.getSessions().find(x => x.id === id);
    if (!s || !(s.events || []).some(e => e.type === 'noteOn')) { alert('Ta sesja nie zawiera nut.'); return; }
    if (recorder.recording) { alert('Najpierw zatrzymaj nagrywanie.'); return; }
    stopPlayback();
    fsSession = s;
    fsPhase = 'ready';
    fsUseSampler = false;
    document.body.classList.add('fs-mode');
    fsControls.appendChild(seekWrap);   // ten sam suwak co w Record
    fsOverlay.querySelector('#fs-title').textContent = '⛶ ' + (s.name || 'Sesja');
    fsOverlay.querySelector('#fs-opt').style.display = midiManager.isOnline ? '' : 'none';
    fsOverlay.querySelector('#fs-sampler').checked = false;
    fsOverlay.dataset.mode = 'ready';
    try { await document.documentElement.requestFullscreen(); } catch (e) { /* tryb bez prawdziwego pełnego ekranu */ }
    applyFsLayout();
};

fsOverlay.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    b.blur();
    if (b.dataset.a === 'start') fsCountdown();
    else if (b.dataset.a === 'exit') exitFullscreenMode();
});
fsControls.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    b.blur();
    if (b.dataset.a === 'toggle') fsToggle();
    else if (b.dataset.a === 'restart') fsCountdown();
    else if (b.dataset.a === 'exit') exitFullscreenMode();
});

// przyciski pokazują się po ruszeniu myszką i znikają po 2,5 s (żeby nie wchodziły do nagrania)
function fsPoke() {
    if (!document.body.classList.contains('fs-mode')) return;
    if (fsPhase !== 'play' && fsPhase !== 'done') return;
    document.body.classList.remove('fs-idle');
    fsControls.classList.add('show');
    clearTimeout(fsHideTimer);
    if (fsPhase === 'play') {
        fsHideTimer = setTimeout(() => {
            fsControls.classList.remove('show');
            document.body.classList.add('fs-idle');
        }, 2500);
    }
}
['mousemove', 'touchstart', 'pointerdown'].forEach(ev => document.addEventListener(ev, fsPoke, { passive: true }));

document.addEventListener('keydown', (e) => {
    if (!document.body.classList.contains('fs-mode')) return;
    if (e.code === 'Space') {
        e.preventDefault();
        if (fsPhase === 'ready') fsCountdown();
        else if (fsPhase === 'play' || fsPhase === 'done') fsToggle();
    } else if (e.key === 'Escape' && !document.fullscreenElement) {
        exitFullscreenMode();
    } else if ((e.key === 'r' || e.key === 'R') && (fsPhase === 'play' || fsPhase === 'done')) {
        fsCountdown();
    }
});

document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement && document.body.classList.contains('fs-mode')) exitFullscreenMode();
    else applyFsLayout();
});
window.addEventListener('resize', applyFsLayout);

// ===== EKSPORT WIDEO (MP4) =====
const videoStyle = document.createElement('style');
videoStyle.textContent = `
#recordings-list .btn-video-session, #recordings-list .btn-fs-session, #recordings-list .btn-notes-session { color: #ffd43b; background: rgba(255, 212, 59, 0.1); }
#recordings-list .btn-video-session:hover, #recordings-list .btn-fs-session:hover, #recordings-list .btn-notes-session:hover { background: #ffd43b; color: #000; }
`;
document.head.appendChild(videoStyle);

let videoExporting = false;
window.exportVideo = async (id) => {
    if (videoExporting) return;
    const s = SessionRecorder.getSessions().find(x => x.id === id);
    if (!s || !(s.events || []).some(e => e.type === 'noteOn')) { alert('Ta sesja nie zawiera nut.'); return; }
    if (recorder.recording) { alert('Najpierw zatrzymaj nagrywanie.'); return; }
    if (!confirm('Eksport wideo trwa tyle, ile sesja, i odtwarza dźwięk. Zostaw tę kartę na wierzchu do końca. Zacząć?')) return;

    videoExporting = true;
    stopPlayback();
    try {
        const source = await pickAudioSource(midiManager);
        if (!source) return;
        const r = await exportSessionVideo(s, {
            source,
            speed: visualizer.speed,
            sign: currentPreferredSign,
            analyzer,
            midiManager
        });
        if (r.cancelled) return;
        const notes = [];
        if (r.ext !== 'mp4') notes.push('Ta przeglądarka nie zapisuje MP4, więc plik jest w formacie WebM (otworzysz go w Chrome, VLC itp.). Do MP4 użyj Chrome, Edge lub Safari.');
        if (!r.hasAudio) notes.push('Nie udało się nagrać dźwięku, wideo jest bez ścieżki audio.');
        if (notes.length) alert(notes.join('\n\n'));
    } catch (e) {
        console.error(e);
        alert('Nie udało się wyeksportować wideo: ' + e.message);
    } finally {
        videoExporting = false;
    }
};

window.sessionToNotes = (id) => {
    const s = SessionRecorder.getSessions().find(x => x.id === id);
    if (!s) return;
    if (notation.importSession(s)) {
        alert('✅ Dodano zapis nutowy w zakładce Nuty (użyto ustawień metrum i stylu stamtąd).');
        window.renderRecordings();
    }
};

// ===== NAGRYWANIE Z NAZWĄ =====
btnRecord.addEventListener('click', () => {
    if (recorder.recording) {
        const events = recorder.stop();
        visualizer.setPlaybackMode(false);
        btnRecord.innerHTML = '<span class="btn-icon">⏺</span><span class="btn-label">Nagrywaj</span>';
        btnRecord.classList.remove('recording');
        visualizer.paused = false;
        visualizer.clear();

        if (events.length > 0) {
            const name = prompt('Podaj nazwę sesji:', `Sesja ${new Date().toLocaleTimeString()}`);
            const sessionName = name || `Sesja ${new Date().toLocaleTimeString()}`;
            const sessions = SessionRecorder.getSessions();
            sessions.push({
                id: Date.now(),
                name: sessionName,
                timestamp: Date.now(),
                events: events
            });
            localStorage.setItem('piano_sessions', JSON.stringify(sessions));
            window.renderRecordings();
        }
    } else {
        recorder.start();
        visualizer.setPlaybackMode(false);
        btnRecord.innerHTML = '<span class="btn-icon">⏹</span><span class="btn-label">Stop</span>';
        btnRecord.classList.add('recording');
    }
});

// Inicjalizacja
document.getElementById('btn-auth')?.addEventListener('click', () => {
    window.location.href = 'auth.html';
});
pianoView.updateLabelsSign("sharp");
updateAccidentalButtons();
updateAnalysis();
window.renderRecordings();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');