/**
 * OCTANE // KINETIC — Firebase Auth & Offline-First Firestore Sync
 * Provides Google Sign-In and 1.5s debounced cloud backup/restore.
 * Safe fallback: if Firebase config is omitted or incomplete, the app operates
 * 100% offline without crashing or throwing unhandled errors.
 */

import { initializeApp, getApps, getApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged } from 'firebase/auth';
import { getFirestore, doc, setDoc, getDoc } from 'firebase/firestore';
import { store, showToast } from './state.js';
import {
    exportAllStores,
    importAllStores,
    getVehicleProfile,
    getTelemetryLogs,
    getMaintenanceItems,
} from './db-local.js';

// Read config from Vite environment variables
const firebaseConfig = {
    apiKey: import.meta.env?.VITE_FIREBASE_API_KEY || '',
    authDomain: import.meta.env?.VITE_FIREBASE_AUTH_DOMAIN || '',
    projectId: import.meta.env?.VITE_FIREBASE_PROJECT_ID || '',
    storageBucket: import.meta.env?.VITE_FIREBASE_STORAGE_BUCKET || '',
    messagingSenderId: import.meta.env?.VITE_FIREBASE_MESSAGING_SENDER_ID || '',
    appId: import.meta.env?.VITE_FIREBASE_APP_ID || '',
};

let app = null;
let auth = null;
let firestore = null;
let googleProvider = null;
let debounceSyncTimer = null;
let retryTimer = null;
let retryAttempt = 0;
let activeSyncPromise = null;
const RETRY_DELAYS_MS = [5000, 30000, 120000];
const SYNC_DEBOUNCE_MS = 1500;

function buildStoreFingerprint(stores = {}) {
    const keys = [
        'telemetry_logs',
        'maintenance_items',
        'free_notes',
        'legal_docs',
        'ride_sessions',
        'platform_passes',
    ];
    return JSON.stringify(keys.map((k) => {
        const list = Array.isArray(stores[k]) ? stores[k] : [];
        return list
            .map((r) => `${r?.id || ''}|${r?.updatedAt || ''}|${Array.isArray(r?.history) ? r.history.length : ''}|${r?.lastServiceOdo || ''}`)
            .sort();
    }));
}

/**
 * Checks if Firebase environment variables are provided and non-empty.
 * @returns {boolean}
 */
export function isFirebaseConfigured() {
    return Boolean(
        firebaseConfig.apiKey &&
        firebaseConfig.apiKey !== 'YOUR_API_KEY' &&
        firebaseConfig.projectId &&
        firebaseConfig.projectId !== 'YOUR_PROJECT_ID'
    );
}

/**
 * Initializes Firebase App, Auth, and Firestore instances if configured.
 * @returns {boolean} True if initialized successfully, false otherwise.
 */
export function initFirebase() {
    if (!isFirebaseConfigured()) {
        store.setState({ syncStatus: 'offline' });
        return false;
    }

    try {
        if (!getApps().length) {
            app = initializeApp(firebaseConfig);
        } else {
            app = getApp();
        }

        auth = getAuth(app);
        firestore = getFirestore(app);
        googleProvider = new GoogleAuthProvider();
        googleProvider.setCustomParameters({ prompt: 'select_account' });

        // Listen for Auth changes and update store
        onAuthStateChanged(auth, (user) => {
            if (user) {
                store.setState({
                    user: {
                        uid: user.uid,
                        displayName: user.displayName || 'Conductor',
                        email: user.email,
                        photoURL: user.photoURL,
                    },
                    syncStatus: 'syncing',
                });
                // Defer initial cloud pull slightly so Cockpit first paint & interaction stay instant
                setTimeout(() => {
                    pullFromCloud({ silent: true }).catch((pullErr) => {
                        console.warn('[OCTANE SYNC] Pull on login skipped or failed:', pullErr.message);
                    });
                }, 400);
            } else {
                store.setState({ user: null, syncStatus: 'offline' });
            }
        });

        // Los avisos de conexión online/offline viven solo en main.js (antes se mostraban duplicados)

        return true;
    } catch (err) {
        console.warn('[OCTANE SYNC] Firebase initialization warning:', err.message);
        store.setState({ syncStatus: 'offline' });
        return false;
    }
}

