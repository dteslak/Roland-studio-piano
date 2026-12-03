const SUPABASE_URL = 'https://bpnyrcyczahpsasnggwb.supabase.co';
const SUPABASE_KEY = 'sb_publishable_gRNuMK2FGlqnDCKkBUlVrQ_tj2XvznF';
window.supabaseClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY);

const KEY = 'piano_sessions';
const GUEST_KEY = 'piano_sessions_guest';  // sesje nagrane bez logowania
const OWNER_KEY = 'piano_cache_owner';     // 'guest' albo id użytkownika, do którego należy cache
const SYNCED_KEY = 'piano_synced_ids';     // id sesji, które były już zsynchronizowane z bazą (do wykrywania usunięć z innych urządzeń)

const fp = s => `${s.name}|${s.timestamp}|${(s.events || []).length}`;
const readLocal = () => { try { return JSON.parse(localStorage.getItem(KEY)) || []; } catch { return []; } };

function sessionStats(s) {
    const ev = s.events || [];
    const noteCount = ev.filter(e => e.type === 'noteOn').length;
    const first = ev[0]?.timestamp || 0;
    const last = ev[ev.length - 1]?.timestamp || 0;
    return { note_count: noteCount, duration_ms: Math.max(0, Math.round(last - first)) };
}

window.cloud = {
    known: new Map(),
    timer: null,
    busy: false,

    persistKnown() {
        localStorage.setItem(SYNCED_KEY, JSON.stringify([...this.known.keys()]));
    },

    async user() {
        const { data: { session } } = await supabaseClient.auth.getSession();
        return session?.user ?? null;
    },

    async signIn(email) {
        const { error } = await supabaseClient.auth.signInWithOtp({
            email,
            // powrót do index.html w tym samym folderze co aktualna strona
            // (ten adres musi być dodany w Supabase: Authentication → URL Configuration → Redirect URLs)
            options: { emailRedirectTo: new URL('index.html', location.href).href }
        });
        if (error) throw error;
    },

    async signOut() {
        await supabaseClient.auth.signOut();
        // reszta (przywrócenie sesji gościa) dzieje się w onAuthStateChange -> enterGuest()
    },

    // przełączenie na konto: dane gościa odkładamy na bok, nie trafiają do bazy
    enterUser(uid) {
        if (localStorage.getItem(OWNER_KEY) === uid) return;   // ten sam użytkownik – cache jest jego
        const owner = localStorage.getItem(OWNER_KEY);
        if (!owner || owner === 'guest') {
            localStorage.setItem(GUEST_KEY, localStorage.getItem(KEY) || '[]');
        }
        this.known.clear();
        localStorage.setItem(SYNCED_KEY, '[]');
        localStorage.setItem(KEY, '[]');
        localStorage.setItem(OWNER_KEY, uid);
    },

    // wylogowanie: czyścimy cache konta, przywracamy sesje gościa
    enterGuest() {
        this.known.clear();
        localStorage.setItem(KEY, localStorage.getItem(GUEST_KEY) || '[]');
        localStorage.removeItem(GUEST_KEY);
        localStorage.removeItem(SYNCED_KEY);
        localStorage.setItem(OWNER_KEY, 'guest');
        window.renderRecordings?.();
    },

    async pullAndMerge() {
        const user = await this.user();
        if (!user) return;
        this.enterUser(user.id);

        const { data, error } = await supabaseClient.from('sessions').select('*').order('ts');
        if (error) throw error;

        let prevSynced;
        try { prevSynced = new Set(JSON.parse(localStorage.getItem(SYNCED_KEY)) || []); }
        catch { prevSynced = new Set(); }

        this.known = new Map();
        const byId = new Map(readLocal().map(s => [s.id, s]));
        const remoteIds = new Set(data.filter(r => !r.deleted).map(r => Number(r.id)));

        // sesja była już w bazie, a teraz jej tam nie ma -> usunięta na innym urządzeniu
        prevSynced.forEach(id => { if (!remoteIds.has(id)) byId.delete(id); });

        data.forEach(r => {
            const id = Number(r.id);
            if (r.deleted) { byId.delete(id); return; }
            const s = { id, name: r.name, timestamp: Number(r.ts), events: r.events };
            this.known.set(id, fp(s));
            if (!byId.has(id)) byId.set(id, s);
        });

        const merged = [...byId.values()].sort((a, b) => a.timestamp - b.timestamp);
        localStorage.setItem(KEY, JSON.stringify(merged));
        this.persistKnown();
        window.renderRecordings?.();
        await this.syncUp();
    },

    scheduleSync() {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.syncUp().catch(console.error), 1500);
    },

    async syncUp() {
        if (this.busy) return;
        const user = await this.user();
        if (!user) return;   // niezalogowany: nic nie idzie do bazy
        this.busy = true;
        try {
            const local = readLocal();
            const localIds = new Set(local.map(s => s.id));
            const now = new Date().toISOString();

            for (const s of local.filter(s => this.known.get(s.id) !== fp(s))) {
                const { error } = await supabaseClient.from('sessions').upsert({
                    user_id: user.id,
                    id: s.id,
                    name: s.name || 'Sesja',
                    ts: s.timestamp || Date.now(),
                    events: s.events || [],
                    ...sessionStats(s),
                    deleted: false,
                    updated_at: now
                }, { onConflict: 'user_id,id' });
                if (error) throw error;
                this.known.set(s.id, fp(s));
            }

            const del = [...this.known.keys()].filter(id => !localIds.has(id));
            if (del.length) {
                // prawdziwe usunięcie wiersza z bazy
                const { error } = await supabaseClient.from('sessions')
                    .delete()
                    .eq('user_id', user.id)
                    .in('id', del);
                if (error) throw error;
                del.forEach(id => this.known.delete(id));
            }
            this.persistKnown();
        } finally {
            this.busy = false;
        }
    }
};

supabaseClient.auth.onAuthStateChange((event) => {
    // bez await i przez setTimeout, żeby uniknąć deadlocka w callbacku Supabase
    if (event === 'SIGNED_IN' || event === 'INITIAL_SESSION') {
        setTimeout(() => window.cloud.pullAndMerge().catch(console.error), 0);
    }
    if (event === 'SIGNED_OUT') {
        window.cloud.enterGuest();
    }
    window.updateAuthUI?.();
});

// każda zmiana piano_sessions w localStorage planuje wysyłkę do bazy
// (syncUp i tak nic nie robi, jeśli nikt nie jest zalogowany)
const origSetItem = Storage.prototype.setItem;
Storage.prototype.setItem = function (k, v) {
    origSetItem.call(this, k, v);
    if (this === localStorage && k === KEY) window.cloud?.scheduleSync();
};