/**
 * Signs in user via Google Popup.
 * @returns {Promise<Object|null>}
 */
export async function signInWithGoogle() {
    if (!isFirebaseConfigured()) {
        showToast('FIREBASE NO CONFIGURADO (.ENV)');
        return null;
    }

    try {
        if (!auth) initFirebase();
        const result = await signInWithPopup(auth, googleProvider);
        const user = result.user;
        const userPayload = {
            uid: user.uid,
            displayName: user.displayName || 'Conductor',
            email: user.email,
            photoURL: user.photoURL,
        };
        store.setState({ user: userPayload });
        showToast(`HOLA, ${userPayload.displayName.toUpperCase()}`);
        return userPayload;
    } catch (err) {
        if (err.code === 'auth/popup-closed-by-user') {
            showToast('LOGIN CANCELADO');
            return null;
        }
        console.error('[OCTANE AUTH] Error in signInWithGoogle:', err);
        showToast(`ERROR AUTH: ${err.message || 'FALLO'}`);
        return null;
    }
}

/**
 * Signs out current user.
 * @returns {Promise<void>}
 */
export async function signOutUser() {
    if (!auth) {
        store.setState({ user: null, syncStatus: 'offline' });
        return;
    }
    try {
        await signOut(auth);
        store.setState({ user: null, syncStatus: 'offline' });
        showToast('SESIÓN CERRADA');
    } catch (err) {
        console.error('[OCTANE AUTH] Error in signOutUser:', err);
        showToast('ERROR AL CERRAR SESIÓN');
    }
}

/**
 * Returns current authenticated user or null.
 * @returns {Object|null}
 */
export function getCurrentUser() {
    return store.getState().user;
}

/**
 * Registers an auth observer.
 * @param {Function} callback
 * @returns {Function} Unsubscribe callback
 */
export function onAuthChange(callback) {
    return store.subscribe((state, prevState) => {
        if (state.user !== prevState.user) {
            callback(state.user);
        }
    });
}

/**
 * Triggers a debounced (1.5s) or immediate synchronization to Firestore.
 * Call this after every local write in IndexedDB.
 * @param {Object} [options]
 * @param {boolean} [options.immediate=false]
 */
export function triggerCloudSync(options = {}) {
    if (debounceSyncTimer) {
        clearTimeout(debounceSyncTimer);
        debounceSyncTimer = null;
    }

    if (options && options.immediate) {
        return syncToCloud();
    }

    debounceSyncTimer = setTimeout(async () => {
        debounceSyncTimer = null;
        await syncToCloud();
    }, SYNC_DEBOUNCE_MS);
}

const CLOUD_MAX_BYTES = 850000;
const CLOUD_VOLTAGE_HISTORY_CAP = 180;
const CLOUD_NOTIFIED_STOPS_CAP = 60;
const CLOUD_MAX_TRIPS_DATES = 120;

function extractMainProfile(stores) {
    if (!stores || typeof stores !== 'object') return null;
    if (Array.isArray(stores.vehicle_profile)) {
        return stores.vehicle_profile.find((p) => p && p.id === 'main') || stores.vehicle_profile[0] || null;
    }
    if (stores.vehicle_profile && typeof stores.vehicle_profile === 'object') {
        return stores.vehicle_profile;
    }
    return null;
}

/**
 * Checks whether an incoming cloud vehicle_profile carries any newer metadata,
 * day summaries, trip dates, or gas stations not already present locally.
 * Used to skip expensive IDB merge + full UI re-renders when cloud == local.
 */
function hasIncomingCloudProfileChanges(localProfile, cloudProfile) {
    if (!cloudProfile || typeof cloudProfile !== 'object') return false;
    if (!localProfile || typeof localProfile !== 'object') return true;

    const localTs = localProfile.updatedAt ? (Date.parse(localProfile.updatedAt) || 0) : 0;
    const cloudTs = cloudProfile.updatedAt ? (Date.parse(cloudProfile.updatedAt) || 0) : 0;
    if (cloudTs > localTs) return true;

    const localStations = Array.isArray(localProfile.learnedGasStations) ? localProfile.learnedGasStations.length : 0;
    const cloudStations = Array.isArray(cloudProfile.learnedGasStations) ? cloudProfile.learnedGasStations.length : 0;
    if (cloudStations > localStations) return true;

    const lc = localProfile.gpsCache || {};
    const cc = cloudProfile.gpsCache || {};
    if ((cc.lastSyncedAt || '') > (lc.lastSyncedAt || '')) return true;
    if ((cc.lastTripsSyncedAt || '') > (lc.lastTripsSyncedAt || '')) return true;

    const localDays = lc.days && typeof lc.days === 'object' ? lc.days : {};
    const cloudDays = cc.days && typeof cc.days === 'object' ? cc.days : {};
    for (const dk of Object.keys(cloudDays)) {
        if (!(dk in localDays)) return true;
    }

    const localTrips = lc.tripsByDate && typeof lc.tripsByDate === 'object' ? lc.tripsByDate : {};
    const cloudTrips = cc.tripsByDate && typeof cc.tripsByDate === 'object' ? cc.tripsByDate : {};
    for (const dk of Object.keys(cloudTrips)) {
        const cArr = cloudTrips[dk];
        const lArr = localTrips[dk];
        if (Array.isArray(cArr) && cArr.length > 0 && (!Array.isArray(lArr) || lArr.length < cArr.length)) {
            return true;
        }
    }

    return false;
}

function sanitizeProfileForCloud(profile) {
    if (!profile || typeof profile !== 'object') return profile;
    const { gpsCache: rawCache, gpsConfig: rawConfig, ...restProfile } = profile;
    const cleanProfile = JSON.parse(JSON.stringify(restProfile));

    if (rawConfig && typeof rawConfig === 'object') {
        cleanProfile.gpsConfig = {
            ...JSON.parse(JSON.stringify(rawConfig)),
            password: ''
        };
    }

    if (rawCache && typeof rawCache === 'object') {
        const {
            tripsByDate: rawTripsByDate,
            tripsMeta: rawTripsMeta,
            voltageHistory: rawVoltageHistory,
            notifiedStopIds: rawNotifiedStopIds,
            ...restCache
        } = rawCache;

        const cleanCache = JSON.parse(JSON.stringify(restCache));

        // Strip heavy trackPoints WHILE cloning — never JSON-stringify raw trackPoints arrays
        if (rawTripsByDate && typeof rawTripsByDate === 'object') {
            const cleanTripsByDate = {};
            for (const dateKey of Object.keys(rawTripsByDate)) {
                const dayTrips = rawTripsByDate[dateKey];
                if (Array.isArray(dayTrips)) {
                    cleanTripsByDate[dateKey] = dayTrips.map((trip) => {
                        if (!trip || typeof trip !== 'object') return trip;
                        const { trackPoints: _stripTrackPoints, ...lightTrip } = trip;
                        return { ...lightTrip };
                    });
                } else {
                    cleanTripsByDate[dateKey] = dayTrips;
                }
            }
            cleanCache.tripsByDate = cleanTripsByDate;
        }

        if (rawTripsMeta && typeof rawTripsMeta === 'object') {
            const cleanMeta = {};
            for (const dateKey of Object.keys(rawTripsMeta)) {
                const meta = rawTripsMeta[dateKey];
                if (meta && typeof meta === 'object') {
                    const {
                        tracksUnavailable: _tu,
                        emptyUpstreamConfirmed: _euc,
                        ...restMeta
                    } = meta;
                    cleanMeta[dateKey] = { ...restMeta };
                } else {
                    cleanMeta[dateKey] = meta;
                }
            }
            cleanCache.tripsMeta = cleanMeta;
        }

        if (Array.isArray(rawVoltageHistory)) {
            const sliced = rawVoltageHistory.length > CLOUD_VOLTAGE_HISTORY_CAP
                ? rawVoltageHistory.slice(-CLOUD_VOLTAGE_HISTORY_CAP)
                : rawVoltageHistory;
            cleanCache.voltageHistory = sliced.map((s) => (s && typeof s === 'object' ? { ...s } : s));
        }

        if (Array.isArray(rawNotifiedStopIds)) {
            cleanCache.notifiedStopIds = rawNotifiedStopIds.length > CLOUD_NOTIFIED_STOPS_CAP
                ? rawNotifiedStopIds.slice(-CLOUD_NOTIFIED_STOPS_CAP)
                : rawNotifiedStopIds.slice();
        }

        cleanProfile.gpsCache = cleanCache;
    }

    return cleanProfile;
}

/**
 * Sanitizes an IndexedDB snapshot before uploading to Cloud Firestore:
 * - Deep-clones snapshot safely without mutating the original object or serializing heavy `trackPoints`
 * - Strips heavy `trackPoints` arrays from `gpsCache.tripsByDate[dateKey]`
 * - Caps `gpsCache.voltageHistory` (latest 180) and `gpsCache.notifiedStopIds` (latest 60)
 * - Clears `gpsConfig.password` so GPS credentials stay exclusively local
 * - Prunes oldest `tripsByDate` keys (keeping latest 120 dates) if UTF-8 payload exceeds 850,000 bytes
 *
 * @param {Object} snapshot
 * @returns {Object}
 */
export function sanitizeSnapshotForCloud(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') {
        return {};
    }

    const { stores: rawStores, ...topRest } = snapshot;
    const cloned = JSON.parse(JSON.stringify(topRest));
    const profiles = [];

    if (rawStores && typeof rawStores === 'object') {
        const cleanStores = {};
        for (const [storeName, storeVal] of Object.entries(rawStores)) {
            if (storeName === 'vehicle_profile') {
                if (Array.isArray(storeVal)) {
                    const sanitizedArr = storeVal.map((p) => sanitizeProfileForCloud(p));
                    cleanStores.vehicle_profile = sanitizedArr;
                    for (const p of sanitizedArr) {
                        if (p && typeof p === 'object') profiles.push(p);
                    }
                } else if (storeVal && typeof storeVal === 'object') {
                    const sanitizedObj = sanitizeProfileForCloud(storeVal);
                    cleanStores.vehicle_profile = sanitizedObj;
                    profiles.push(sanitizedObj);
                } else {
                    cleanStores.vehicle_profile = storeVal;
                }
            } else {
                cleanStores[storeName] = storeVal !== undefined ? JSON.parse(JSON.stringify(storeVal)) : storeVal;
            }
        }
        cloned.stores = cleanStores;
    }

    const encoder = new TextEncoder();
    const byteLength = (obj) => encoder.encode(JSON.stringify(obj)).length;

    if (byteLength(cloned) > CLOUD_MAX_BYTES) {
        for (const profile of profiles) {
            const tripsByDate = profile?.gpsCache?.tripsByDate;
            if (tripsByDate && typeof tripsByDate === 'object') {
                const sortedDates = Object.keys(tripsByDate).sort();
                if (sortedDates.length > CLOUD_MAX_TRIPS_DATES) {
                    const toPrune = sortedDates.slice(0, sortedDates.length - CLOUD_MAX_TRIPS_DATES);
                    for (const dateKey of toPrune) {
                        delete tripsByDate[dateKey];
                        if (profile?.gpsCache?.tripsMeta && dateKey in profile.gpsCache.tripsMeta) {
                            delete profile.gpsCache.tripsMeta[dateKey];
                        }
                    }
                }
            }
        }
    }

    return cloned;
}

/**
 * Executes immediate synchronization of all IndexedDB stores to Cloud Firestore.
 * @returns {Promise<boolean>}
 */
export async function syncToCloud() {
    const user = store.getState().user;
    if (!user || !user.uid || !isFirebaseConfigured() || !firestore) {
        return false;
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
        store.setState({ syncStatus: 'offline' });
        return false;
    }

    if (activeSyncPromise) {
        try { await activeSyncPromise; } catch (_) {}
    }

    const run = (async () => {
        try {
            store.setState({ syncStatus: 'syncing' });

            const docRef = doc(firestore, 'users', user.uid, 'snapshots', 'master');
            let rawSnapshot = await exportAllStores();

            // Fusionar primero lo que haya en la nube (p. ej. registros del celular) solo si trae novedades
            try {
                const cloudSnap = await getDoc(docRef);
                if (cloudSnap.exists() && cloudSnap.data()?.stores) {
                    const cloudData = cloudSnap.data();
                    const localFp = buildStoreFingerprint(rawSnapshot.stores);
                    const cloudFp = buildStoreFingerprint(cloudData.stores);
                    const profileChanged = hasIncomingCloudProfileChanges(
                        extractMainProfile(rawSnapshot.stores),
                        extractMainProfile(cloudData.stores)
                    );
                    if (localFp !== cloudFp || profileChanged) {
                        await importAllStores(cloudData, { merge: true });
                        await refreshFromLocal();
                        rawSnapshot = await exportAllStores();
                    }
                }
            } catch (mergeErr) {
                console.warn('[OCTANE SYNC] Pre-push merge skipped:', mergeErr.message);
            }

            const snapshot = sanitizeSnapshotForCloud(rawSnapshot);

            await setDoc(docRef, {
                ...snapshot,
                uid: user.uid,
                userEmail: user.email,
                syncedAt: new Date().toISOString(),
                clientAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'OCTANE/1.0',
            }, { merge: true });

            const now = Date.now();
            retryAttempt = 0;
            if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
            store.setState({
                syncStatus: 'synced',
                lastSyncTimestamp: now,
            });

            return true;
        } catch (err) {
            console.warn('[OCTANE SYNC] Cloud sync failed:', err.message);
            store.setState({ syncStatus: 'error' });
            // Reintento automático con espera creciente (5 s, 30 s, 2 min); luego queda el reintento manual
            if (!retryTimer && retryAttempt < RETRY_DELAYS_MS.length) {
                const delay = RETRY_DELAYS_MS[retryAttempt++];
                retryTimer = setTimeout(() => { retryTimer = null; syncToCloud(); }, delay);
            }
            return false;
        }
    })();

    activeSyncPromise = run;
    try {
        return await run;
    } finally {
        if (activeSyncPromise === run) activeSyncPromise = null;
    }
}

/**
 * Relee IndexedDB, actualiza el store y avisa a las vistas abiertas para que se repinten.
 * @returns {Promise<Array>} logs actuales
 */
async function refreshFromLocal() {
    const [profile, logs, maintenanceItems] = await Promise.all([
        getVehicleProfile(),
        getTelemetryLogs(),
        getMaintenanceItems(),
    ]);
    store.setState({
        vehicleProfile: profile,
        telemetryLogs: logs,
        maintenanceItems,
        fuelPriceCop: profile.fuelPriceCop || store.getState().fuelPriceCop,
    });
    if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('octane:logs-updated', { detail: { logs } }));
        window.dispatchEvent(new CustomEvent('octane:maintenance-updated', { detail: { items: maintenanceItems } }));
        window.dispatchEvent(new CustomEvent('octane:notes-changed'));
        window.dispatchEvent(new CustomEvent('octane:legal-docs-updated'));
        window.dispatchEvent(new CustomEvent('octane:rides-updated'));
        window.dispatchEvent(new CustomEvent('octane:profile-updated'));
    }
    return logs;
}

let lastAutoPull = 0;
function autoPull() {
    const now = Date.now();
    if (now - lastAutoPull < 10000 || document.visibilityState === 'hidden') return;
    lastAutoPull = now;
    pullFromCloud({ silent: true });
}

function flushPendingSync() {
    if (debounceSyncTimer) {
        clearTimeout(debounceSyncTimer);
        debounceSyncTimer = null;
        syncToCloud();
    }
}

if (typeof window !== 'undefined') {
    // Traer cambios de otros dispositivos al volver a la pestaña, recuperar conexión o cada 60 s
    // y empujar escrituras pendientes antes de cerrar o bloquear el móvil
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
            flushPendingSync();
        } else {
            autoPull();
        }
    });
    window.addEventListener('pagehide', flushPendingSync);
    window.addEventListener('focus', autoPull);
    window.addEventListener('online', () => {
        flushPendingSync();
        autoPull();
    });
    setInterval(autoPull, 60000);
}

/**
 * Pulls the latest snapshot from Cloud Firestore, merges into local IndexedDB,
 * updates all views, and pushes back sanitized snapshot if local had unsynced changes.
 * @returns {Promise<boolean>}
 */
export async function pullFromCloud({ silent = false } = {}) {
    const user = store.getState().user;
    if (!user || !user.uid || !isFirebaseConfigured() || !firestore) {
        return false;
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine) return false;

    try {
        store.setState({ syncStatus: 'syncing' });

        const docRef = doc(firestore, 'users', user.uid, 'snapshots', 'master');
        const docSnap = await getDoc(docRef);

        if (!docSnap.exists()) {
            // First time user in cloud: push local data to seed cloud
            await syncToCloud();
            return true;
        }

        const cloudData = docSnap.data();
        if (cloudData && cloudData.stores) {
            const beforeSnap = await exportAllStores();
            const beforeFp = buildStoreFingerprint(beforeSnap.stores);
            const cloudFp = buildStoreFingerprint(cloudData.stores);
            const localProfile = extractMainProfile(beforeSnap.stores);
            const cloudProfile = extractMainProfile(cloudData.stores);
            const hasCloudProfileDelta = hasIncomingCloudProfileChanges(localProfile, cloudProfile);

            let afterSnap = beforeSnap;
            let afterFp = beforeFp;
            let changed = false;

            if (beforeFp !== cloudFp || hasCloudProfileDelta) {
                await importAllStores(cloudData, { merge: true });
                await refreshFromLocal();

                afterSnap = await exportAllStores();
                afterFp = buildStoreFingerprint(afterSnap.stores);
                changed = beforeFp !== afterFp;
            }

            // Si este dispositivo tenía registros locales no subidos aún, empujarlos sanitizados a Firestore
            if (afterFp !== cloudFp) {
                const sanitized = sanitizeSnapshotForCloud(afterSnap);
                await setDoc(docRef, {
                    ...sanitized,
                    uid: user.uid,
                    userEmail: user.email,
                    syncedAt: new Date().toISOString(),
                    clientAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'OCTANE/1.0',
                }, { merge: true });
            }

            // En pulls automáticos solo avisar cuando realmente llegaron datos nuevos
            store.setState({ syncStatus: 'synced', lastSyncTimestamp: Date.now() });
            if (changed || !silent) showToast('NUBE SINCRONIZADA');
            return true;
        }

        store.setState({ syncStatus: 'synced' });
        return false;
    } catch (err) {
        console.warn('[OCTANE SYNC] Cloud pull failed:', err.message);
        store.setState({ syncStatus: 'error' });
        return false;
    }
}
