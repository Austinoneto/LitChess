/**
 * ============================================================================
 * LITCHESS INSTITUTIONAL CLIENT ENGINE (public/app.js) — V3 VAULT & CUBE BUILD
 * Wired to LitSocial (public/social.js) + Zero-Trust Oracle V3 (server.js)
 * Upgrades:
 *  - Auto-syncs CONTRACT_ADDRESS, CHAIN_ID & V2 capability from /api/config
 *  - Non-Custodial Session Vault UI (Deposit, Withdraw, 24h Bounded Session Key)
 *  - Zero-Popup Instant Vault Matchmaking (EIP-712 VaultMatchAgreement)
 *  - Elo-Calibrated Asymmetric Odds wagering toggle
 *  - Mid-Game Doubling Cube (2x -> 4x -> 8x via dual EIP-712 co-signing)
 *  - Zero-Trust EIP-712 Co-Signed Settlement (resolveMatchBySignedState)
 *  - All Part 2 hardened fixes intact (sessionStorage keys, premoves, spectator
 *    win banners, iterative-deepening bot, monotonic evalReqId, challenge boot)
 * ============================================================================
 */

var board = null;
var game = new Chess();
var analysisGame = new Chess();

const WS_URL = window.LITCHESS_WS_URL ||
    (location.protocol === 'https:' ? `wss://${location.host}/ws` : `ws://${location.hostname || 'localhost'}:${location.port || '8080'}`);

const MAX_STAKE_ZKLTC = 5;
function normalizeStake(raw) {
    const n = Number(raw);
    if (!isFinite(n) || n <= 0 || n > MAX_STAKE_ZKLTC) return null;
    const s = n.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
    return (s === '' || s === '0') ? null : s;
}
window.normalizeStake = normalizeStake;

const GUEST_ID_KEY = 'litchess_guest_id';
const GUEST_NAME_KEY = 'litchess_guest_name';

function getOrCreateGuestIdentity() {
    let gid = localStorage.getItem(GUEST_ID_KEY);
    if (!gid || gid.length < 6) {
        const randHex = Array.from(crypto.getRandomValues(new Uint8Array(6)))
            .map(b => b.toString(16).padStart(2, '0')).join('');
        gid = 'guest_' + randHex;
        localStorage.setItem(GUEST_ID_KEY, gid);
    }
    let gname = localStorage.getItem(GUEST_NAME_KEY);
    if (!gname || ['player', 'guest', 'anon'].includes(gname.trim().toLowerCase())) {
        gname = 'Guest_' + gid.slice(-4).toUpperCase();
        localStorage.setItem(GUEST_NAME_KEY, gname);
    }
    return { guestId: gid, guestName: gname };
}

const guestIdentity = getOrCreateGuestIdentity();
var myGuestId = guestIdentity.guestId;
var myUsername = guestIdentity.guestName;
var opponentUsername = "Opponent";
var opponentWallet = null;
var spectatorWhiteName = "White";
var spectatorBlackName = "Black";
var isReplayMode = false;
var replayWhiteName = "White";
var replayBlackName = "Black";
var localClientId = "client_" + Math.random().toString(36).substring(2, 15);
var mySessionId = null;

var userWalletAddress = null;
var authSignature = null;
var web3Provider = null;
var chessContractInstance = null;
var activeMatchId = null;
var createdChallengeMatchId = null;
var pendingChallengeInvite = null;
var signer = null;
var p2pSocket = null;
var p2pReconnectTimer = null;
var lobbySocket = null;
var lobbyReconnectTimer = null;
var myAssignedColor = 'w';

var currentMode = '2p';
var isPaidMode = true;
var isVaultMatch = false;
var cubeMultiplier = 1;
var cubeOwner = null;
var pendingCubeOffer = false;
var pendingCubeSent = false;
var isBotThinking = false;
var gameResultSettled = false;
var isMatchActive = false;
var isAnalysisMode = false;
var pendingDrawOffer = false;
var pendingRematchOffer = false;
var opponentDisconnectTimer = null;
var isAuthenticated = false;
var pendingPremoves = [];
var selectedSquare = null;
var lastTimeoutClaimAt = 0;
var evalReqCounter = 0;
var openingCountdownInterval = null;

const STORAGE_KEY = 'litchess_game_state';
const SESSION_DELEGATE_PREFIX = 'litchess_delegate_siwe_v1_';
const LEGACY_DELEGATE_PREFIXES = ['litchess_delegate_auth_', 'litchess_delegate_v2_'];
const VAULT_DELEGATE_PREFIX = 'litchess_vault_key_';
const DELEGATE_TTL_MS = 24 * 60 * 60 * 1000;

var CONTRACT_ADDRESS = "0xd5CD3c90eBF65052711a9d3215C71eb1a5f73CAE";
var USERNAME_REGISTRY_ADDRESS = "0x7ff44d488B5e75adF4ba35B9fbAca68ce9BE92AE";
var ACTIVE_CHAIN_ID = 4441;
var contractSupportsV2Vault = false;
var cachedVaultBalanceEth = 0;
var cachedVaultSession = null;

const USERNAME_REGISTRY_ABI = [
    "function registerUsername(string _name) external",
    "function getUsername(address _user) external view returns (string)"
];
var completedMatches = new Set();

// ============================================================================
// 0. SERVER CONFIG SYNC & DELEGATED SESSION KEY MANAGERS (sessionStorage)
// ============================================================================
async function syncServerPublicConfig() {
    try {
        const res = await fetch('/api/config', { cache: 'no-store' });
        if (!res.ok) return;
        const cfg = await res.json();
        if (cfg.contractAddress && ethers.utils.isAddress(cfg.contractAddress)) {
            CONTRACT_ADDRESS = cfg.contractAddress;
        }
        if (cfg.usernameRegistryAddress && ethers.utils.isAddress(cfg.usernameRegistryAddress)) {
            USERNAME_REGISTRY_ADDRESS = cfg.usernameRegistryAddress;
        }
        if (cfg.chainId) ACTIVE_CHAIN_ID = Number(cfg.chainId);
        if (typeof cfg.isV2Contract === 'boolean') {
            contractSupportsV2Vault = cfg.isV2Contract;
            if (contractSupportsV2Vault) contractSupportsExtendedTc = true;
            updateVaultAvailabilityUI();
        }
    } catch (_) {}
}

let pendingDelegatePromise = null;

function purgeLegacyDelegatedSessions(cleanWallet) {
    LEGACY_DELEGATE_PREFIXES.forEach((prefix) => {
        try { localStorage.removeItem(prefix + cleanWallet); } catch (_) {}
        try { sessionStorage.removeItem(prefix + cleanWallet); } catch (_) {}
    });
}

function generateSiweNonce() {
    return Array.from(crypto.getRandomValues(new Uint8Array(8)))
        .map(b => b.toString(16).padStart(2, '0')).join('');
}

function buildSiweDelegatedSessionMessage({ walletAddress, delegateAddress, issuedAtMs, expiresAtMs, nonce }) {
    const domain = (window.location && window.location.host) ? window.location.host : 'localhost';
    const uri = (window.location && window.location.origin && window.location.origin !== 'null')
        ? window.location.origin
        : `https://${domain}`;
    const checksumWallet = ethers.utils.getAddress(walletAddress);
    const checksumDelegate = ethers.utils.getAddress(delegateAddress);
    const chainId = Number(ACTIVE_CHAIN_ID || 4441);
    const issuedAtIso = new Date(issuedAtMs).toISOString();
    const expiresAtIso = new Date(expiresAtMs).toISOString();

    return [
        `${domain} wants you to sign in with your Ethereum account:`,
        checksumWallet,
        '',
        'Sign in to LitChess to authorize a temporary 24-hour browser session key (no gas fee, no on-chain transaction).',
        '',
        `URI: ${uri}`,
        'Version: 1',
        `Chain ID: ${chainId}`,
        `Nonce: ${nonce}`,
        `Issued At: ${issuedAtIso}`,
        `Expiration Time: ${expiresAtIso}`,
        'Resources:',
        `- urn:litchess:delegate:${checksumDelegate}`
    ].join('\n');
}

function getCachedDelegatedSession(walletAddress) {
    if (!walletAddress) return null;
    const cleanWallet = walletAddress.toLowerCase();
    purgeLegacyDelegatedSessions(cleanWallet);
    const storageKey = SESSION_DELEGATE_PREFIX + cleanWallet;
    const currentHost = (window.location && window.location.host) ? window.location.host.toLowerCase() : '';
    try {
        const cachedRaw = sessionStorage.getItem(storageKey);
        if (cachedRaw) {
            const cached = JSON.parse(cachedRaw);
            if (
                cached &&
                cached.delegatePrivateKey &&
                cached.delegateAddress &&
                cached.delegateSignature &&
                cached.delegateMessage &&
                cached.delegateExpiresAt &&
                (!cached.domain || cached.domain.toLowerCase() === currentHost) &&
                (!cached.chainId || Number(cached.chainId) === Number(ACTIVE_CHAIN_ID || 4441)) &&
                Date.now() < Number(cached.delegateExpiresAt) - 60000
            ) {
                const delegateWallet = new ethers.Wallet(cached.delegatePrivateKey);
                const cleanDelegate = delegateWallet.address.toLowerCase();
                const expMs = Number(cached.delegateExpiresAt);
                const recovered = ethers.utils.verifyMessage(cached.delegateMessage, cached.delegateSignature).toLowerCase();
                if (
                    recovered === cleanWallet &&
                    cleanDelegate === cached.delegateAddress.toLowerCase() &&
                    cached.delegateMessage.toLowerCase().includes(`urn:litchess:delegate:${cleanDelegate}`)
                ) {
                    return {
                        delegateWallet,
                        delegateAddress: cleanDelegate,
                        delegateSignature: cached.delegateSignature,
                        delegateExpiresAt: expMs,
                        delegateMessage: cached.delegateMessage
                    };
                }
            }
            sessionStorage.removeItem(storageKey);
        }
    } catch (_) {
        try { sessionStorage.removeItem(storageKey); } catch (__) {}
    }
    return null;
}
window.getCachedDelegatedSession = getCachedDelegatedSession;

async function getOrCreateDelegatedSession(walletAddress, signerInstance) {
    if (!walletAddress || !signerInstance) return null;
    const cleanWallet = walletAddress.toLowerCase();
    const cached = getCachedDelegatedSession(cleanWallet);
    if (cached) return cached;

    if (pendingDelegatePromise) return pendingDelegatePromise;

    const storageKey = SESSION_DELEGATE_PREFIX + cleanWallet;
    pendingDelegatePromise = (async () => {
        try {
            const delegateWallet = ethers.Wallet.createRandom();
            const cleanDelegate = delegateWallet.address.toLowerCase();
            const issuedAtMs = Date.now();
            const delegateExpiresAt = issuedAtMs + DELEGATE_TTL_MS;
            const nonce = generateSiweNonce();
            const delegateMessage = buildSiweDelegatedSessionMessage({
                walletAddress: cleanWallet,
                delegateAddress: cleanDelegate,
                issuedAtMs,
                expiresAtMs: delegateExpiresAt,
                nonce
            });
            const delegateSignature = await signerInstance.signMessage(delegateMessage);

            const payload = {
                wallet: cleanWallet,
                domain: (window.location && window.location.host) ? window.location.host.toLowerCase() : '',
                chainId: Number(ACTIVE_CHAIN_ID || 4441),
                delegateAddress: cleanDelegate,
                delegatePrivateKey: delegateWallet.privateKey,
                delegateSignature,
                delegateExpiresAt,
                delegateMessage
            };
            sessionStorage.setItem(storageKey, JSON.stringify(payload));
            const bundle = {
                delegateWallet,
                delegateAddress: cleanDelegate,
                delegateSignature,
                delegateExpiresAt,
                delegateMessage
            };
            if (window.LitSocial && typeof window.LitSocial.onDelegatedSessionReady === 'function') {
                setTimeout(() => window.LitSocial.onDelegatedSessionReady(), 0);
            }
            return bundle;
        } finally {
            pendingDelegatePromise = null;
        }
    })();

    return pendingDelegatePromise;
}
window.getOrCreateDelegatedSession = getOrCreateDelegatedSession;

// On-chain Vault Session Delegate Key (stored strictly in sessionStorage)
function getLocalVaultDelegateWallet(walletAddress) {
    if (!walletAddress) return null;
    try {
        const raw = sessionStorage.getItem(VAULT_DELEGATE_PREFIX + walletAddress.toLowerCase());
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (parsed && parsed.privateKey) {
            return new ethers.Wallet(parsed.privateKey);
        }
    } catch (_) {}
    return null;
}

function saveLocalVaultDelegateWallet(walletAddress, delegateWallet) {
    if (!walletAddress || !delegateWallet) return;
    sessionStorage.setItem(
        VAULT_DELEGATE_PREFIX + walletAddress.toLowerCase(),
        JSON.stringify({ address: delegateWallet.address.toLowerCase(), privateKey: delegateWallet.privateKey })
    );
}

function clearLocalVaultDelegateWallet(walletAddress) {
    if (!walletAddress) return;
    try { sessionStorage.removeItem(VAULT_DELEGATE_PREFIX + walletAddress.toLowerCase()); } catch (_) {}
}

// ============================================================================
// 1. NON-BLOCKING TOAST NOTIFICATION SYSTEM
// ============================================================================
function showToast(message, type = 'info', duration = 4000) {
    const container = document.getElementById('toast-container');
    if (!container) return;
    const toast = document.createElement('div');
    toast.className = `lit-toast toast-${type}`;
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => {
        toast.style.opacity = '0';
        toast.style.transition = 'opacity 0.25s ease';
        setTimeout(() => toast.remove(), 260);
    }, duration);
}
window.showToast = showToast;

// ============================================================================
// 2. PROCEDURAL WEB AUDIO SYNTHESIZER & GLOBAL EVENT BUS
// ============================================================================
class SoundManager {
    constructor() {
        this.audioCtx = null;
        this.buffers = {};
        this.rawBuffers = {};
        this.decoding = {};
        this.enabled = true;
        this.volume = 0.55;
        this._unlockBound = false;
    }

    init() {
        if (!this.audioCtx) {
            const AudioContextClass = window.AudioContext || window.webkitAudioContext;
            if (AudioContextClass) this.audioCtx = new AudioContextClass();
        }
        if (this.audioCtx && (this.audioCtx.state === 'suspended' || this.audioCtx.state === 'interrupted')) {
            this.audioCtx.resume().catch(() => {});
        }
    }

    bindUnlockListeners() {
        if (this._unlockBound) return;
        this._unlockBound = true;
        const unlock = () => {
            this.init();
            if (this.audioCtx) {
                if (this.audioCtx.state === 'suspended' || this.audioCtx.state === 'interrupted') {
                    this.audioCtx.resume().catch(() => {});
                }
                this.decodeAllPending();
            }
        };
        ['pointerdown', 'touchstart', 'touchend', 'click', 'keydown'].forEach(evt => {
            window.addEventListener(evt, unlock, { passive: true });
        });
    }

    async loadSound(name, urls) {
        const candidates = Array.isArray(urls) ? urls : [urls];
        for (const url of candidates) {
            try {
                const response = await fetch(url);
                if (!response.ok) continue;
                const arrayBuffer = await response.arrayBuffer();
                if (!arrayBuffer || arrayBuffer.byteLength === 0) continue;
                this.rawBuffers[name] = arrayBuffer;
                if (this.audioCtx) {
                    this._decodeOne(name);
                }
                return;
            } catch (_) {}
        }
    }

    _decodeOne(name) {
        if (!this.audioCtx || this.buffers[name] || this.decoding[name] || !this.rawBuffers[name]) {
            return Promise.resolve(this.buffers[name] || null);
        }
        const copy = this.rawBuffers[name].slice(0);
        const promise = new Promise((resolve) => {
            try {
                const maybePromise = this.audioCtx.decodeAudioData(
                    copy,
                    (decoded) => {
                        this.buffers[name] = decoded;
                        delete this.decoding[name];
                        resolve(decoded);
                    },
                    () => {
                        delete this.decoding[name];
                        resolve(null);
                    }
                );
                if (maybePromise && typeof maybePromise.then === 'function') {
                    maybePromise.then((decoded) => {
                        if (decoded) this.buffers[name] = decoded;
                        delete this.decoding[name];
                        resolve(decoded || null);
                    }).catch(() => {
                        delete this.decoding[name];
                        resolve(null);
                    });
                }
            } catch (_) {
                delete this.decoding[name];
                resolve(null);
            }
        });
        this.decoding[name] = promise;
        return promise;
    }

    decodeAllPending() {
        Object.keys(this.rawBuffers).forEach((name) => {
            if (!this.buffers[name]) this._decodeOne(name);
        });
    }

    _playBuffer(buffer) {
        if (!this.audioCtx || !buffer) return;
        const source = this.audioCtx.createBufferSource();
        source.buffer = buffer;
        const gainNode = this.audioCtx.createGain();
        gainNode.gain.value = this.volume;
        source.connect(gainNode);
        gainNode.connect(this.audioCtx.destination);
        source.start(0);
    }

    play(name) {
        if (!this.enabled) return;
        this.init();
        if (!this.audioCtx) return;

        if (this.buffers[name]) {
            this._playBuffer(this.buffers[name]);
            return;
        }

        // If MP3 bytes are already fetched but not yet decoded, decode and play MP3 immediately
        if (this.rawBuffers[name]) {
            this._decodeOne(name).then((decoded) => {
                if (decoded) this._playBuffer(decoded);
                else this._playSynth(name);
            });
            return;
        }

        this._playSynth(name);
    }

    _playSynth(name) {
        const ctx = this.audioCtx;
        if (!ctx) return;
        const now = ctx.currentTime;

        if (name === 'move') {
            this._synthTone(ctx, 155, 85, 0.075, 'triangle', now, 0.45);
        } else if (name === 'capture') {
            this._synthTone(ctx, 290, 95, 0.095, 'sawtooth', now, 0.6);
            this._synthTone(ctx, 180, 65, 0.08, 'triangle', now + 0.015, 0.5);
        } else if (name === 'castle') {
            this._synthTone(ctx, 160, 90, 0.07, 'triangle', now, 0.45);
            this._synthTone(ctx, 145, 80, 0.075, 'triangle', now + 0.085, 0.45);
        } else if (name === 'check') {
            this._synthTone(ctx, 587.33, 580, 0.22, 'sine', now, 0.45);
            this._synthTone(ctx, 880, 875, 0.25, 'sine', now + 0.05, 0.35);
        } else if (name === 'promotion') {
            [523.25, 659.25, 783.99, 1046.5].forEach((freq, idx) => {
                this._synthTone(ctx, freq, freq, 0.12, 'triangle', now + idx * 0.06, 0.35);
            });
        } else if (name === 'gameStart') {
            this._synthTone(ctx, 440, 440, 0.14, 'sine', now, 0.35);
            this._synthTone(ctx, 659.25, 659.25, 0.22, 'sine', now + 0.1, 0.4);
        } else if (name === 'gameEnd') {
            [523.25, 659.25, 783.99].forEach((freq, idx) => {
                this._synthTone(ctx, freq, freq, 0.28, 'sine', now + idx * 0.09, 0.38);
            });
        } else if (name === 'notification') {
            this._synthTone(ctx, 740, 740, 0.12, 'sine', now, 0.3);
            this._synthTone(ctx, 987.77, 987.77, 0.18, 'sine', now + 0.09, 0.3);
        }
    }

    _synthTone(ctx, startFreq, endFreq, duration, waveType, startTime, gainScale) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = waveType;
        osc.frequency.setValueAtTime(startFreq, startTime);
        if (startFreq !== endFreq) {
            osc.frequency.exponentialRampToValueAtTime(Math.max(20, endFreq), startTime + duration);
        }
        gain.gain.setValueAtTime(this.volume * gainScale, startTime);
        gain.gain.exponentialRampToValueAtTime(0.001, startTime + duration);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(startTime);
        osc.stop(startTime + duration + 0.01);
    }
}

const soundManager = new SoundManager();

const EventBus = {
    events: {},
    on(event, callback) { (this.events[event] = this.events[event] || []).push(callback); },
    off(event, callback) {
        if (!this.events[event]) return;
        this.events[event] = this.events[event].filter(cb => cb !== callback);
    },
    emit(event, data) { (this.events[event] || []).forEach(cb => cb(data)); }
};
window.EventBus = EventBus;

// ============================================================================
// 3. ITERATIVE-DEEPENING ALPHA-BETA ENGINE (TIME-BUDGETED + DISTINCT MASTER)
// ============================================================================
const botWorkerCode = `
    importScripts('https://cdnjs.cloudflare.com/ajax/libs/chess.js/0.10.3/chess.min.js');

    const PIECE_VALUES = { p: 100, n: 320, b: 335, r: 500, q: 900, k: 20000 };

    const PST = {
        p: [
             0,  0,  0,  0,  0,  0,  0,  0,
            55, 60, 60, 65, 65, 60, 60, 55,
            15, 15, 25, 35, 35, 25, 15, 15,
             5,  5, 12, 28, 28, 12,  5,  5,
             0,  0,  0, 22, 22,  0,  0,  0,
             5, -5,-10,  0,  0,-10, -5,  5,
             5, 10, 10,-22,-22, 10, 10,  5,
             0,  0,  0,  0,  0,  0,  0,  0
        ],
        n: [
            -50,-40,-30,-30,-30,-30,-40,-50,
            -40,-20,  0,  0,  0,  0,-20,-40,
            -30,  0, 12, 16, 16, 12,  0,-30,
            -30,  5, 16, 22, 22, 16,  5,-30,
            -30,  0, 16, 22, 22, 16,  0,-30,
            -30,  5, 12, 16, 16, 12,  5,-30,
            -40,-20,  0,  5,  5,  0,-20,-40,
            -50,-40,-30,-30,-30,-30,-40,-50
        ],
        b: [
            -20,-10,-10,-10,-10,-10,-10,-20,
            -10,  0,  0,  0,  0,  0,  0,-10,
            -10,  0,  8, 12, 12,  8,  0,-10,
            -10,  6,  6, 12, 12,  6,  6,-10,
            -10,  0, 12, 12, 12, 12,  0,-10,
            -10, 10, 10, 10, 10, 10, 10,-10,
            -10,  6,  0,  0,  0,  0,  6,-10,
            -20,-10,-10,-10,-10,-10,-10,-20
        ],
        r: [
              0,  0,  0,  0,  0,  0,  0,  0,
              8, 14, 14, 14, 14, 14, 14,  8,
             -5,  0,  0,  0,  0,  0,  0, -5,
             -5,  0,  0,  0,  0,  0,  0, -5,
             -5,  0,  0,  0,  0,  0,  0, -5,
             -5,  0,  0,  0,  0,  0,  0, -5,
             -5,  0,  0,  0,  0,  0,  0, -5,
              0,  0,  0,  6,  6,  0,  0,  0
        ],
        q: [
            -20,-10,-10, -5, -5,-10,-10,-20,
            -10,  0,  0,  0,  0,  0,  0,-10,
            -10,  0,  5,  5,  5,  5,  0,-10,
             -5,  0,  5,  5,  5,  5,  0, -5,
              0,  0,  5,  5,  5,  5,  0, -5,
            -10,  5,  5,  5,  5,  5,  0,-10,
            -10,  0,  5,  0,  0,  0,  0,-10,
            -20,-10,-10, -5, -5,-10,-10,-20
        ],
        k_midgame: [
            -30,-40,-40,-50,-50,-40,-40,-30,
            -30,-40,-40,-50,-50,-40,-40,-30,
            -30,-40,-40,-50,-50,-40,-40,-30,
            -30,-40,-40,-50,-50,-40,-40,-30,
            -20,-30,-30,-40,-40,-30,-30,-20,
            -10,-20,-20,-20,-20,-20,-20,-10,
             20, 20,  0,  0,  0,  0, 20, 20,
             20, 30, 10,  0,  0, 10, 30, 20
        ],
        k_endgame: [
            -50,-40,-30,-20,-20,-30,-40,-50,
            -30,-20,-10,  0,  0,-10,-20,-30,
            -30,-10, 20, 30, 30, 20,-10,-30,
            -30,-10, 30, 42, 42, 30,-10,-30,
            -30,-10, 30, 42, 42, 30,-10,-30,
            -30,-10, 20, 30, 30, 20,-10,-30,
            -30,-30,  0,  0,  0,  0,-30,-30,
            -50,-30,-30,-30,-30,-30,-30,-50
        ]
    };

    let searchDeadline = 0;
    let searchAborted = false;
    let nodesVisited = 0;

    function isTimeUp() {
        nodesVisited++;
        if ((nodesVisited & 511) === 0 && Date.now() >= searchDeadline) {
            searchAborted = true;
        }
        return searchAborted;
    }

    function isEndgamePhase(board) {
        let queens = 0;
        let minorMajor = 0;
        for (let r = 0; r < 8; r++) {
            for (let c = 0; c < 8; c++) {
                const p = board[r][c];
                if (!p || p.type === 'k' || p.type === 'p') continue;
                if (p.type === 'q') queens++;
                else minorMajor++;
            }
        }
        return queens === 0 || (queens <= 2 && minorMajor <= 2);
    }

    function evaluateWhitePerspective(game) {
        if (game.in_checkmate()) return game.turn() === 'w' ? -99999 : 99999;
        if (game.in_draw() || game.in_stalemate() || game.in_threefold_repetition() || game.insufficient_material()) return 0;

        const board = game.board();
        const endgame = isEndgamePhase(board);
        let score = 0;
        let wBishops = 0, bBishops = 0;

        for (let r = 0; r < 8; r++) {
            for (let c = 0; c < 8; c++) {
                const piece = board[r][c];
                if (!piece) continue;
                if (piece.type === 'b') piece.color === 'w' ? wBishops++ : bBishops++;
                const base = PIECE_VALUES[piece.type] || 0;
                const sqIdx = piece.color === 'w' ? (r * 8 + c) : ((7 - r) * 8 + c);
                let table = PST[piece.type];
                if (piece.type === 'k') table = endgame ? PST.k_endgame : PST.k_midgame;
                const bonus = (table && table[sqIdx]) || 0;
                if (piece.color === 'w') score += (base + bonus);
                else score -= (base + bonus);
            }
        }

        if (wBishops >= 2) score += 35;
        if (bBishops >= 2) score -= 35;
        return score;
    }

    function orderMoves(moves, pvMoveSan = null) {
        return moves.sort((a, b) => {
            if (pvMoveSan) {
                if (a.san === pvMoveSan) return -1;
                if (b.san === pvMoveSan) return 1;
            }
            const scoreA = (a.captured ? (PIECE_VALUES[a.captured] * 10 - PIECE_VALUES[a.piece]) : 0) + (a.promotion ? 850 : 0);
            const scoreB = (b.captured ? (PIECE_VALUES[b.captured] * 10 - PIECE_VALUES[b.piece]) : 0) + (b.promotion ? 850 : 0);
            return scoreB - scoreA;
        });
    }

    function quiescence(game, alpha, beta, maximizingWhite, qDepth) {
        const standPat = evaluateWhitePerspective(game);
        if (qDepth <= 0 || game.game_over() || isTimeUp()) return standPat;

        if (maximizingWhite) {
            if (standPat >= beta) return beta;
            if (alpha < standPat) alpha = standPat;
        } else {
            if (standPat <= alpha) return alpha;
            if (beta > standPat) beta = standPat;
        }

        const tacticalMoves = orderMoves(game.moves({ verbose: true }).filter(m => m.captured || m.promotion));

        if (maximizingWhite) {
            for (let i = 0; i < tacticalMoves.length; i++) {
                game.move(tacticalMoves[i]);
                const score = quiescence(game, alpha, beta, false, qDepth - 1);
                game.undo();
                if (searchAborted) return alpha;
                if (score >= beta) return beta;
                if (score > alpha) alpha = score;
            }
            return alpha;
        } else {
            for (let i = 0; i < tacticalMoves.length; i++) {
                game.move(tacticalMoves[i]);
                const score = quiescence(game, alpha, beta, true, qDepth - 1);
                game.undo();
                if (searchAborted) return beta;
                if (score <= alpha) return alpha;
                if (score < beta) beta = score;
            }
            return beta;
        }
    }

    function alphabeta(game, depth, alpha, beta, maximizingWhite, checkExtensions) {
        if (game.game_over() || isTimeUp()) return evaluateWhitePerspective(game);

        let effectiveDepth = depth;
        if (effectiveDepth <= 0 && game.in_check() && checkExtensions < 1) {
            effectiveDepth = 1;
            checkExtensions++;
        }

        if (effectiveDepth <= 0) return quiescence(game, alpha, beta, maximizingWhite, 3);

        const moves = orderMoves(game.moves({ verbose: true }));
        if (maximizingWhite) {
            let maxEval = -Infinity;
            for (let i = 0; i < moves.length; i++) {
                game.move(moves[i]);
                const ev = alphabeta(game, effectiveDepth - 1, alpha, beta, false, checkExtensions);
                game.undo();
                if (searchAborted) return maxEval;
                if (ev > maxEval) maxEval = ev;
                if (ev > alpha) alpha = ev;
                if (beta <= alpha) break;
            }
            return maxEval;
        } else {
            let minEval = Infinity;
            for (let i = 0; i < moves.length; i++) {
                game.move(moves[i]);
                const ev = alphabeta(game, effectiveDepth - 1, alpha, beta, true, checkExtensions);
                game.undo();
                if (searchAborted) return minEval;
                if (ev < minEval) minEval = ev;
                if (ev < beta) beta = ev;
                if (beta <= alpha) break;
            }
            return minEval;
        }
    }

    function searchIterative(game, maxDepth, budgetMs) {
        const rootMoves = game.moves({ verbose: true });
        if (rootMoves.length === 0) return { bestMove: null, bestValue: evaluateWhitePerspective(game) };
        if (rootMoves.length === 1) return { bestMove: rootMoves[0], bestValue: evaluateWhitePerspective(game) };

        searchDeadline = Date.now() + budgetMs;
        searchAborted = false;
        nodesVisited = 0;

        const isWhite = game.turn() === 'w';
        let bestMove = rootMoves[0];
        let bestValue = 0;

        for (let depth = 1; depth <= maxDepth; depth++) {
            const ordered = orderMoves(rootMoves.slice(), bestMove ? bestMove.san : null);
            let iterBestMove = ordered[0];
            let iterBestVal = isWhite ? -Infinity : Infinity;
            let alpha = -Infinity;
            let beta = Infinity;

            for (let i = 0; i < ordered.length; i++) {
                game.move(ordered[i]);
                const val = alphabeta(game, depth - 1, alpha, beta, !isWhite, 0);
                game.undo();
                if (searchAborted) break;

                if (isWhite) {
                    if (val > iterBestVal) { iterBestVal = val; iterBestMove = ordered[i]; }
                    if (val > alpha) alpha = val;
                } else {
                    if (val < iterBestVal) { iterBestVal = val; iterBestMove = ordered[i]; }
                    if (val < beta) beta = val;
                }
            }

            if (!searchAborted) {
                bestMove = iterBestMove;
                bestValue = iterBestVal;
                if (Math.abs(bestValue) > 90000) break;
            } else {
                break;
            }
        }
        return { bestMove, bestValue };
    }

    self.onmessage = function(e) {
        const { type, fen, difficulty, reqId } = e.data;
        const game = new Chess(fen);

        if (type === 'EVAL') {
            const searchRes = searchIterative(game, 2, 350);
            self.postMessage({
                type: 'EVAL_RESULT',
                reqId: reqId || 0,
                centipawns: searchRes.bestValue,
                bestMoveSan: searchRes.bestMove ? searchRes.bestMove.san : null,
                bestMoveFrom: searchRes.bestMove ? searchRes.bestMove.from : null,
                bestMoveTo: searchRes.bestMove ? searchRes.bestMove.to : null
            });
            return;
        }

        const moves = orderMoves(game.moves({ verbose: true }));
        if (moves.length === 0) {
            self.postMessage({ type: 'BOT_MOVE', move: null });
            return;
        }

        if (difficulty === 'easy') {
            const topPool = moves.slice(0, Math.min(moves.length, 5));
            const randomMove = topPool[Math.floor(Math.random() * topPool.length)];
            self.postMessage({ type: 'BOT_MOVE', move: randomMove });
            return;
        }

        const configMap = {
            medium: { depth: 2, budgetMs: 450 },
            hard:   { depth: 3, budgetMs: 1100 },
            master: { depth: 4, budgetMs: 2200 }
        };
        const cfg = configMap[difficulty] || configMap.hard;
        const result = searchIterative(game, cfg.depth, cfg.budgetMs);
        self.postMessage({ type: 'BOT_MOVE', move: result.bestMove, evalCp: result.bestValue });
    };
`;
const botBlob = new Blob([botWorkerCode], { type: 'application/javascript' });
var botWorker = new Worker(URL.createObjectURL(botBlob));

// ============================================================================
// 4. UNIFIED V1 + V2 CONTRACT ABI (Session Vault, Doubling Cube, EIP-712)
// ============================================================================
const SHARED_ABI_ENTRIES = [
    // V1 + V2 Core Matchmaking, Challenges & Tournaments
    "function queueForMatch(uint256 _stake, uint8 _tc, uint8 _pref) external payable",
    "function cancelQueue(uint256 _stake, uint8 _tc) external",
    "function getPendingMatches(uint256 _stake, uint8 _tc) external view returns (tuple(address player, uint256 stake, uint8 tc, uint256 timestamp, uint8 pref)[])",
    "function createChallenge(bytes32 _matchId, uint8 _tc, address _ephemeralPublicKey) external payable",
    "function createBoundChallenge(bytes32 _matchId, uint8 _tc, address _ephemeralPublicKey, address _allowedOpponent, uint64 _deadline, bool _useVault, uint256 _vaultStake) external payable",
    "function joinChallenge(bytes32 _matchId, bytes _signature) external payable",
    "function cancelCreatedMatch(bytes32 _matchId) external",
    "function claimFailedPayout() external",
    "function claimableBalances(address) external view returns (uint256)",
    "function createTournament(bytes32 _tourneyId, uint256 _entryFee) external",
    "function joinTournament(bytes32 _tourneyId) external payable",
    "function tournaments(bytes32) external view returns (bytes32 tourneyId, uint256 entryFee, uint256 totalPot, address creator, bool isActive)",
    "function tournamentParticipants(bytes32, address) external view returns (bool)",
    "event MatchStarted(bytes32 indexed matchId, address white, address black)",
    // V2 Session Vault & Zero-Popup Session Keys
    "function depositToVault() external payable",
    "function withdrawFromVault(uint256 _amount) external",
    "function vaultBalances(address) external view returns (uint256)",
    "function authorizeVaultSession(address _delegate, uint256 _maxPerMatchStake, uint256 _maxSessionSpend, uint64 _expiresAt) external",
    "function revokeVaultSession() external",
    "function vaultSessions(address) external view returns (address delegate, uint256 maxPerMatchStake, uint256 maxSessionSpend, uint256 spentAmount, uint64 expiresAt, uint64 nonce, bool active)",
    "event MatchStarted(bytes32 indexed matchId, address white, address black, uint256 wagerWhite, uint256 wagerBlack, bool fromVault)"
];

const ESCROW_ABI_V1 = [
    ...SHARED_ABI_ENTRIES,
    "function matches(bytes32) external view returns (bytes32 matchId, address playerWhite, address playerBlack, uint256 wagerAmount, uint8 status, uint256 lastMoveTimestamp, uint8 timeControl)"
];

const ESCROW_ABI_V2 = [
    ...SHARED_ABI_ENTRIES,
    "function matches(bytes32) external view returns (bytes32 matchId, address playerWhite, address playerBlack, uint256 wagerWhite, uint256 wagerBlack, uint256 wagerAmount, uint8 status, uint256 lastMoveTimestamp, uint8 timeControl, bool fundedFromVault, uint8 cubeMultiplier)",
    // V2 Spectator Prediction Pools + 3% Gladiator Cut
    "function placeSpectatorBet(bytes32 _matchId, uint8 _outcome) external payable",
    "function predictionPools(bytes32) external view returns (uint256 totalWhite, uint256 totalBlack, uint256 totalDraw, bool locked, bool settled, uint8 winningOutcome)",
    "function spectatorBets(bytes32, address, uint8) external view returns (uint256)",
    "function spectatorClaimed(bytes32, address) external view returns (bool)",
    "function claimSpectatorWinnings(bytes32 _matchId) external",
    // V2 Custom-FEN Open Position Bounties
    "function bounties(bytes32) external view returns (bytes32 bountyId, address creator, bytes32 fenHash, uint256 rewardAmount, uint16 minElo, uint8 timeControl, uint64 deadline, bool active, bool claimed, address winner)",
    "function createPositionBounty(bytes32 _bountyId, bytes32 _fenHash, uint16 _minElo, uint8 _tc, uint64 _deadline) external payable",
    "function cancelPositionBounty(bytes32 _bountyId) external"
];

function getActiveContractAbi() {
    return contractSupportsV2Vault ? ESCROW_ABI_V2 : ESCROW_ABI_V1;
}

var playerRatings = { blitz: 2000, bullet: 2000, rapid: 2000 };
var opponentRatings = { blitz: 2000, bullet: 2000, rapid: 2000 };

var analysisMovesList = [];
var analysisCurrentIndex = -1;

var chessClockTicker = null;
var timeControlLimits = { bullet: 60, blitz: 180, blitz3_2: 180, blitz5: 300, rapid: 600 };
var timeControlIncrements = { bullet: 0, blitz: 0, blitz3_2: 2, blitz5: 0, rapid: 0 };

var userTimeRemaining = 180;
var opponentTimeRemaining = 180;

var queueTimeout = null;
var isInQueue = false;
var queuedStake = 0;
var queuedTc = 0;
var isQueuedInVault = false;
const QUEUE_TIMEOUT_SECONDS = 600;
let pairingTimeoutId = null;
let globalMatchStartedListener = null;
let queuePollingInterval = null;
var pendingDrawOfferFromOpponent = false;
var pendingTakebackOfferFromOpponent = false;
var pendingTakebackSent = false;
var contractSupportsExtendedTc = false;
var isSpectator = false;
var abortFallbackTimer = null;

// V3.5 Spectator Prediction Pools & Custom-FEN Open Position Bounties State
var activeInitialFen = null;
var activeBountyMeta = null;
var currentPredictionPool = null;
var selectedBetOutcome = 1; // 1 = White, 2 = Black, 3 = Draw
var mySpectatorBets = { 1: 0, 2: 0, 3: 0, claimed: false };
var cachedBountiesData = { active: [], claimed: [] };
var activeBountyDuel = null;
var bountyDuelCountdownTimer = null;
var bountyCreatePreviewOrientation = null; // null = auto-match creatorColor, 'w'/'b' = manual flip
var activeBountyZoomData = null;
var bountyZoomOrientation = 'w';

const BOUNTY_PRESET_POSITIONS = {
    marshall: {
        title: "Ruy Lopez: Marshall Attack (8...d5)",
        fen: "r1bq1rk1/2p1bppp/p1n2n2/1p1pp3/4P3/1BP2N2/PP1P1PPP/RNBQR1K1 w - - 0 9",
        creatorColor: "w"
    },
    najdorf: {
        title: "Sicilian Najdorf: Poisoned Pawn",
        fen: "rnb1kb1r/1p2pppp/p2p1n2/6B1/3NP3/1qN5/PPP1QPPP/R3KB1R w KQkq - 0 9",
        creatorColor: "b"
    },
    kings_gambit: {
        title: "King's Gambit Accepted (3.Nf3)",
        fen: "rnbqkbnr/pppp1ppp/8/8/4Pp2/5N2/PPPP2PP/RNBQKB1R b KQkq - 1 3",
        creatorColor: "w"
    },
    evans: {
        title: "Evans Gambit Declined/Accepted (4.b4 Bxb4)",
        fen: "r1bqk1nr/pppp1ppp/2n5/2b1p3/1bB1P3/2P2N2/P2P1PPP/RNBQK2R b KQkq - 0 5",
        creatorColor: "w"
    },
    fried_liver: {
        title: "Fried Liver Attack (6.Nxf7 Kxf7)",
        fen: "r1bq1b1r/ppp2kpp/2n5/3np3/2B5/5Q2/PPPP1PPP/RNB1K2R b KQ - 1 7",
        creatorColor: "b"
    },
    lucena: {
        title: "Lucena Rook Endgame Technique",
        fen: "1K1k4/1P6/8/8/8/8/r7/2R5 w - - 0 1",
        creatorColor: "b"
    },
    philidor: {
        title: "Philidor Rook Endgame Defense",
        fen: "4k3/R7/4P3/4K3/8/8/r7/8 b - - 0 1",
        creatorColor: "b"
    },
    q_vs_r: {
        title: "Queen vs Rook Endgame Test",
        fen: "4k3/8/4K3/8/8/8/2r5/3Q4 w - - 0 1",
        creatorColor: "b"
    }
};

function ensureBytes32Hex(id) {
    if (!id) return ethers.constants.HashZero;
    let s = String(id).trim();
    if (!s.startsWith('0x')) s = '0x' + s;
    return ethers.utils.hexZeroPad(s.slice(0, 66), 32);
}

function resetChessToMatchStart(chessInstance) {
    if (activeInitialFen) {
        try {
            const ok = chessInstance.load(activeInitialFen);
            if (ok !== false) return;
        } catch (_) {}
    }
    chessInstance.reset();
}

function normalizeFenInput(raw) {
    return String(raw || '').trim().replace(/\s+/g, ' ');
}

function renderMiniFenBoardHtml(fen, orientation = 'w', showCoords = true) {
    try {
        const c = new Chess();
        const loaded = c.load(normalizeFenInput(fen));
        if (loaded === false) return '';

        const boardArr = c.board();
        const inCheck = c.in_check();
        const turnColor = c.turn();
        const isBlackBottom = orientation === 'b';
        const files = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];

        let html = '';
        for (let vr = 0; vr < 8; vr++) {
            const r = isBlackBottom ? (7 - vr) : vr;
            for (let vc = 0; vc < 8; vc++) {
                const col = isBlackBottom ? (7 - vc) : vc;
                const isLight = (r + col) % 2 === 0;
                const piece = boardArr[r][col];
                const isCheckedKing = inCheck && piece && piece.type === 'k' && piece.color === turnColor;

                let sqClasses = 'mini-sq ' + (isLight ? 'mini-sq-light' : 'mini-sq-dark');
                if (isCheckedKing) sqClasses += ' mini-sq-check';

                let inner = '';
                if (showCoords && vc === 0) {
                    inner += `<span class="mini-coord-rank">${8 - r}</span>`;
                }
                if (showCoords && vr === 7) {
                    inner += `<span class="mini-coord-file">${files[col]}</span>`;
                }
                if (piece) {
                    const code = piece.color + piece.type.toUpperCase();
                    inner += `<img src="${getPieceThemeUrl(code)}" alt="${code}" loading="lazy" />`;
                }
                html += `<div class="${sqClasses}">${inner}</div>`;
            }
        }
        return html;
    } catch (_) {
        return '';
    }
}

function updateBountyCreatePreview(validFenArg = undefined) {
    const fen = validFenArg !== undefined ? validFenArg : normalizeFenInput($('#bounty-fen-input').val());
    const wrap = $('#bounty-create-preview-wrap');
    if (!fen) {
        wrap.addClass('hidden-element');
        return;
    }
    try {
        const c = new Chess();
        if (c.load(fen) === false || c.game_over()) {
            wrap.addClass('hidden-element');
            return;
        }
        const creatorCol = $('#bounty-creator-color').val() === 'b' ? 'b' : 'w';
        const orient = bountyCreatePreviewOrientation || creatorCol;
        const boardHtml = renderMiniFenBoardHtml(fen, orient, true);
        if (!boardHtml) {
            wrap.addClass('hidden-element');
            return;
        }
        $('#bounty-create-mini-board').html(boardHtml);
        const turnStr = c.turn() === 'w' ? '♔ White to move' : '♚ Black to move';
        const checkStr = c.in_check() ? ' • ⚠️ Check!' : '';
        const roleLabel = orient === creatorCol ? 'Defender — You' : 'Challenger View';
        $('#bounty-preview-turn').text(`${turnStr}${checkStr}`);
        $('#bounty-preview-orient').text(`Viewing as ${orient === 'w' ? 'White' : 'Black'} (${roleLabel})`);
        wrap.removeClass('hidden-element');
    } catch (_) {
        wrap.addClass('hidden-element');
    }
}

function openBountyZoomModal(bountyObj) {
    if (!bountyObj || !bountyObj.fen) return;
    activeBountyZoomData = bountyObj;
    const myAddr = userWalletAddress ? userWalletAddress.toLowerCase() : null;
    const isMine = myAddr && bountyObj.creator === myAddr;
    const creatorCol = bountyObj.creatorColor === 'b' ? 'b' : 'w';
    bountyZoomOrientation = isMine ? creatorCol : (creatorCol === 'w' ? 'b' : 'w');

    renderBountyZoomBoard();
    $('#bounty-zoom-modal').removeClass('hidden-element');
}

function renderBountyZoomBoard() {
    const b = activeBountyZoomData;
    if (!b) return;
    const myAddr = userWalletAddress ? userWalletAddress.toLowerCase() : null;
    const isMine = myAddr && b.creator === myAddr;
    const status = (b.creatorPresence && b.creatorPresence.status) || 'offline';
    const canChallenge = !isMine && (status === 'online' || status === 'away') && b.active && !b.claimed;
    const turnStr = b.turn === 'b' ? 'Black to move' : 'White to move';

    $('#bounty-zoom-title').text(`🎯 ${b.title || 'Position Bounty'} (${Number(b.rewardEth || 0)} zkLTC)`);
    $('#bounty-zoom-sub').text(
        `By ${b.creatorName || 'Player'} • Viewing as ${bountyZoomOrientation === 'w' ? 'White' : 'Black'} • ${turnStr}`
    );
    $('#bounty-zoom-board').html(renderMiniFenBoardHtml(b.fen, bountyZoomOrientation, true));
    $('#bounty-zoom-fen').text(b.fen);
    $('#btn-bounty-zoom-challenge').toggleClass('hidden-element', !canChallenge);
}

function validateBountyFenInput() {
    const raw = normalizeFenInput($('#bounty-fen-input').val());
    const statusEl = $('#bounty-fen-status');
    if (!raw) {
        statusEl.removeClass('valid invalid').text('Enter or pick a preset FEN to validate.');
        updateBountyCreatePreview(null);
        return null;
    }
    try {
        const testChess = new Chess();
        const ok = testChess.load(raw);
        if (ok === false) {
            statusEl.removeClass('valid').addClass('invalid').text('❌ Invalid FEN string — check ranks, castling, and side-to-move fields.');
            updateBountyCreatePreview(null);
            return null;
        }
        if (testChess.game_over()) {
            statusEl.removeClass('valid').addClass('invalid').text('❌ Position is already checkmate, stalemate, or drawn.');
            updateBountyCreatePreview(null);
            return null;
        }
        const sideText = testChess.turn() === 'w' ? 'White to move' : 'Black to move';
        statusEl.removeClass('invalid').addClass('valid').text(`✅ Valid playable FEN (${sideText})`);
        updateBountyCreatePreview(raw);
        return raw;
    } catch (_) {
        statusEl.removeClass('valid').addClass('invalid').text('❌ Invalid FEN syntax.');
        updateBountyCreatePreview(null);
        return null;
    }
}

// ============================================================================
// 4C. SPECTATOR PREDICTION POOLS (+ 3% GLADIATOR CUT) CONTROLLER
// ============================================================================
function updateSelectedOutcomeButtonLabel() {
    const labels = { 1: 'White', 2: 'Black', 3: 'Draw' };
    $('.spec-outcome-card').removeClass('selected');
    $(`.spec-outcome-card[data-outcome="${selectedBetOutcome}"]`).addClass('selected');
    $('#btn-place-spec-bet').text(`🎲 Stake Prediction (${labels[selectedBetOutcome] || 'White'})`);
}

async function refreshUserSpectatorBets(matchId) {
    mySpectatorBets = { 1: 0, 2: 0, 3: 0, claimed: false };
    if (!matchId || !userWalletAddress || !chessContractInstance || !contractSupportsV2Vault) {
        renderUserSpectatorBetsUI();
        return;
    }
    try {
        const cleanId = ensureBytes32Hex(matchId);
        const [bW, bB, bD, claimed] = await Promise.all([
            chessContractInstance.spectatorBets(cleanId, userWalletAddress, 1),
            chessContractInstance.spectatorBets(cleanId, userWalletAddress, 2),
            chessContractInstance.spectatorBets(cleanId, userWalletAddress, 3),
            chessContractInstance.spectatorClaimed(cleanId, userWalletAddress)
        ]);
        mySpectatorBets = {
            1: Number(ethers.utils.formatEther(bW || 0)),
            2: Number(ethers.utils.formatEther(bB || 0)),
            3: Number(ethers.utils.formatEther(bD || 0)),
            claimed: Boolean(claimed)
        };
    } catch (_) {}
    renderUserSpectatorBetsUI();
}

function renderUserSpectatorBetsUI() {
    const strip = $('#spec-my-bets-strip');
    const claimBtn = $('#btn-claim-spec-winnings');
    const parts = [];
    if (mySpectatorBets[1] > 0) parts.push(`White: ${mySpectatorBets[1].toFixed(3)} zkLTC`);
    if (mySpectatorBets[3] > 0) parts.push(`Draw: ${mySpectatorBets[3].toFixed(3)} zkLTC`);
    if (mySpectatorBets[2] > 0) parts.push(`Black: ${mySpectatorBets[2].toFixed(3)} zkLTC`);

    if (parts.length === 0) {
        strip.addClass('hidden-element').empty();
        claimBtn.addClass('hidden-element');
        return;
    }

    const totalMyBets = mySpectatorBets[1] + mySpectatorBets[2] + mySpectatorBets[3];
    strip.removeClass('hidden-element').html(
        `<strong>Your Predictions:</strong> ${parts.join(' • ')}${mySpectatorBets.claimed ? ' <span style="color:#34d399;">(Claimed ✓)</span>' : ''}`
    );

    const pool = currentPredictionPool;
    if (pool && pool.settled && !mySpectatorBets.claimed) {
        const winOut = Number(pool.winningOutcome || 0);
        if (winOut === 0 && totalMyBets > 0) {
            claimBtn.text(`💰 Claim Bet Refund (${totalMyBets.toFixed(3)} zkLTC)`).removeClass('hidden-element').prop('disabled', false);
            return;
        }
        if (winOut > 0 && mySpectatorBets[winOut] > 0) {
            const sideTotals = { 1: pool.totalWhiteEth, 2: pool.totalBlackEth, 3: pool.totalDrawEth };
            const dist = pool.totalPoolEth * (1 - ((pool.gladiatorCutBps || 300) + (pool.spectatorFeeBps || 200)) / 10000);
            const estPayout = sideTotals[winOut] > 0 ? (mySpectatorBets[winOut] * dist) / sideTotals[winOut] : 0;
            claimBtn.text(`💰 Claim Winnings (~${estPayout.toFixed(4)} zkLTC)`).removeClass('hidden-element').prop('disabled', false);
            return;
        }
    }
    claimBtn.addClass('hidden-element');
}

function renderPredictionPoolUI(pool) {
    currentPredictionPool = pool || null;

    // Show live Gladiator Cut badge for competing players in paid V2 matches whenever bets exist
    if (!isSpectator) {
        $('#spectator-prediction-panel').addClass('hidden-element');
        if (isMatchActive && isPaidMode && contractSupportsV2Vault && pool && pool.totalPoolEth > 0) {
            $('#gladiator-cut-badge')
                .text(`🏟️ Pool: ${pool.totalPoolEth.toFixed(3)} (+${pool.gladiatorCutEth.toFixed(4)} Cut)`)
                .removeClass('hidden-element');
        } else {
            $('#gladiator-cut-badge').addClass('hidden-element');
        }
        return;
    }

    // Spectators watching a paid V2 match get the interactive Prediction Pool panel
    const showPanel = isSpectator && isPaidMode && contractSupportsV2Vault && !!activeMatchId;
    $('#spectator-prediction-panel').toggleClass('hidden-element', !showPanel);
    $('#gladiator-cut-badge').addClass('hidden-element');
    if (!showPanel) return;

    const p = pool || {
        totalWhiteEth: 0,
        totalBlackEth: 0,
        totalDrawEth: 0,
        totalPoolEth: 0,
        gladiatorCutEth: 0,
        gladiatorCutBps: 300,
        spectatorFeeBps: 200,
        locked: false,
        settled: false,
        winningOutcome: 0
    };

    const total = Number(p.totalPoolEth || 0);
    const feeFrac = ((p.gladiatorCutBps || 300) + (p.spectatorFeeBps || 200)) / 10000;
    const dist = total * (1 - feeFrac);
    const fmtOdds = (side) => (total > 0 && side > 0) ? `${(dist / side).toFixed(2)}x` : '—';

    $('#spec-pool-total-eth').text(`${total.toFixed(3)} zkLTC`);
    $('#spec-pool-gladiator-eth').text(`${Number(p.gladiatorCutEth || 0).toFixed(4)} zkLTC`);

    $('#spec-odds-w').text(fmtOdds(p.totalWhiteEth));
    $('#spec-odds-d').text(fmtOdds(p.totalDrawEth));
    $('#spec-odds-b').text(fmtOdds(p.totalBlackEth));

    $('#spec-pot-w').text(`${Number(p.totalWhiteEth || 0).toFixed(3)} zkLTC`);
    $('#spec-pot-d').text(`${Number(p.totalDrawEth || 0).toFixed(3)} zkLTC`);
    $('#spec-pot-b').text(`${Number(p.totalBlackEth || 0).toFixed(3)} zkLTC`);

    $('.spec-outcome-card').removeClass('winner-outcome');
    if (p.settled && p.winningOutcome > 0) {
        $(`.spec-outcome-card[data-outcome="${p.winningOutcome}"]`).addClass('winner-outcome');
    }

    const badge = $('#spec-pool-status-badge').removeClass('spec-pool-status-open spec-pool-status-locked spec-pool-status-settled');
    const isMoveLocked = game.history().length >= 20;
    const bettingClosed = p.settled || p.locked || isMoveLocked || gameResultSettled;

    if (p.settled) {
        const outcomeNames = { 0: 'Refunded', 1: 'White Won', 2: 'Black Won', 3: 'Draw' };
        badge.addClass('spec-pool-status-settled').text(`✅ Settled (${outcomeNames[p.winningOutcome] || 'Done'})`);
    } else if (p.locked || isMoveLocked) {
        badge.addClass('spec-pool-status-locked').text('🔒 Locked (Move 10)');
    } else {
        badge.addClass('spec-pool-status-open').text('🟢 Open (Locks Move 10)');
    }

    $('#spec-bet-controls').toggleClass('hidden-element', bettingClosed);
    updateSelectedOutcomeButtonLabel();
    renderUserSpectatorBetsUI();
}

async function placeSpectatorPredictionBet() {
    if (!isSpectator || !activeMatchId || !isPaidMode || !contractSupportsV2Vault) return;
    if (!userWalletAddress || !chessContractInstance) {
        showToast("Connect your Web3 wallet first to stake a prediction.", "warn");
        await connectWeb3Wallet();
        if (!userWalletAddress || !chessContractInstance) return;
    }
    const amt = normalizeStake($('#spec-bet-amount-input').val());
    if (!amt) { showToast("Enter a valid prediction stake (max 5 zkLTC).", "error"); return; }

    try {
        $('#btn-place-spec-bet').prop('disabled', true).text("Confirming Bet...");
        const cleanId = ensureBytes32Hex(activeMatchId);
        const tx = await chessContractInstance.placeSpectatorBet(cleanId, selectedBetOutcome, {
            value: ethers.utils.parseEther(amt)
        });
        showToast(`Staking ${amt} zkLTC prediction on LitVM...`, "info");
        await tx.wait();
        showToast(`🎲 Prediction locked! 3% Gladiator Cut routed to players.`, "success");
        if (p2pSocket && p2pSocket.readyState === WebSocket.OPEN) {
            p2pSocket.send(JSON.stringify({ type: 'SPECTATOR_BET_PLACED', matchId: activeMatchId }));
        }
        await refreshUserSpectatorBets(activeMatchId);
    } catch (err) {
        showToast("Prediction bet failed: " + (err.reason || err.message), "error");
    } finally {
        $('#btn-place-spec-bet').prop('disabled', false);
        updateSelectedOutcomeButtonLabel();
    }
}

async function claimSpectatorPoolWinnings() {
    if (!activeMatchId || !chessContractInstance || !userWalletAddress) return;
    try {
        $('#btn-claim-spec-winnings').prop('disabled', true).text("Claiming...");
        const cleanId = ensureBytes32Hex(activeMatchId);
        const tx = await chessContractInstance.claimSpectatorWinnings(cleanId);
        showToast("Claiming prediction pool payout from LitVM Escrow...", "info");
        await tx.wait();
        showToast("💰 Prediction payout claimed to your wallet!", "success");
        await refreshUserSpectatorBets(activeMatchId);
        await checkClaimablePayoutBalance(true);
    } catch (err) {
        showToast("Claim failed: " + (err.reason || err.message), "error");
        $('#btn-claim-spec-winnings').prop('disabled', false);
    }
}

// ============================================================================
// 4D. CUSTOM-FEN OPEN POSITION BOUNTIES CONTROLLER
// ============================================================================
function openBountiesModal() {
    $('#bounties-v1-notice').toggleClass('hidden-element', contractSupportsV2Vault);
    $('#btn-submit-bounty').prop('disabled', !contractSupportsV2Vault);
    $('#bounties-modal').removeClass('hidden-element');
    if (lobbySocket && lobbySocket.readyState === WebSocket.OPEN) {
        lobbySocket.send(JSON.stringify({ type: 'GET_BOUNTIES' }));
    } else {
        connectLobbyTelemetrySocket();
    }
    renderBountiesList(cachedBountiesData);
}

function switchBountiesTab(tab) {
    const isCreate = tab === 'create';
    $('#bounty-tab-browse').toggleClass('active', !isCreate);
    $('#bounty-tab-create').toggleClass('active', isCreate);
    $('#bounty-pane-browse').toggleClass('hidden-element', isCreate);
    $('#bounty-pane-create').toggleClass('hidden-element', !isCreate);
}

function formatExpiryRemaining(deadlineSec) {
    const rem = Math.max(0, Number(deadlineSec || 0) - Math.floor(Date.now() / 1000));
    if (rem <= 0) return 'Expired';
    if (rem < 3600) return `${Math.ceil(rem / 60)}m left`;
    if (rem < 86400) return `${Math.floor(rem / 3600)}h left`;
    return `${Math.floor(rem / 86400)}d left`;
}

function renderBountiesList(bountiesData) {
    cachedBountiesData = bountiesData || { active: [], claimed: [] };
    const active = cachedBountiesData.active || [];
    const claimed = cachedBountiesData.claimed || [];

    $('#bounties-count-pill-home, #mob-nav-badge-bounties').text(active.length).toggleClass('hidden-element', active.length === 0);

    const activeBox = $('#bounties-active-list').empty();
    if (active.length === 0) {
        activeBox.html('<div class="social-empty-state">No open Position Bounties right now. Click "+ Post Position Bounty" to lock the first custom-FEN reward!</div>');
    } else {
        const myAddr = userWalletAddress ? userWalletAddress.toLowerCase() : null;
        active.forEach((b) => {
            const isMine = myAddr && b.creator === myAddr;
            const status = (b.creatorPresence && b.creatorPresence.status) || 'offline';
            const statusBadge = status === 'online'
                ? '<span style="color:#34d399; font-weight:700;">● Creator Online</span>'
                : (status === 'in_match'
                    ? '<span style="color:#60a5fa; font-weight:700;">⚔️ In Match</span>'
                    : '<span style="color:#64748b;">● Creator Offline</span>');
            const sideText = b.creatorColor === 'b' ? 'Defends Black' : 'Defends White';
            const turnText = b.turn === 'b' ? 'Black to move' : 'White to move';
            const eloGateText = b.minElo > 0 ? `Min ${b.minElo} Elo` : 'Open to All Elo';

            let actionBtn = '';
            if (isMine) {
                actionBtn = `<button type="button" class="btn-warning btn-cancel-bounty" data-bounty-id="${sanitizeHTML(b.bountyId)}" style="padding:6px 12px; font-size:11.5px;">🗑 Cancel &amp; Refund</button>`;
            } else {
                const canChallenge = status === 'online' || status === 'away';
                actionBtn = `<button type="button" class="btn-cta-launch btn-challenge-bounty" data-bounty-id="${sanitizeHTML(b.bountyId)}" ${canChallenge ? '' : 'disabled'} style="width:auto; padding:6px 14px; font-size:11.5px;">${canChallenge ? '⚔️ Challenge Bounty' : 'Creator Offline'}</button>`;
            }

            const previewOrient = isMine ? (b.creatorColor === 'b' ? 'b' : 'w') : (b.creatorColor === 'b' ? 'w' : 'b');
            const previewCaption = isMine
                ? `Your side: ${previewOrient === 'w' ? 'White' : 'Black'}`
                : `You play ${previewOrient === 'w' ? 'White' : 'Black'} • 🔍 Zoom`;
            const miniBoardHtml = renderMiniFenBoardHtml(b.fen, previewOrient, false);

            activeBox.append(`
                <div class="bounty-card">
                    <div class="bounty-card-top">
                        <div class="bounty-card-title">🎯 ${sanitizeHTML(b.title)}</div>
                        <span class="bounty-reward-pill">${Number(b.rewardEth || 0)} zkLTC</span>
                    </div>
                    <div class="bounty-card-body">
                        <div class="bounty-mini-wrap">
                            <div class="mini-fen-board mini-fen-board-sm btn-zoom-bounty" data-bounty-id="${sanitizeHTML(b.bountyId)}" title="Click to inspect full position">${miniBoardHtml}</div>
                            <span class="bounty-mini-caption">${previewCaption}</span>
                        </div>
                        <div class="bounty-card-details">
                            <div class="bounty-meta-row">
                                <span>By <strong>${sanitizeHTML(b.creatorName || 'Player')}</strong></span>
                                <span>• ${statusBadge}</span>
                                <span>• ${sideText}</span>
                                <span>• ${sanitizeHTML(String(b.timeControl || 'blitz').toUpperCase())}</span>
                                <span>• ${eloGateText}</span>
                                <span>• ⏳ ${formatExpiryRemaining(b.deadline)}</span>
                            </div>
                            <div class="bounty-fen-chip" title="Custom Starting FEN">${sanitizeHTML(b.fen)} <span style="color:#94a3b8;">(${turnText})</span></div>
                            <div class="bounty-card-actions">
                                <button type="button" class="btn-util btn-copy-bounty-fen" data-fen="${sanitizeHTML(b.fen)}">📋 Copy FEN</button>
                                ${actionBtn}
                            </div>
                        </div>
                    </div>
                </div>
            `);
        });
    }

    const claimedSec = $('#bounties-claimed-section');
    const claimedBox = $('#bounties-claimed-list').empty();
    if (claimed.length === 0) {
        claimedSec.addClass('hidden-element');
    } else {
        claimedSec.removeClass('hidden-element');
        claimed.forEach((b) => {
            claimedBox.append(`
                <div class="bounty-card bounty-card-claimed">
                    <div class="bounty-card-top">
                        <div class="bounty-card-title" style="font-size:12px;">🏆 ${sanitizeHTML(b.title)}</div>
                        <span class="bounty-reward-pill" style="font-size:11px; border-color:#10b981; color:#34d399;">${Number(b.rewardEth || 0)} zkLTC Claimed</span>
                    </div>
                    <div class="bounty-meta-row">
                        <span>Claimed by <strong>${sanitizeHTML(b.winnerName || 'Challenger')}</strong> vs ${sanitizeHTML(b.creatorName || 'Creator')}</span>
                    </div>
                </div>
            `);
        });
    }
}

async function handleCreatePositionBounty() {
    if (!contractSupportsV2Vault) {
        showToast("Position Bounties require LitChessEscrowV2.", "warn");
        return;
    }
    if (!userWalletAddress || !chessContractInstance || !signer) {
        showToast("Connect your Web3 wallet first to post a Position Bounty.", "warn");
        await connectWeb3Wallet();
        if (!userWalletAddress || !chessContractInstance) return;
    }
    const validFen = validateBountyFenInput();
    if (!validFen) {
        showToast("Please enter a valid playable FEN position.", "error");
        return;
    }
    const title = $('#bounty-title-input').val().trim() || 'Custom Position Challenge';
    const creatorColor = $('#bounty-creator-color').val() === 'b' ? 'b' : 'w';
    const tcName = $('#bounty-tc-select').val() || 'blitz';
    const tcVal = getTimeControlValueForName(tcName);
    const reward = normalizeStake($('#bounty-reward-input').val());
    if (!reward) {
        showToast("Enter a valid bounty reward (max 5 zkLTC).", "error");
        return;
    }
    const minElo = Math.max(0, Math.min(3000, parseInt($('#bounty-min-elo-input').val() || '0', 10) || 0));
    const durationSec = parseInt($('#bounty-duration-select').val() || '604800', 10);
    const deadline = Math.floor(Date.now() / 1000) + durationSec;

    const bountyId = "0x" + Array.from(crypto.getRandomValues(new Uint8Array(32)))
        .map(b => b.toString(16).padStart(2, '0')).join('');
    const fenHash = ethers.utils.id(validFen);

    try {
        $('#btn-submit-bounty').prop('disabled', true).text("Signing Session...");
        if (window.LitSocial && typeof window.LitSocial.ensureAuthenticated === 'function') {
            const authed = await window.LitSocial.ensureAuthenticated();
            if (!authed) {
                showToast("Sign-In With Ethereum is required to register your Position Bounty.", "warn");
                return;
            }
        } else {
            await getOrCreateDelegatedSession(userWalletAddress, signer);
        }
        $('#btn-submit-bounty').text("Locking Bounty On-Chain...");
        const tx = await chessContractInstance.createPositionBounty(
            bountyId,
            fenHash,
            minElo,
            tcVal,
            deadline,
            { value: ethers.utils.parseEther(reward) }
        );
        showToast(`Locking ${reward} zkLTC Position Bounty on LitVM...`, "info");
        await tx.wait();

        if (lobbySocket && lobbySocket.readyState === WebSocket.OPEN) {
            lobbySocket.send(JSON.stringify({
                type: 'BOUNTY_REGISTER',
                bountyId,
                fen: validFen,
                title,
                creatorColor
            }));
        }
        showToast(`🎯 Position Bounty "${title}" (${reward} zkLTC) locked on-chain!`, "success");
        switchBountiesTab('browse');
    } catch (err) {
        showToast("Failed to post Position Bounty: " + (err.reason || err.message), "error");
    } finally {
        $('#btn-submit-bounty').prop('disabled', false).text("🔒 Lock Position Bounty On-Chain");
    }
}

async function handleCancelPositionBounty(bountyId, btnEl) {
    if (!bountyId || !chessContractInstance || !userWalletAddress) return;
    const $btn = btnEl ? $(btnEl) : null;
    try {
        if ($btn) $btn.prop('disabled', true).text("Refunding...");
        if (window.LitSocial && typeof window.LitSocial.ensureAuthenticated === 'function') {
            await window.LitSocial.ensureAuthenticated();
        }
        const tx = await chessContractInstance.cancelPositionBounty(ensureBytes32Hex(bountyId));
        showToast("Cancelling Position Bounty & refunding reward...", "info");
        await tx.wait();
        if (lobbySocket && lobbySocket.readyState === WebSocket.OPEN) {
            lobbySocket.send(JSON.stringify({ type: 'BOUNTY_CANCEL', bountyId }));
        }
        showToast("Position Bounty cancelled and zkLTC refunded in full!", "success");
    } catch (err) {
        showToast("Cancel bounty failed: " + (err.reason || err.message), "error");
        if ($btn) $btn.prop('disabled', false).text("🗑 Cancel & Refund");
    }
}

async function handleChallengePositionBounty(bountyId) {
    if (!userWalletAddress) {
        showToast("Connect your Web3 wallet to challenge a Position Bounty.", "warn");
        connectWeb3Wallet();
        return;
    }
    if (isMatchActive && !gameResultSettled && !isSpectator) {
        showToast("Finish your current match before challenging a bounty.", "warn");
        return;
    }
    if (!lobbySocket || lobbySocket.readyState !== WebSocket.OPEN) {
        showToast("Connecting to bounty network...", "warn");
        connectLobbyTelemetrySocket();
        return;
    }
    if (window.LitSocial && typeof window.LitSocial.ensureAuthenticated === 'function') {
        const authed = await window.LitSocial.ensureAuthenticated();
        if (!authed) return;
    }
    lobbySocket.send(JSON.stringify({ type: 'BOUNTY_CHALLENGE_REQUEST', bountyId }));
    $('#bounties-modal').addClass('hidden-element');
}

function clearBountyDuelBanner() {
    if (bountyDuelCountdownTimer) {
        clearInterval(bountyDuelCountdownTimer);
        bountyDuelCountdownTimer = null;
    }
    activeBountyDuel = null;
    $('#bounty-duel-banner').addClass('hidden-element').empty();
}

function renderBountyDuelBanner(data, mode) {
    clearBountyDuelBanner();
    activeBountyDuel = { ...data, mode };
    const banner = $('#bounty-duel-banner').removeClass('hidden-element');

    if (mode === 'incoming') {
        EventBus.emit('notification');
        banner.html(`
            <div class="challenge-banner-row">
                <div>
                    <div class="challenge-banner-title">🎯 Bounty Challenger: ${sanitizeHTML(data.challengerName)} (${data.challengerElo || 2000} Elo)</div>
                    <div class="challenge-banner-sub">"${sanitizeHTML(data.bountyTitle)}" • 💰 ${Number(data.rewardEth || 0)} zkLTC • ${sanitizeHTML(String(data.timeControl || 'blitz').toUpperCase())}</div>
                </div>
                <span id="bounty-duel-timer" class="challenge-countdown-pill">60s</span>
            </div>
            <div class="challenge-banner-actions">
                <button type="button" id="btn-bounty-duel-accept" class="btn-cta-launch">⚔️ Defend Bounty</button>
                <button type="button" id="btn-bounty-duel-decline" class="btn-danger">Decline</button>
            </div>
        `);
    } else {
        banner.html(`
            <div class="challenge-banner-row">
                <div>
                    <div class="challenge-banner-title">🎯 Bounty Challenge Sent to ${sanitizeHTML(data.creatorName)}</div>
                    <div class="challenge-banner-sub">"${sanitizeHTML(data.bountyTitle)}" (${Number(data.rewardEth || 0)} zkLTC) — Waiting for creator...</div>
                </div>
                <span id="bounty-duel-timer" class="challenge-countdown-pill">60s</span>
            </div>
            <div class="challenge-banner-actions">
                <button type="button" id="btn-bounty-duel-cancel" class="btn-warning">Cancel Request</button>
            </div>
        `);
    }

    const tick = () => {
        const left = Math.max(0, Math.ceil((Number(data.expiresAt || 0) - Date.now()) / 1000));
        $('#bounty-duel-timer').text(`${left}s`);
        if (left <= 0) clearBountyDuelBanner();
    };
    tick();
    bountyDuelCountdownTimer = setInterval(tick, 500);
}

function launchBountyMatch(data) {
    if (!data || !data.matchId || !data.initialFen) return;
    clearBountyDuelBanner();
    $('#bounties-modal').addClass('hidden-element');
    resetMatchEnvironment();

    currentMode = '2p';
    isPaidMode = false;
    isVaultMatch = false;
    activeInitialFen = data.initialFen;
    activeBountyMeta = {
        bountyId: data.bountyId,
        title: data.bountyTitle,
        rewardEth: data.bountyRewardEth,
        creator: data.bountyCreator,
        challenger: data.bountyChallenger
    };

    $('#toggle-paid-mode').prop('checked', false);
    $('#staking-ui-container').addClass('disabled-ui');
    if (data.timeControl && timeControlLimits[data.timeControl]) {
        $('#time-control-select').val(data.timeControl);
    }
    setupUIPerMode();
    resetClocksToSelectedFormat();

    $('#home-view-container').addClass('hidden-element');
    $('#arena-app-wrapper').removeClass('hidden-element');
    if (board === null) initChessboard();
    else board.resize();

    activeMatchId = data.matchId;
    myAssignedColor = data.color || 'w';
    opponentUsername = data.opponentName || 'Opponent';
    opponentWallet = data.opponentWallet || null;
    isSpectator = false;
    isReplayMode = false;

    resetChessToMatchStart(game);
    resetChessToMatchStart(analysisGame);
    board.orientation(myAssignedColor === 'w' ? 'white' : 'black');
    board.position(game.fen(), false);
    reapplyBoardHighlights();
    updateProfileRatingsDisplay();
    updateCapturedPiecesAndMaterial();
    updateFloatingControls();

    const isChallenger = userWalletAddress && data.bountyChallenger && userWalletAddress.toLowerCase() === data.bountyChallenger.toLowerCase();
    $('#bounty-match-banner')
        .text(`🎯 POSITION BOUNTY (${Number(data.bountyRewardEth || 0)} zkLTC): "${data.bountyTitle}" — ${isChallenger ? 'Win to Claim On-Chain!' : 'Win or Draw to Defend!'}`)
        .removeClass('hidden-element');

    $('#match-settings-box').addClass('hidden-element');
    $('#btn-find-match').prop('disabled', true).text("Bounty Match Active");

    establishP2PConnection(activeMatchId, false);
    saveGameState();
    showToast(`🎯 Custom-FEN Position Bounty live! You are ${myAssignedColor === 'w' ? 'WHITE' : 'BLACK'}.`, "success", 4500);
}

// ============================================================================
// 4E. CLIENT FAIR-PLAY TELEMETRY, ACCURACY CARD & DISPUTE FLAGGING
// ============================================================================
var fairPlayHiddenSince = null;
var fairPlayBlurredSince = null;
var fairPlayLastSentAt = 0;
var fairPlayFlaggedMatches = new Set();

function isLiveMultiplayerMatchForTelemetry() {
    return Boolean(
        isMatchActive &&
        !gameResultSettled &&
        !isSpectator &&
        !isReplayMode &&
        currentMode !== 'solo' &&
        activeMatchId &&
        p2pSocket &&
        p2pSocket.readyState === WebSocket.OPEN
    );
}

function sendFairPlayTelemetry(eventType, durationMs = 0) {
    if (!isLiveMultiplayerMatchForTelemetry()) return;
    const now = Date.now();
    if (now - fairPlayLastSentAt < 300) return;
    fairPlayLastSentAt = now;
    try {
        p2pSocket.send(JSON.stringify({
            type: 'FAIRPLAY_TELEMETRY',
            event: eventType,
            durationMs: Math.max(0, Math.round(durationMs)),
            ply: game.history().length
        }));
    } catch (_) {}
}

function bindFairPlayTelemetryListeners() {
    if (window._litchessFairPlayBound) return;
    window._litchessFairPlayBound = true;

    document.addEventListener('visibilitychange', () => {
        if (!isLiveMultiplayerMatchForTelemetry()) {
            fairPlayHiddenSince = null;
            return;
        }
        if (document.hidden) {
            fairPlayHiddenSince = Date.now();
        } else if (fairPlayHiddenSince) {
            const awayMs = Date.now() - fairPlayHiddenSince;
            fairPlayHiddenSince = null;
            if (awayMs >= 900) sendFairPlayTelemetry('TAB_SWITCH', awayMs);
        }
    });

    window.addEventListener('blur', () => {
        if (!isLiveMultiplayerMatchForTelemetry()) {
            fairPlayBlurredSince = null;
            return;
        }
        if (!document.hidden) fairPlayBlurredSince = Date.now();
    });

    window.addEventListener('focus', () => {
        if (fairPlayBlurredSince && isLiveMultiplayerMatchForTelemetry()) {
            const awayMs = Date.now() - fairPlayBlurredSince;
            fairPlayBlurredSince = null;
            if (awayMs >= 1000) sendFairPlayTelemetry('WINDOW_BLUR', awayMs);
        } else {
            fairPlayBlurredSince = null;
        }
    });
}

function injectFairPlayUiElements() {
    if (!document.getElementById('lit-fairplay-styles')) {
        $('head').append(`
            <style id="lit-fairplay-styles">
                .fairplay-report-card {
                    width: 100%;
                    max-width: 490px;
                    margin-top: 10px;
                    background: linear-gradient(135deg, rgba(19, 24, 36, 0.96), rgba(11, 14, 22, 0.98));
                    border: 1px solid #334155;
                    border-radius: 8px;
                    padding: 10px 12px;
                    font-size: 11.5px;
                }
                .fairplay-report-head {
                    display: flex;
                    justify-content: space-between;
                    align-items: center;
                    margin-bottom: 8px;
                    font-weight: 800;
                    color: #f8fafc;
                }
                .fp-pill-clean { background: rgba(16, 185, 129, 0.16); border: 1px solid #10b981; color: #34d399; padding: 2px 8px; border-radius: 999px; font-size: 10px; font-weight: 800; }
                .fp-pill-elevated { background: rgba(245, 158, 11, 0.18); border: 1px solid #f59e0b; color: #fde68a; padding: 2px 8px; border-radius: 999px; font-size: 10px; font-weight: 800; }
                .fp-pill-review { background: rgba(239, 68, 68, 0.2); border: 1px solid #ef4444; color: #fca5a5; padding: 2px 8px; border-radius: 999px; font-size: 10px; font-weight: 800; }
                .fairplay-sides-grid {
                    display: grid;
                    grid-template-columns: 1fr 1fr;
                    gap: 8px;
                }
                .fairplay-side-box {
                    background: #090c13;
                    border: 1px solid #1e293b;
                    border-radius: 6px;
                    padding: 7px 9px;
                }
                .fairplay-side-label { color: #94a3b8; font-size: 10.5px; font-weight: 700; margin-bottom: 3px; }
                .fairplay-side-acc { font-size: 15px; font-weight: 900; font-family: monospace; color: #ffffff; }
                .fairplay-side-sub { font-size: 10px; color: #93c5fd; font-family: monospace; margin-top: 2px; }
                .btn-flag-fp { background: rgba(239, 68, 68, 0.18); border: 1px solid #ef4444; color: #fca5a5; }
                .btn-flag-fp:hover { background: #dc2626; color: #ffffff; }
            </style>
        `);
    }

    if (!$('#fairplay-report-card').length && $('#post-game-controls').length) {
        $('#post-game-controls').before(`
            <div id="fairplay-report-card" class="fairplay-report-card hidden-element">
                <div class="fairplay-report-head">
                    <span>🛡️ Fair-Play &amp; Accuracy Audit</span>
                    <span id="fp-verdict-pill" class="fp-pill-clean">✅ Clean</span>
                </div>
                <div class="fairplay-sides-grid">
                    <div class="fairplay-side-box">
                        <div class="fairplay-side-label">♔ White Accuracy</div>
                        <div class="fairplay-side-acc" id="fp-white-acc">--%</div>
                        <div class="fairplay-side-sub" id="fp-white-sub">ACPL -- • Top-1 --%</div>
                    </div>
                    <div class="fairplay-side-box">
                        <div class="fairplay-side-label">♚ Black Accuracy</div>
                        <div class="fairplay-side-acc" id="fp-black-acc">--%</div>
                        <div class="fairplay-side-sub" id="fp-black-sub">ACPL -- • Top-1 --%</div>
                    </div>
                </div>
            </div>
        `);
    }

    if (!$('#btn-flag-fairplay').length && $('#post-game-controls').length) {
        $('#post-game-controls').append(`
            <button type="button" id="btn-flag-fairplay" class="btn-flag-fp hidden-element" title="Flag this match for Fair-Play & Engine Review">🚩 Flag Fair-Play</button>
        `);
        $('#btn-flag-fairplay').click(handleFlagMatchFairPlay);
    }
}

function renderFairPlayReportCard(data) {
    injectFairPlayUiElements();
    if (!data) return;

    const w = data.white || {};
    const b = data.black || {};
    const fmtAcc = (v) => (v !== null && v !== undefined) ? `${Number(v).toFixed(1)}%` : 'N/A';
    const fmtAcpl = (v) => (v !== null && v !== undefined) ? Number(v).toFixed(1) : '--';
    const fmtTop1 = (v) => (v !== null && v !== undefined) ? `${Number(v).toFixed(0)}%` : '--%';

    $('#fp-white-acc').text(fmtAcc(w.accuracy));
    $('#fp-white-sub').text(`ACPL ${fmtAcpl(w.acpl)} • Top-1 ${fmtTop1(w.top1Rate)} (${w.decisionsCounted || 0}m)`);

    $('#fp-black-acc').text(fmtAcc(b.accuracy));
    $('#fp-black-sub').text(`ACPL ${fmtAcpl(b.acpl)} • Top-1 ${fmtTop1(b.top1Rate)} (${b.decisionsCounted || 0}m)`);

    const pill = $('#fp-verdict-pill').removeClass('fp-pill-clean fp-pill-elevated fp-pill-review');
    if (data.heldForReview || data.verdict === 'high_risk') {
        pill.addClass('fp-pill-review').text(data.heldForReview ? '🚨 Payout Held — Review' : '🚨 Flagged for Review');
    } else if (data.verdict === 'elevated') {
        pill.addClass('fp-pill-elevated').text('⚠️ Elevated Accuracy');
    } else {
        pill.addClass('fp-pill-clean').text('✅ Verified Fair-Play');
    }

    $('#fairplay-report-card').removeClass('hidden-element');
}

function handleFlagMatchFairPlay() {
    if (!activeMatchId || currentMode === 'solo') return;
    if (fairPlayFlaggedMatches.has(activeMatchId)) {
        showToast("This match has already been flagged for Fair-Play review.", "info");
        return;
    }
    const reason = window.prompt(
        "Flag this match for Fair-Play Review — briefly note why (e.g., robotic timing, suspected engine assistance):",
        "Suspected engine assistance"
    );
    if (reason === null) return;

    const sock = (p2pSocket && p2pSocket.readyState === WebSocket.OPEN)
        ? p2pSocket
        : ((lobbySocket && lobbySocket.readyState === WebSocket.OPEN) ? lobbySocket : null);

    if (!sock) {
        showToast("Not connected to server to submit Fair-Play flag.", "error");
        return;
    }

    sock.send(JSON.stringify({
        type: 'FAIRPLAY_FLAG_MATCH',
        matchId: activeMatchId,
        suspectWallet: opponentWallet || null,
        reason: String(reason || 'Suspected engine assistance').trim().slice(0, 220)
    }));
    $('#btn-flag-fairplay').prop('disabled', true).text('🚩 Flagging...');
}

// ============================================================================
// 4B. NON-CUSTODIAL SESSION VAULT CONTROLLER
// ============================================================================
function updateVaultAvailabilityUI() {
    const showVault = !!userWalletAddress;
    $('#btn-open-vault-home, #btn-open-vault-arena').toggleClass('hidden-element', !showVault);
    $('#vault-v1-notice').toggleClass('hidden-element', contractSupportsV2Vault);
    $('#vault-mode-box').toggleClass('hidden-element', !(contractSupportsV2Vault && currentMode === '2p' && isPaidMode));
    $('#btn-vault-deposit, #btn-vault-withdraw, #btn-vault-authorize-session').prop('disabled', !contractSupportsV2Vault);
}

function isLocalVaultKeyActiveOnChain() {
    if (!userWalletAddress || !cachedVaultSession || !cachedVaultSession.active) return false;
    const localKey = getLocalVaultDelegateWallet(userWalletAddress);
    if (!localKey) return false;
    const nowSec = Math.floor(Date.now() / 1000);
    return localKey.address.toLowerCase() === String(cachedVaultSession.delegate || '').toLowerCase() &&
        Number(cachedVaultSession.expiresAt || 0) > nowSec + 60;
}

async function refreshVaultStatus() {
    if (!userWalletAddress || !web3Provider || !chessContractInstance) {
        cachedVaultBalanceEth = 0;
        cachedVaultSession = null;
        updateVaultAvailabilityUI();
        return;
    }

    try {
        const walletWei = await web3Provider.getBalance(userWalletAddress);
        const walletFmt = Number(ethers.utils.formatEther(walletWei)).toFixed(4);
        $('#vault-wallet-bal').text(`${walletFmt} zkLTC`);
    } catch (_) {}

    try {
        const [vBalWei, sess] = await Promise.all([
            chessContractInstance.vaultBalances(userWalletAddress),
            chessContractInstance.vaultSessions(userWalletAddress)
        ]);
        if (!contractSupportsV2Vault && signer) {
            contractSupportsV2Vault = true;
            chessContractInstance = new ethers.Contract(CONTRACT_ADDRESS, getActiveContractAbi(), signer);
        } else {
            contractSupportsV2Vault = true;
        }
        contractSupportsExtendedTc = true;

        cachedVaultBalanceEth = Number(ethers.utils.formatEther(vBalWei));
        const balShort = cachedVaultBalanceEth.toFixed(3).replace(/0+$/, '').replace(/\.$/, '') || '0';
        $('#vault-escrow-bal').text(`${cachedVaultBalanceEth.toFixed(4)} zkLTC`);
        $('#vault-bal-pill-home').text(balShort);
        $('#vault-bal-pill-arena').text(balShort);
        $('#mob-nav-vault-label').text(Number(balShort) > 0 ? `${balShort}` : 'Vault');

        const nowSec = Math.floor(Date.now() / 1000);
        cachedVaultSession = {
            delegate: String(sess.delegate || '').toLowerCase(),
            maxPerMatchEth: Number(ethers.utils.formatEther(sess.maxPerMatchStake || 0)),
            maxSessionEth: Number(ethers.utils.formatEther(sess.maxSessionSpend || 0)),
            spentEth: Number(ethers.utils.formatEther(sess.spentAmount || 0)),
            expiresAt: Number(sess.expiresAt || 0),
            active: Boolean(sess.active) && Number(sess.expiresAt || 0) > nowSec
        };

        const localReady = isLocalVaultKeyActiveOnChain();
        if (localReady) {
            const remCap = Math.max(0, cachedVaultSession.maxSessionEth - cachedVaultSession.spentEth).toFixed(3);
            const hrsLeft = Math.max(1, Math.round((cachedVaultSession.expiresAt - nowSec) / 3600));
            $('#vault-session-badge')
                .text('⚡ Active (Zero-Popup)')
                .removeClass('vault-badge-inactive')
                .addClass('vault-badge-active');
            $('#vault-session-details').html(
                `Session key active for this browser tab (~${hrsLeft}h left). Per-match cap: <strong>${cachedVaultSession.maxPerMatchEth} zkLTC</strong> • Remaining spend cap: <strong>${remCap} zkLTC</strong>.`
            );
            $('#btn-vault-authorize-session').text('🔄 Rotate 24h Session Key');
            $('#btn-vault-revoke-session').removeClass('hidden-element');
        } else if (cachedVaultSession.active) {
            $('#vault-session-badge')
                .text('Active on Another Tab')
                .removeClass('vault-badge-active')
                .addClass('vault-badge-inactive');
            $('#vault-session-details').text(
                'A Vault Session Key is authorized on-chain from another browser tab/session. Click Rotate below to bind a fresh zero-popup key to this tab.'
            );
            $('#btn-vault-authorize-session').text('⚡ Rotate Key for This Tab');
            $('#btn-vault-revoke-session').removeClass('hidden-element');
        } else {
            $('#vault-session-badge')
                .text('Not Authorized')
                .removeClass('vault-badge-active')
                .addClass('vault-badge-inactive');
            $('#vault-session-details').html(
                'Authorize a 24-hour delegate key stored only in this browser tab\'s <code>sessionStorage</code> to sign instant vault matches, doubling cubes, and EIP-712 settlements without MetaMask popups.'
            );
            $('#btn-vault-authorize-session').text('⚡ Authorize 24h Session Key');
            $('#btn-vault-revoke-session').addClass('hidden-element');
        }
    } catch (_) {
        contractSupportsV2Vault = false;
    }

    updateVaultAvailabilityUI();
    forceResetQueueUI();
}

async function openVaultModal() {
    if (!userWalletAddress) {
        showToast("Connect your Web3 wallet first to manage your Session Vault.", "warn");
        return;
    }
    $('#vault-modal').removeClass('hidden-element');
    await refreshVaultStatus();
}

async function handleVaultDeposit() {
    if (!chessContractInstance || !userWalletAddress) return;
    const amt = normalizeStake($('#vault-deposit-input').val());
    if (!amt) { showToast("Enter a valid deposit amount.", "error"); return; }
    try {
        $('#btn-vault-deposit').prop('disabled', true).text("Depositing...");
        const tx = await chessContractInstance.depositToVault({ value: ethers.utils.parseEther(amt) });
        showToast(`Depositing ${amt} zkLTC into Session Vault...`, "info");
        await tx.wait();
        showToast(`Deposited ${amt} zkLTC into your Non-Custodial Vault!`, "success");
        await refreshVaultStatus();
    } catch (err) {
        showToast("Vault deposit failed: " + (err.reason || err.message), "error");
    } finally {
        $('#btn-vault-deposit').prop('disabled', false).text("Deposit");
    }
}

async function handleVaultWithdraw() {
    if (!chessContractInstance || !userWalletAddress) return;
    const amt = normalizeStake($('#vault-withdraw-input').val());
    if (!amt) { showToast("Enter a valid withdrawal amount.", "error"); return; }
    try {
        $('#btn-vault-withdraw').prop('disabled', true).text("Withdrawing...");
        const tx = await chessContractInstance.withdrawFromVault(ethers.utils.parseEther(amt));
        showToast(`Withdrawing ${amt} zkLTC from Vault to your wallet...`, "info");
        await tx.wait();
        showToast(`Withdrew ${amt} zkLTC to your wallet!`, "success");
        await refreshVaultStatus();
    } catch (err) {
        showToast("Vault withdrawal failed: " + (err.reason || err.message), "error");
    } finally {
        $('#btn-vault-withdraw').prop('disabled', false).text("Withdraw");
    }
}

async function handleAuthorizeVaultSession() {
    if (!chessContractInstance || !userWalletAddress) return;
    const maxMatch = normalizeStake($('#vault-max-match-input').val());
    const maxSpendRaw = Number($('#vault-max-spend-input').val());
    if (!maxMatch || !isFinite(maxSpendRaw) || maxSpendRaw < Number(maxMatch)) {
        showToast("Max 24h Session Cap must be >= Max Per-Match Stake.", "error");
        return;
    }
    const maxSpendStr = maxSpendRaw.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
    const delegateWallet = ethers.Wallet.createRandom();
    const expiresAt = Math.floor(Date.now() / 1000) + (24 * 60 * 60);

    try {
        $('#btn-vault-authorize-session').prop('disabled', true).text("Authorizing On-Chain...");
        const tx = await chessContractInstance.authorizeVaultSession(
            delegateWallet.address,
            ethers.utils.parseEther(maxMatch),
            ethers.utils.parseEther(maxSpendStr),
            expiresAt
        );
        showToast("Authorizing 24h Zero-Popup Vault Session Key...", "info");
        await tx.wait();
        saveLocalVaultDelegateWallet(userWalletAddress, delegateWallet);
        showToast("⚡ Zero-Popup Session Key active for 24h! Ready for instant Bullet & Blitz wagers.", "success");
        await refreshVaultStatus();
    } catch (err) {
        showToast("Session authorization failed: " + (err.reason || err.message), "error");
    } finally {
        $('#btn-vault-authorize-session').prop('disabled', false);
        await refreshVaultStatus();
    }
}

async function handleRevokeVaultSession() {
    if (!chessContractInstance || !userWalletAddress) return;
    try {
        $('#btn-vault-revoke-session').prop('disabled', true).text("Revoking...");
        const tx = await chessContractInstance.revokeVaultSession();
        showToast("Revoking Vault Session Key on-chain...", "info");
        await tx.wait();
        clearLocalVaultDelegateWallet(userWalletAddress);
        showToast("Vault Session Key revoked!", "success");
        await refreshVaultStatus();
    } catch (err) {
        showToast("Revoke failed: " + (err.reason || err.message), "error");
    } finally {
        $('#btn-vault-revoke-session').prop('disabled', false).text("Revoke Key");
    }
}

async function signEip712WithVaultOrWallet(domain, types, value) {
    // Prefer silent Vault Delegate Key (zero MetaMask popups!)
    const localVaultKey = getLocalVaultDelegateWallet(userWalletAddress);
    if (localVaultKey && isLocalVaultKeyActiveOnChain()) {
        return localVaultKey._signTypedData(domain, types, value);
    }
    // Fallback to user's MetaMask wallet signer if no active vault delegate key
    if (signer && typeof signer._signTypedData === 'function') {
        return signer._signTypedData(domain, types, value);
    }
    throw new Error("No EIP-712 signer available");
}

function updateDoublingCubeUI() {
    const showCube = isMatchActive && isVaultMatch && contractSupportsV2Vault && !isSpectator;
    if (isMatchActive && isVaultMatch && contractSupportsV2Vault) {
        const ownerTag = cubeOwner === null ? '' : (cubeOwner === myAssignedColor ? ' (You)' : ' (Opp)');
        $('#cube-multiplier-badge').text(`🎲 ${cubeMultiplier}x${ownerTag}`).removeClass('hidden-element');
    } else {
        $('#cube-multiplier-badge').addClass('hidden-element');
    }

    if (!showCube) {
        $('#btn-double-cube').addClass('hidden-element').prop('disabled', true);
        return;
    }

    const canOfferCube = !gameResultSettled &&
        isAuthenticated &&
        !pendingCubeOffer &&
        !pendingCubeSent &&
        cubeMultiplier < 8 &&
        game.history().length >= 4 &&
        game.turn() === myAssignedColor &&
        (cubeOwner === null || cubeOwner === myAssignedColor);

    const nextMult = Math.min(8, cubeMultiplier * 2);
    $('#btn-double-cube')
        .removeClass('hidden-element')
        .prop('disabled', !canOfferCube)
        .text(pendingCubeSent ? `⏳ Cube (${nextMult}x)` : `🎲 Double (${nextMult}x)`);
}

// ============================================================================
// 5. BOARD THEMES, DYNAMIC PIECE RENDERER & MATERIAL CALCULATOR
// ============================================================================
var currentPieceTheme = 'wikipedia';
var currentBoardTheme = 'default';

function getPieceThemeUrl(piece) {
    if (!piece) return '';
    if (currentPieceTheme === 'alpha') {
        return `https://chessboardjs.com/img/chesspieces/alpha/${piece}.png`;
    }
    if (currentPieceTheme === 'merida') {
        return `https://raw.githubusercontent.com/lichess-org/lila/master/public/piece/merida/${piece}.svg`;
    }
    return `https://chessboardjs.com/img/chesspieces/wikipedia/${piece}.png`;
}

function applyBoardTheme(theme) {
    currentBoardTheme = theme;
    localStorage.setItem('litchess_boardTheme', theme);
    document.body.className = document.body.className.replace(/theme-\w+/g, '').trim();
    if (theme !== 'default') {
        document.body.classList.add(`theme-${theme}`);
    }
}

function applyPieceTheme(theme) {
    currentPieceTheme = theme;
    localStorage.setItem('litchess_pieceTheme', theme);
    if (board) {
        const activeChess = isAnalysisMode ? analysisGame : game;
        const currentFen = activeChess.fen();
        board.clear(false);
        board.position(currentFen, false);
        $('#myBoard img[data-piece]').each(function () {
            const p = $(this).attr('data-piece');
            if (p) $(this).attr('src', getPieceThemeUrl(p));
        });
        reapplyBoardHighlights();
    }
    if (!$('#bounties-modal').hasClass('hidden-element')) {
        renderBountiesList(cachedBountiesData);
        updateBountyCreatePreview();
    }
    if (!$('#bounty-zoom-modal').hasClass('hidden-element')) {
        renderBountyZoomBoard();
    }
}

function loadSettings() {
    const savedBoard = localStorage.getItem('litchess_boardTheme');
    const savedPieces = localStorage.getItem('litchess_pieceTheme');
    if (savedBoard) { applyBoardTheme(savedBoard); $('#board-theme-select').val(savedBoard); }
    if (savedPieces) { applyPieceTheme(savedPieces); $('#piece-theme-select').val(savedPieces); }
    const soundEnabled = localStorage.getItem('litchess_soundEnabled');
    if (soundEnabled !== null) {
        soundManager.enabled = soundEnabled === 'true';
        $('#sound-toggle').prop('checked', soundEnabled === 'true');
    }
}

function updateCapturedPiecesAndMaterial() {
    const startCounts = { p: 8, n: 2, b: 2, r: 2, q: 1 };
    const currentWhite = { p: 0, n: 0, b: 0, r: 0, q: 0 };
    const currentBlack = { p: 0, n: 0, b: 0, r: 0, q: 0 };
    const weights = { p: 1, n: 3, b: 3, r: 5, q: 9 };
    const glyphs = {
        w: { q: '♕', r: '♖', b: '♗', n: '♘', p: '♙' },
        b: { q: '♛', r: '♜', b: '♝', n: '♞', p: '♟' }
    };

    const activeChess = isAnalysisMode ? analysisGame : game;
    const bState = activeChess.board();
    for (let r = 0; r < 8; r++) {
        for (let c = 0; c < 8; c++) {
            const sq = bState[r][c];
            if (!sq || sq.type === 'k') continue;
            if (sq.color === 'w') currentWhite[sq.type]++;
            else currentBlack[sq.type]++;
        }
    }

    let whiteCapturedStr = '';
    let blackCapturedStr = '';
    let whiteMatScore = 0;
    let blackMatScore = 0;

    ['q', 'r', 'b', 'n', 'p'].forEach(t => {
        whiteMatScore += currentWhite[t] * weights[t];
        blackMatScore += currentBlack[t] * weights[t];
        const missingBlack = Math.max(0, startCounts[t] - currentBlack[t]);
        const missingWhite = Math.max(0, startCounts[t] - currentWhite[t]);
        whiteCapturedStr += glyphs.b[t].repeat(missingBlack);
        blackCapturedStr += glyphs.w[t].repeat(missingWhite);
    });

    const diff = whiteMatScore - blackMatScore;
    const bottomIsWhite = (isSpectator || isReplayMode) ? true : (myAssignedColor === 'w');

    $('#user-captured-pieces').text(bottomIsWhite ? whiteCapturedStr : blackCapturedStr);
    $('#opponent-captured-pieces').text(bottomIsWhite ? blackCapturedStr : whiteCapturedStr);

    const userAdv = bottomIsWhite ? diff : -diff;
    const oppAdv = -userAdv;

    if (userAdv > 0) $('#user-material-diff').text(`+${userAdv}`).removeClass('hidden-element');
    else $('#user-material-diff').addClass('hidden-element');

    if (oppAdv > 0) $('#opponent-material-diff').text(`+${oppAdv}`).removeClass('hidden-element');
    else $('#opponent-material-diff').addClass('hidden-element');
}

// ============================================================================
// 6. HIGHLIGHTS, CLICK/TAP-AND-DROP, CHECK GLOW, PREMOVES & PROMOTIONS
// ============================================================================
var lastMoveFrom = null;
var lastMoveTo = null;

function clearSquareSelection() {
    selectedSquare = null;
    $('.square-55d63').removeClass('square-selected square-selected-premove square-legal-move square-legal-capture');
}

function clearMoveHighlights() {
    if (!board) return;
    if (lastMoveFrom) $(`.square-${lastMoveFrom}`).removeClass('square-highlight-from');
    if (lastMoveTo) $(`.square-${lastMoveTo}`).removeClass('square-highlight-to');
    lastMoveFrom = null;
    lastMoveTo = null;
    clearSquareSelection();
    $('.square-55d63').removeClass('checkmate-king king-in-check square-premove');
}

function highlightLastMove(from, to) {
    if (lastMoveFrom) $(`.square-${lastMoveFrom}`).removeClass('square-highlight-from');
    if (lastMoveTo) $(`.square-${lastMoveTo}`).removeClass('square-highlight-to');
    if (!from || !to) return;
    lastMoveFrom = from;
    lastMoveTo = to;
    $(`.square-${from}`).addClass('square-highlight-from');
    $(`.square-${to}`).addClass('square-highlight-to');
}

function renderPremoveHighlights() {
    $('.square-55d63').removeClass('square-premove');
    pendingPremoves.forEach(pm => {
        $(`.square-${pm.from}`).addClass('square-premove');
        $(`.square-${pm.to}`).addClass('square-premove');
    });
    $('#btn-clear-premove').toggleClass('hidden-element', pendingPremoves.length === 0);
}

function clearPendingPremoves() {
    pendingPremoves = [];
    renderPremoveHighlights();
}

function updateCheckHighlight() {
    $('.square-55d63').removeClass('king-in-check checkmate-king');
    const activeChess = isAnalysisMode ? analysisGame : game;
    const isMate = activeChess.in_checkmate();
    const isCheck = activeChess.in_check();
    if (!isMate && !isCheck) return;

    const turn = activeChess.turn();
    const pieces = activeChess.board();
    for (let r = 0; r < 8; r++) {
        for (let c = 0; c < 8; c++) {
            const piece = pieces[r][c];
            if (piece && piece.type === 'k' && piece.color === turn) {
                const square = 'abcdefgh'[c] + (8 - r);
                $(`.square-${square}`).addClass('king-in-check');
                if (isMate) $(`.square-${square}`).addClass('checkmate-king');
                return;
            }
        }
    }
}

function reapplyBoardHighlights() {
    if (lastMoveFrom && lastMoveTo) {
        $(`.square-${lastMoveFrom}`).addClass('square-highlight-from');
        $(`.square-${lastMoveTo}`).addClass('square-highlight-to');
    }
    renderPremoveHighlights();
    updateCheckHighlight();
    if (selectedSquare) selectSquareAndHighlightTargets(selectedSquare);
}

function flashCheckmatedKing() { updateCheckHighlight(); }

var pendingPromotion = null;
function showPromotionSelector(color, callback) {
    const selector = $('#promotion-selector');
    $('#promo-queen').attr('src', getPieceThemeUrl(`${color}Q`));
    $('#promo-rook').attr('src', getPieceThemeUrl(`${color}R`));
    $('#promo-bishop').attr('src', getPieceThemeUrl(`${color}B`));
    $('#promo-knight').attr('src', getPieceThemeUrl(`${color}N`));
    selector.removeClass('hidden-element');
    pendingPromotion = { callback };
}

function hidePromotionSelector() {
    $('#promotion-selector').addClass('hidden-element');
    pendingPromotion = null;
}

// ============================================================================
// 7. OPENING BOOK EXPLORER & LIVE NOTATION LOG
// ============================================================================
const ECO_OPENING_BOOK = [
    { moves: "e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6", name: "B90 Sicilian Defense: Najdorf Variation" },
    { moves: "e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 g6", name: "B70 Sicilian Defense: Dragon Variation" },
    { moves: "e4 c5 Nf3 Nc6 d4 cxd4 Nxd4", name: "B32 Sicilian Defense: Open" },
    { moves: "e4 c5 Nf3 Nc6", name: "B30 Sicilian: Old Sicilian" },
    { moves: "e4 c5 c3", name: "B22 Sicilian Defense: Alapin Variation" },
    { moves: "e4 c5 Nc3", name: "B23 Sicilian Defense: Closed" },
    { moves: "e4 c5 Nf3", name: "B27 Sicilian Defense" },
    { moves: "e4 c5", name: "B20 Sicilian Defense" },
    { moves: "e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O", name: "C84 Ruy Lopez: Closed" },
    { moves: "e4 e5 Nf3 Nc6 Bb5 a6", name: "C70 Ruy Lopez: Morphy Defense" },
    { moves: "e4 e5 Nf3 Nc6 Bb5 Nf6", name: "C65 Ruy Lopez: Berlin Defense" },
    { moves: "e4 e5 Nf3 Nc6 Bb5", name: "C60 Ruy Lopez" },
    { moves: "e4 e5 Nf3 Nc6 Bc4 Bc5 c3 Nf6 d4", name: "C54 Giuoco Piano" },
    { moves: "e4 e5 Nf3 Nc6 Bc4 Bc5", name: "C50 Italian Game: Giuoco Piano" },
    { moves: "e4 e5 Nf3 Nc6 Bc4 Nf6", name: "C55 Italian Game: Two Knights Defense" },
    { moves: "e4 e5 Nf3 Nc6 Bc4", name: "C50 Italian Game" },
    { moves: "e4 e5 Nf3 Nc6 d4 exd4 Nxd4", name: "C45 Scotch Game" },
    { moves: "e4 e5 Nf3 Nc6 d4", name: "C45 Scotch Game" },
    { moves: "e4 e5 Nf3 Nf6", name: "C42 Petrov's Defense" },
    { moves: "e4 e5 f4", name: "C30 King's Gambit" },
    { moves: "e4 e5 Nc3", name: "C25 Vienna Game" },
    { moves: "e4 e6 d4 d5 Nc3", name: "C10 French Defense: Classical" },
    { moves: "e4 e6 d4 d5 Nd2", name: "C03 French Defense: Tarrasch" },
    { moves: "e4 e6 d4 d5 e5", name: "C02 French Defense: Advance" },
    { moves: "e4 e6 d4 d5", name: "C00 French Defense" },
    { moves: "e4 e6", name: "C00 French Defense" },
    { moves: "e4 c6 d4 d5 Nc3", name: "B15 Caro-Kann Defense: Main Line" },
    { moves: "e4 c6 d4 d5 e5", name: "B12 Caro-Kann Defense: Advance" },
    { moves: "e4 c6 d4 d5", name: "B12 Caro-Kann Defense" },
    { moves: "e4 c6", name: "B10 Caro-Kann Defense" },
    { moves: "e4 d5 exd5 Qxd5", name: "B01 Scandinavian Defense" },
    { moves: "e4 d5", name: "B01 Scandinavian Defense" },
    { moves: "e4 d6 d4 Nf6 Nc3 g6", name: "B07 Pirc Defense" },
    { moves: "e4 g6", name: "B06 Modern Defense" },
    { moves: "e4 Nf6", name: "B02 Alekhine's Defense" },
    { moves: "d4 Nf6 c4 g6 Nc3 Bg7 e4 d6", name: "E60 King's Indian Defense" },
    { moves: "d4 Nf6 c4 g6 Nc3 Bg7", name: "E60 King's Indian Defense" },
    { moves: "d4 Nf6 c4 g6 Nc3 d5", name: "D80 Grünfeld Defense" },
    { moves: "d4 Nf6 c4 e6 Nc3 Bb4", name: "E20 Nimzo-Indian Defense" },
    { moves: "d4 Nf6 c4 e6 Nf3 b6", name: "E12 Queen's Indian Defense" },
    { moves: "d4 Nf6 c4 c5 d5 b5", name: "A57 Benko Gambit" },
    { moves: "d4 Nf6 c4 c5 d5", name: "A56 Benoni Defense" },
    { moves: "d4 d5 c4 e6 Nc3 Nf6", name: "D37 Queen's Gambit Declined" },
    { moves: "d4 d5 c4 e6", name: "D30 Queen's Gambit Declined" },
    { moves: "d4 d5 c4 c6", name: "D10 Slav Defense" },
    { moves: "d4 d5 c4 dxc4", name: "D20 Queen's Gambit Accepted" },
    { moves: "d4 d5 c4", name: "D06 Queen's Gambit" },
    { moves: "d4 d5 Bf4", name: "D00 London System" },
    { moves: "d4 Nf6 Bf4", name: "A45 London System" },
    { moves: "d4 f5", name: "A80 Dutch Defense" },
    { moves: "c4 e5", name: "A20 English Opening: King's English" },
    { moves: "c4 c5", name: "A30 English Opening: Symmetrical" },
    { moves: "c4", name: "A10 English Opening" },
    { moves: "Nf3 d5 c4", name: "A09 Réti Opening" },
    { moves: "Nf3", name: "A04 Zukertort Opening" },
    { moves: "e4 e5", name: "C20 Open Game" },
    { moves: "e4", name: "B00 King's Pawn Opening" },
    { moves: "d4", name: "A40 Queen's Pawn Opening" }
];

function updateOpeningExplorerBadge(movesArray) {
    const historySan = movesArray || game.history();
    if (!historySan || historySan.length === 0) {
        $('#opening-name-badge').text("Starting Position");
        return;
    }
    const line = historySan.join(" ");
    for (let i = 0; i < ECO_OPENING_BOOK.length; i++) {
        if (line.startsWith(ECO_OPENING_BOOK[i].moves)) {
            $('#opening-name-badge').text(ECO_OPENING_BOOK[i].name);
            return;
        }
    }
    $('#opening-name-badge').text("Standard Match");
}

function renderLiveMoveNotation() {
    const moves = game.history();
    analysisMovesList = moves.slice();
    if (!isAnalysisMode) analysisCurrentIndex = analysisMovesList.length - 1;

    if (moves.length > 0 || isMatchActive || isAnalysisMode) {
        $('#analysis-moves-panel').removeClass('hidden-element');
    }

    updateOpeningExplorerBadge(moves);

    const logsBox = $('#notation-list-box').empty();
    let moveNum = 1;
    for (let i = 0; i < analysisMovesList.length; i += 2) {
        const wMove = analysisMovesList[i];
        const bMove = analysisMovesList[i + 1] || "";
        logsBox.append(`
            <div class="notation-row-num">${moveNum}.</div>
            <div class="notation-move-cell ${analysisCurrentIndex === i ? 'active-move' : ''}" data-idx="${i}" id="move-index-${i}">${sanitizeHTML(wMove)}</div>
            <div class="notation-move-cell ${analysisCurrentIndex === i + 1 ? 'active-move' : ''}" data-idx="${i + 1}" id="move-index-${i + 1}">${sanitizeHTML(bMove)}</div>
        `);
        moveNum++;
    }

    if (logsBox[0] && !isAnalysisMode) logsBox.scrollTop(logsBox[0].scrollHeight);

    $('.notation-move-cell').off('click').on('click', function () {
        const idx = parseInt($(this).data('idx'), 10);
        if (!isNaN(idx) && idx < analysisMovesList.length && (gameResultSettled || isSpectator || isAnalysisMode)) {
            isAnalysisMode = true;
            analysisCurrentIndex = idx;
            displayHistoricalMoveIndex();
        }
    });
}

function displayHistoricalMoveIndex() {
    resetChessToMatchStart(analysisGame);
    let lastMoveObj = null;
    for (let i = 0; i <= analysisCurrentIndex && i < analysisMovesList.length; i++) {
        lastMoveObj = analysisGame.move(analysisMovesList[i]);
    }
    board.position(analysisGame.fen(), false);
    clearSquareSelection();
    if (lastMoveObj) highlightLastMove(lastMoveObj.from, lastMoveObj.to);
    else clearMoveHighlights();
    updateCheckHighlight();
    updateCapturedPiecesAndMaterial();
    calculateSimulatedEvaluation(analysisGame.fen());
    updateOpeningExplorerBadge(analysisMovesList.slice(0, analysisCurrentIndex + 1));

    $('.notation-move-cell').removeClass('active-move');
    if (analysisCurrentIndex >= 0) $(`#move-index-${analysisCurrentIndex}`).addClass('active-move');
}

// ============================================================================
// 8. CLOCK ENGINE
// ============================================================================
function formatSecondsToDigitalString(totalSeconds) {
    if (totalSeconds <= 0) return "00:00";
    if (totalSeconds < 10) return "00:0" + Math.max(0, totalSeconds).toFixed(1);
    var whole = Math.ceil(totalSeconds);
    var minutes = Math.floor(whole / 60);
    var seconds = whole % 60;
    return (minutes < 10 ? "0" : "") + minutes + ":" + (seconds < 10 ? "0" : "") + seconds;
}

function repaintBothClocks() {
    $('#user-clock').text(formatSecondsToDigitalString(userTimeRemaining));
    $('#opponent-clock').text(formatSecondsToDigitalString(opponentTimeRemaining));
}

function syncClocksFromServerPayload(data) {
    if (!data || data.whiteTime === undefined || data.blackTime === undefined) return;
    const bottomIsWhite = isSpectator ? true : (myAssignedColor === 'w');
    userTimeRemaining = Math.max(0, Number(bottomIsWhite ? data.whiteTime : data.blackTime));
    opponentTimeRemaining = Math.max(0, Number(bottomIsWhite ? data.blackTime : data.whiteTime));
    repaintBothClocks();
    updateActiveClockGlow();
}

function sendTimeoutClaimIfDue() {
    if (currentMode === 'solo' || isSpectator || gameResultSettled || !isMatchActive) return;
    if (game.history().length < 2) return;
    const now = Date.now();
    if (now - lastTimeoutClaimAt < 800) return;
    lastTimeoutClaimAt = now;

    if (p2pSocket && p2pSocket.readyState === WebSocket.OPEN) {
        p2pSocket.send(JSON.stringify({ type: 'CLAIM_TIMEOUT' }));
    } else if (activeMatchId) {
        establishP2PConnection(activeMatchId, true, true);
    }
}

function updateActiveClockGlow() {
    if (!isMatchActive || gameResultSettled) {
        $('#user-clock, #opponent-clock').removeClass('clock-running');
        return;
    }
    if (currentMode !== 'solo' && game.history().length < 2) {
        $('#user-clock, #opponent-clock').removeClass('clock-running');
        return;
    }
    const bottomColor = isSpectator ? 'w' : myAssignedColor;
    if (game.turn() === bottomColor) {
        $('#user-clock').addClass('clock-running');
        $('#opponent-clock').removeClass('clock-running');
    } else {
        $('#opponent-clock').addClass('clock-running');
        $('#user-clock').removeClass('clock-running');
    }
}

function runChessClockEngine() {
    clearInterval(chessClockTicker);
    if (!isMatchActive || gameResultSettled) return;
    updateActiveClockGlow();

    let lastFrame = Date.now();
    chessClockTicker = setInterval(function () {
        if (game.game_over() || gameResultSettled || !isMatchActive) {
            clearInterval(chessClockTicker);
            return;
        }
        if (currentMode !== 'solo' && game.history().length < 2) {
            lastFrame = Date.now();
            return;
        }

        const now = Date.now();
        const dt = (now - lastFrame) / 1000;
        lastFrame = now;

        const bottomColor = isSpectator ? 'w' : myAssignedColor;
        if (bottomColor === game.turn()) {
            userTimeRemaining = Math.max(0, userTimeRemaining - dt);
            $('#user-clock').text(formatSecondsToDigitalString(userTimeRemaining));
            if (userTimeRemaining <= 0) {
                if (currentMode === 'solo') {
                    $('#user-clock').text("00:00").addClass('clock-flagged').removeClass('clock-running');
                    handleMatchCompletion('loss', 'timeout');
                } else {
                    sendTimeoutClaimIfDue();
                }
            }
        } else {
            opponentTimeRemaining = Math.max(0, opponentTimeRemaining - dt);
            $('#opponent-clock').text(formatSecondsToDigitalString(opponentTimeRemaining));
            if (opponentTimeRemaining <= 0) {
                if (currentMode === 'solo') {
                    $('#opponent-clock').text("00:00").addClass('clock-flagged').removeClass('clock-running');
                    handleMatchCompletion('win', 'timeout');
                } else {
                    sendTimeoutClaimIfDue();
                }
            }
        }
    }, 100);
}

// ============================================================================
// 9. BOT WORKER & MONOTONIC EVALUATION
// ============================================================================
function executeBotTurn() {
    if (game.game_over() || !isMatchActive) return;
    isBotThinking = true;
    $('#game-phase').text(`Status: Engine computing...`);
    botWorker.postMessage({
        type: 'MOVE',
        fen: game.fen(),
        difficulty: $('#bot-difficulty-select').val()
    });
}

botWorker.onmessage = function (e) {
    const data = e.data;
    if (!data) return;

    if (data.type === 'EVAL_RESULT') {
        if (data.reqId && data.reqId !== evalReqCounter) return;
        renderEvalGauge(data.centipawns, data.bestMoveSan);
        return;
    }

    if (data.type === 'BOT_MOVE') {
        if (!isBotThinking || !isMatchActive) return;
        isBotThinking = false;
        const move = data.move;
        if (move) {
            const applied = game.move(move);
            if (applied) {
                var format = $('#time-control-select').val();
                var inc = timeControlIncrements[format] || 0;
                if (inc > 0 && game.history().length >= 3) {
                    opponentTimeRemaining += inc;
                    repaintBothClocks();
                }
                clearSquareSelection();
                highlightLastMove(applied.from, applied.to);
                board.position(game.fen());
                updateCheckHighlight();
                updateCapturedPiecesAndMaterial();
                renderLiveMoveNotation();
                EventBus.emit('moveMade', { captured: !!applied.captured });
                if (applied.flags && (applied.flags.includes('k') || applied.flags.includes('q'))) EventBus.emit('castle');
                if (applied.promotion) EventBus.emit('promotion');
            }
        }
        runChessClockEngine();
        checkGameStatus();
        updateLifecycleButtons();
        updateTurnStatusDisplay();
    }
};

function renderEvalGauge(centipawns, bestMoveSan = null) {
    const pawns = (centipawns || 0) / 100;
    const clamped = Math.max(-10, Math.min(10, pawns));
    const percentageFill = Math.max(5, Math.min(95, 50 + (clamped * 4.5)));
    $('#eval-bar-fill').css('height', percentageFill + '%');
    $('#eval-text').text((pawns >= 0 ? "+" : "") + pawns.toFixed(1));

    if (bestMoveSan && (isAnalysisMode || gameResultSettled)) {
        $('#engine-best-move-badge').text(`Best: ${bestMoveSan}`).removeClass('hidden-element');
    } else if (!bestMoveSan) {
        $('#engine-best-move-badge').addClass('hidden-element');
    }
}

function calculateSimulatedEvaluation(targetFen) {
    evalReqCounter++;
    if (!targetFen || targetFen === 'start') {
        renderEvalGauge(0, null);
        return;
    }
    botWorker.postMessage({ type: 'EVAL', fen: targetFen, reqId: evalReqCounter });
}

// ============================================================================
// 10. STATE PERSISTENCE & LIFECYCLE
// ============================================================================
function saveGameState() {
    if (!activeMatchId || isSpectator || isReplayMode) return;
    const state = {
        fen: game.fen(),
        pgn: game.pgn(),
        userTimeRemaining,
        opponentTimeRemaining,
        myAssignedColor,
        activeMatchId,
        userWalletAddress,
        myGuestId,
        playerRatings,
        opponentRatings,
        timeControl: $('#time-control-select').val(),
        stake: $('#stake-amount-input').val(),
        gameResultSettled,
        isMatchActive,
        isPaidMode,
        isVaultMatch,
        cubeMultiplier,
        cubeOwner,
        myUsername,
        opponentUsername,
        opponentWallet,
        initialFen: activeInitialFen,
        bountyMeta: activeBountyMeta,
        localClientId
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}

function restoreGameState() {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (!saved) return false;
    try {
        const state = JSON.parse(saved);
        if (!state.activeMatchId || state.gameResultSettled) {
            localStorage.removeItem(STORAGE_KEY);
            return false;
        }

        activeMatchId = state.activeMatchId;
        myAssignedColor = state.myAssignedColor || 'w';
        isPaidMode = !!state.isPaidMode;
        isVaultMatch = !!state.isVaultMatch;
        cubeMultiplier = Number(state.cubeMultiplier || 1);
        cubeOwner = state.cubeOwner || null;
        userTimeRemaining = state.userTimeRemaining || 180;
        opponentTimeRemaining = state.opponentTimeRemaining || 180;
        gameResultSettled = false;
        isMatchActive = state.isMatchActive || false;
        mySessionId = null;
        isAuthenticated = !isPaidMode;

        if (state.timeControl && timeControlLimits[state.timeControl]) {
            $('#time-control-select').val(state.timeControl);
        }
        if (!userWalletAddress && state.userWalletAddress) {
            userWalletAddress = state.userWalletAddress.toLowerCase();
        }
        if (state.myGuestId) myGuestId = state.myGuestId;
        if (state.opponentUsername) opponentUsername = state.opponentUsername;
        if (state.opponentWallet) opponentWallet = state.opponentWallet;
        if (state.opponentRatings) opponentRatings = state.opponentRatings;

        activeInitialFen = state.initialFen || null;
        activeBountyMeta = state.bountyMeta || null;
        if (state.pgn) game.load_pgn(state.pgn);
        else if (state.fen) game.load(state.fen);
        if (activeBountyMeta && activeBountyMeta.title) {
            $('#bounty-match-banner')
                .text(`🎯 POSITION BOUNTY (${Number(activeBountyMeta.rewardEth || 0)} zkLTC): "${activeBountyMeta.title}"`)
                .removeClass('hidden-element');
        }

        $('#home-view-container').addClass('hidden-element');
        $('#arena-app-wrapper').removeClass('hidden-element');

        if (board === null) initChessboard();
        else board.position(game.fen(), false);

        board.orientation(myAssignedColor === 'b' ? 'black' : 'white');
        updateProfileRatingsDisplay();
        updateCapturedPiecesAndMaterial();
        reapplyBoardHighlights();
        renderLiveMoveNotation();
        updateFloatingControls();
        updateDoublingCubeUI();
        repaintBothClocks();

        establishP2PConnection(activeMatchId, true);
        return true;
    } catch (e) {
        console.error("Restore failed:", e);
        return false;
    }
}

function strengthenReconnection() {
    if (!activeMatchId) {
        showToast("No active match to reconnect to.", "warn");
        return;
    }
    if (isSpectator) {
        connectSpectatorSocket(activeMatchId);
        appendSystemMessage("🔄 Re-synchronizing live spectator feed...", false);
        return;
    }
    establishP2PConnection(activeMatchId, true, true);
    appendSystemMessage("🔄 Re-synchronizing board & clocks with Oracle...", false);
}

function updateLifecycleButtons() {
    var historyCount = game.history().length;
    const canAct = !gameResultSettled && historyCount >= 2 && isMatchActive && !isSpectator && (!isPaidMode || isAuthenticated);
    $('#btn-resign').prop('disabled', !canAct);
    $('#btn-draw').prop('disabled', !(canAct && currentMode !== 'solo'));
    $('#btn-abort').prop('disabled', historyCount >= 2 || !isMatchActive || isSpectator || (isPaidMode && !isAuthenticated));

    const minPliesForTakeback = (game.turn() === myAssignedColor) ? 2 : 1;
    let canTakeback = false;
    if (currentMode === 'solo') {
        canTakeback = !gameResultSettled && isMatchActive && !isBotThinking && historyCount >= minPliesForTakeback;
    } else {
        canTakeback = !gameResultSettled && isMatchActive && !isSpectator && (!isPaidMode || isAuthenticated) &&
            !pendingTakebackSent && !pendingTakebackOfferFromOpponent && historyCount >= minPliesForTakeback;
    }
    $('#btn-takeback')
        .prop('disabled', !canTakeback)
        .text(pendingTakebackSent ? '⏳ Takeback Sent' : '↩️ Takeback');

    updateDoublingCubeUI();
}

function closeP2PSocketCleanly() {
    if (p2pReconnectTimer) {
        clearTimeout(p2pReconnectTimer);
        p2pReconnectTimer = null;
    }
    if (p2pSocket) {
        p2pSocket._intentionalClose = true;
        try { p2pSocket.close(); } catch (_) {}
        p2pSocket = null;
    }
}

// ============================================================================
// 11. CHALLENGE LINKS & SPECTATOR MODE
// ============================================================================
function clearChallengeQueryFromUrl() {
    if (window.location.search.includes('challengeMatchId') || window.location.hash) {
        const cleanUrl = window.location.origin + window.location.pathname;
        window.history.replaceState({}, document.title, cleanUrl);
    }
}

async function createChallengeLink() {
    if (currentMode === 'solo') {
        showToast("Switch to Two Players mode to create a challenge link.", "warn");
        return;
    }
    const stake = normalizeStake($('#stake-amount-input').val() || 0.01);
    if (isPaidMode && (!userWalletAddress || !stake)) {
        showToast("Connect your wallet and enter a valid wager amount.", "error");
        return;
    }
    const tc = getTimeControlValue();
    const tcName = $('#time-control-select').val() || 'blitz';
    const sidePref = 0;
    const matchId = "0x" + Array.from(crypto.getRandomValues(new Uint8Array(32))).map(b => b.toString(16).padStart(2, '0')).join('');

    const ephemeralWallet = ethers.Wallet.createRandom();
    const ephemeralPublicKey = ephemeralWallet.address;
    const ephemeralPrivateKey = ephemeralWallet.privateKey;

    activeMatchId = matchId;
    createdChallengeMatchId = matchId;
    myAssignedColor = 'w';

    const base = window.location.origin + window.location.pathname;
    const link = `${base}?challengeMatchId=${matchId}&tc=${tc}&tcName=${encodeURIComponent(tcName)}&stake=${stake || '0'}&paid=${isPaidMode}&sidePref=${sidePref}#${ephemeralPrivateKey}`;

    if (isPaidMode) {
        try {
            await getOrCreateDelegatedSession(userWalletAddress, signer);
            const tx = await chessContractInstance.createChallenge(matchId, tc, ephemeralPublicKey, {
                value: ethers.utils.parseEther(stake.toString())
            });
            showToast("Creating challenge on-chain...", "info");
            await tx.wait();
            if (window.LitSocial && typeof window.LitSocial.registerPendingClaim === 'function') {
                window.LitSocial.registerPendingClaim({
                    matchId,
                    amount: stake.toString(),
                    label: 'Challenge Link',
                    reason: `Unaccepted ${stake} zkLTC challenge link — refund anytime until joined.`,
                    status: 'claimable'
                });
            }
            $('#challenge-link-text').text(link);
            $('#challenge-link-display').removeClass('hidden-element');
            establishP2PConnection(matchId, false);
            showToast("Challenge link ready! Share it with your opponent.", "success");
        } catch (err) {
            createdChallengeMatchId = null;
            activeMatchId = null;
            showToast("Challenge creation failed: " + (err.reason || err.message), "error");
        }
    } else {
        $('#challenge-link-text').text(link);
        $('#challenge-link-display').removeClass('hidden-element');
        establishP2PConnection(matchId, false);
        showToast("Free challenge link created! Waiting for opponent...", "success");
    }
}

async function cancelCreatedChallengeLink() {
    const targetMatchId = createdChallengeMatchId || activeMatchId;
    if (!targetMatchId) {
        $('#challenge-link-display').addClass('hidden-element');
        return;
    }

    if (isPaidMode && chessContractInstance && userWalletAddress) {
        try {
            $('#btn-cancel-challenge').prop('disabled', true).text("Refunding...");
            const tx = await chessContractInstance.cancelCreatedMatch(targetMatchId);
            showToast("Cancelling challenge & refunding stake on-chain...", "info");
            await tx.wait();
            if (window.LitSocial && typeof window.LitSocial.clearPendingClaim === 'function') {
                window.LitSocial.clearPendingClaim(targetMatchId);
            }
            showToast("Challenge cancelled and stake refunded in full!", "success");
        } catch (err) {
            showToast("Cancel challenge failed: " + (err.reason || err.message), "error");
            $('#btn-cancel-challenge').prop('disabled', false).text("Cancel & Refund");
            return;
        } finally {
            $('#btn-cancel-challenge').prop('disabled', false).text("Cancel & Refund");
        }
    } else {
        showToast("Challenge link cancelled.", "info");
    }

    createdChallengeMatchId = null;
    $('#challenge-link-display').addClass('hidden-element');
    resetMatchEnvironment();
}

function checkForChallengeLink() {
    const params = new URLSearchParams(window.location.search);
    const challengeMatchId = params.get('challengeMatchId');
    if (!challengeMatchId || !/^0x[0-9a-fA-F]{64}$/.test(challengeMatchId)) return false;

    activeMatchId = challengeMatchId;
    isPaidMode = params.get('paid') === 'true';
    const stake = normalizeStake(params.get('stake')) || '0.01';
    const parsedTc = parseInt(params.get('tc'), 10);
    const tcVal = isNaN(parsedTc) ? 1 : parsedTc;
    const tcNameParam = params.get('tcName');
    const sidePref = parseInt(params.get('sidePref'), 10) || 0;

    $('#toggle-paid-mode').prop('checked', isPaidMode);
    $('#staking-ui-container').toggleClass('disabled-ui', !isPaidMode);
    $('#stake-amount-input').val(stake);
    if (tcNameParam && timeControlLimits[tcNameParam]) {
        $('#time-control-select').val(tcNameParam);
    } else {
        const idxToName = { 0: 'bullet', 1: 'blitz', 2: 'rapid', 3: 'blitz3_2', 4: 'blitz5' };
        $('#time-control-select').val(idxToName[tcVal] || 'blitz');
    }
    $('#side-pref-container input[value="' + sidePref + '"]').prop('checked', true);

    const hashAnchor = window.location.hash;
    const ephemeralPrivateKey = (hashAnchor && hashAnchor.startsWith('#')) ? hashAnchor.substring(1) : null;

    clearChallengeQueryFromUrl();

    $('#arena-app-wrapper').removeClass('hidden-element');
    $('#home-view-container').addClass('hidden-element');
    if (board === null) initChessboard();
    resetClocksToSelectedFormat();
    updateFloatingControls();

    if (isPaidMode) {
        pendingChallengeInvite = { challengeMatchId, stake, ephemeralPrivateKey };
        $('#btn-find-match').text(`ACCEPT CHALLENGE (${stake} zkLTC)`);
    } else {
        myAssignedColor = (sidePref === 0) ? 'b' : 'w';
        establishP2PConnection(challengeMatchId, false);
        $('#match-settings-box').addClass('hidden-element');
    }
    return true;
}

async function acceptPendingPaidChallenge() {
    if (!pendingChallengeInvite) return;
    const { challengeMatchId, stake, ephemeralPrivateKey } = pendingChallengeInvite;

    if (!userWalletAddress) {
        await connectWeb3Wallet();
        if (!userWalletAddress) return;
    }
    if (!ephemeralPrivateKey) {
        showToast("Invalid challenge link (missing ephemeral key).", "error");
        return;
    }
    try {
        $('#btn-find-match').prop('disabled', true).text("Accepting Challenge...");
        await getOrCreateDelegatedSession(userWalletAddress, signer);
        const localEphemeralWallet = new ethers.Wallet(ephemeralPrivateKey);
        const messageHash = ethers.utils.solidityKeccak256(["address", "bytes32"], [userWalletAddress, challengeMatchId]);
        const signature = await localEphemeralWallet.signMessage(ethers.utils.arrayify(messageHash));
        const tx = await chessContractInstance.joinChallenge(challengeMatchId, signature, {
            value: ethers.utils.parseEther(stake.toString())
        });
        appendSystemMessage("⛓️ Submitting joinChallenge transaction...", false);
        await tx.wait();
        pendingChallengeInvite = null;
        myAssignedColor = 'b';
        activeMatchId = challengeMatchId;
        clearChallengeQueryFromUrl();
        establishP2PConnection(challengeMatchId, false);
    } catch (err) {
        $('#btn-find-match').prop('disabled', false).text(`ACCEPT CHALLENGE (${stake} zkLTC)`);
        showToast("Failed to join challenge: " + (err.reason || err.message), "error");
    }
}

function connectSpectatorSocket(matchId) {
    closeP2PSocketCleanly();
    const sock = new WebSocket(WS_URL);
    p2pSocket = sock;
    sock._matchId = matchId;
    sock.onopen = function () {
        sock.send(JSON.stringify({
            type: 'JOIN_ROOM',
            matchId: matchId,
            spectate: true,
            username: myUsername,
            wallet: userWalletAddress || null,
            guestId: myGuestId
        }));
    };
    sock.onmessage = function (event) {
        try {
            handleStandardP2PMessage(JSON.parse(event.data), false);
        } catch (_) {}
    };
    sock.onclose = function () {
        if (sock._intentionalClose) return;
        if (isSpectator && activeMatchId === matchId && !gameResultSettled) {
            if (p2pReconnectTimer) clearTimeout(p2pReconnectTimer);
            p2pReconnectTimer = setTimeout(() => {
                p2pReconnectTimer = null;
                if (isSpectator && activeMatchId === matchId && !gameResultSettled) {
                    connectSpectatorSocket(matchId);
                }
            }, 1800);
        }
    };
}

function spectateMatchById(matchId) {
    if (!matchId) return;
    if (isMatchActive && !gameResultSettled && !isSpectator) {
        showToast("Finish or abort your current match before spectating.", "warn");
        return;
    }
    resetMatchEnvironment();
    activeMatchId = matchId;
    isSpectator = true;
    isMatchActive = true;
    isAnalysisMode = false;
    gameResultSettled = false;
    myAssignedColor = 'w';
    $('#home-view-container').addClass('hidden-element');
    $('#arena-app-wrapper').removeClass('hidden-element');
    if (board === null) initChessboard();
    board.orientation('white');
    reapplyBoardHighlights();
    updateFloatingControls();

    connectSpectatorSocket(matchId);
}
window.spectateMatchById = spectateMatchById;

function enterSpectatorMode() {
    isSpectator = true;
    isMatchActive = !gameResultSettled;
    isAnalysisMode = false;
    myAssignedColor = 'w';
    if (board) {
        board.orientation('white');
        reapplyBoardHighlights();
    }
    $('#spectator-banner').removeClass('hidden-element');
    $('#match-settings-box').addClass('hidden-element');
    $('#analysis-moves-panel, #analysis-controls').removeClass('hidden-element');
    $('#live-action-controls, #post-game-controls').addClass('hidden-element');

    $('#combat-chat-heading').text('👁️ Spectator Lounge (Railbird Chat)');
    $('#chat-text-input').attr('placeholder', "Railbird chat (players can't see)...");
    setChatEnabled(true);
    appendSystemMessage("👁️ Connected to live spectator feed. Railbird chat is private to spectators.", false);
}

// ============================================================================
// 12. USERNAME REGISTRY, WALLET MANAGEMENT & PULL-PAYMENT PAYOUT CLAIM
// ============================================================================
async function detectContractExtendedTimeControls(providerOrContract) {
    if (!providerOrContract) return false;
    try {
        const escrow = providerOrContract.getPendingMatches
            ? providerOrContract
            : new ethers.Contract(CONTRACT_ADDRESS, getActiveContractAbi(), providerOrContract);
        await escrow.getPendingMatches(0, 3);
        contractSupportsExtendedTc = true;
    } catch (_) {
        contractSupportsExtendedTc = false;
    }
    return contractSupportsExtendedTc;
}

async function checkClaimablePayoutBalance(silent = false) {
    if (!userWalletAddress || !chessContractInstance) {
        $('#btn-claim-payout').addClass('hidden-element');
        if (window.LitSocial && typeof window.LitSocial.setEscrowClaimableBalance === 'function') {
            window.LitSocial.setEscrowClaimableBalance(null);
        }
        return;
    }
    try {
        const claimableWei = await chessContractInstance.claimableBalances(userWalletAddress);
        if (claimableWei && claimableWei.gt(0)) {
            const formatted = parseFloat(ethers.utils.formatEther(claimableWei)).toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
            $('#btn-claim-payout').text(`💰 Claim ${formatted} zkLTC`).removeClass('hidden-element');
            if (window.LitSocial && typeof window.LitSocial.setEscrowClaimableBalance === 'function') {
                window.LitSocial.setEscrowClaimableBalance(formatted);
            }
            if (!silent) showToast(`You have ${formatted} zkLTC available to claim from escrow!`, "info");
        } else {
            $('#btn-claim-payout').addClass('hidden-element');
            if (window.LitSocial && typeof window.LitSocial.setEscrowClaimableBalance === 'function') {
                window.LitSocial.setEscrowClaimableBalance(null);
            }
        }
    } catch (_) {
        $('#btn-claim-payout').addClass('hidden-element');
    }
}

async function claimFailedPayoutOnChain() {
    if (!userWalletAddress || !chessContractInstance) return;
    try {
        $('#btn-claim-payout').prop('disabled', true).text("Claiming...");
        const tx = await chessContractInstance.claimFailedPayout();
        showToast("Withdrawing claimable balance from LitVM Escrow...", "info");
        await tx.wait();
        showToast("Escrow balance claimed to your wallet!", "success");
        await checkClaimablePayoutBalance();
    } catch (err) {
        showToast("Claim failed: " + (err.reason || err.message), "error");
    } finally {
        $('#btn-claim-payout').prop('disabled', false);
    }
}

async function fetchAndSetUsername() {
    if (!userWalletAddress || !web3Provider) return;
    const registry = new ethers.Contract(USERNAME_REGISTRY_ADDRESS, USERNAME_REGISTRY_ABI, web3Provider);
    try {
        const onChainName = await registry.getUsername(userWalletAddress);
        if (onChainName && onChainName.trim().length > 0) {
            myUsername = onChainName.trim();
            updateProfileRatingsDisplay();
            return;
        }
    } catch (e) {
        console.warn("Username lookup warning:", e);
    }
    $('#username-modal').removeClass('hidden-element');
}

function setupUsernameModalHandlers() {
    $('#btn-username-skip').click(function () {
        $('#username-modal').addClass('hidden-element');
        myUsername = userWalletAddress ? ("Anon_" + userWalletAddress.slice(-4)) : guestIdentity.guestName;
        updateProfileRatingsDisplay();
    });

    $('#btn-username-submit').click(async function () {
        let newName = $('#username-modal-input').val().trim().toLowerCase();
        if (!newName || newName.length > 20) {
            showToast("Enter a valid username (1–20 characters).", "warn");
            return;
        }
        try {
            $(this).prop('disabled', true).text("Signing...");
            const registryWrite = new ethers.Contract(USERNAME_REGISTRY_ADDRESS, USERNAME_REGISTRY_ABI, signer);
            const tx = await registryWrite.registerUsername(newName);
            showToast("Registering username on LitVM...", "info");
            await tx.wait();
            myUsername = newName;
            updateProfileRatingsDisplay();
            $('#username-modal').addClass('hidden-element');
            showToast(`Identity "${myUsername}" registered on-chain!`, "success");
            if (window.LitSocial && typeof window.LitSocial.onUsernameRegistered === 'function') {
                window.LitSocial.onUsernameRegistered();
            }
        } catch (err) {
            showToast("Registration failed or cancelled. Using Anon handle.", "warn");
            myUsername = "Anon_" + userWalletAddress.slice(-4);
            updateProfileRatingsDisplay();
            $('#username-modal').addClass('hidden-element');
        } finally {
            $(this).prop('disabled', false).text("Register On-Chain");
        }
    });
}

// Universal EIP-6963 Multi-Wallet Discovery (MetaMask, Rabby, OKX, Trust, Coinbase, Phantom, Bitget, Rainbow, Brave, etc.)
const discoveredEip6963Wallets = new Map();
const SELECTED_WALLET_RDNS_KEY = 'litchess_selected_wallet_rdns';
var activeInjectedProvider = null;

function initEip6963WalletDiscovery() {
    if (typeof window === 'undefined' || window._litchessEip6963Bound) return;
    window._litchessEip6963Bound = true;
    window.addEventListener('eip6963:announceProvider', (event) => {
        const detail = event && event.detail;
        if (!detail || !detail.provider || !detail.info) return;
        const key = detail.info.rdns || detail.info.uuid || detail.info.name;
        if (key) {
            discoveredEip6963Wallets.set(key, detail);
        }
    });
    try {
        window.dispatchEvent(new Event('eip6963:requestProvider'));
    } catch (_) {}
}
initEip6963WalletDiscovery();

function getAvailableEvmWallets() {
    try { window.dispatchEvent(new Event('eip6963:requestProvider')); } catch (_) {}
    const list = [];
    const seenProviders = new Set();

    discoveredEip6963Wallets.forEach((detail) => {
        if (detail && detail.provider && !seenProviders.has(detail.provider)) {
            seenProviders.add(detail.provider);
            list.push({
                id: detail.info.rdns || detail.info.uuid || detail.info.name,
                name: detail.info.name || 'Web3 Wallet',
                icon: detail.info.icon || '',
                provider: detail.provider
            });
        }
    });

    // Standard EIP-1193 multi-provider array fallback (e.g., Coinbase + MetaMask legacy injection)
    if (typeof window !== 'undefined' && window.ethereum) {
        if (Array.isArray(window.ethereum.providers) && window.ethereum.providers.length > 0) {
            window.ethereum.providers.forEach((p, idx) => {
                if (p && !seenProviders.has(p)) {
                    seenProviders.add(p);
                    let guessedName = 'EVM Wallet';
                    if (p.isMetaMask) guessedName = 'MetaMask';
                    else if (p.isCoinbaseWallet) guessedName = 'Coinbase Wallet';
                    else if (p.isRabby) guessedName = 'Rabby Wallet';
                    else if (p.isTrust || p.isTrustWallet) guessedName = 'Trust Wallet';
                    else if (p.isOKExWallet || p.isOkxWallet) guessedName = 'OKX Wallet';
                    else if (p.isBitKeep || p.isBitget) guessedName = 'Bitget Wallet';
                    else if (p.isPhantom) guessedName = 'Phantom';
                    else if (p.isBraveWallet) guessedName = 'Brave Wallet';
                    list.push({ id: `injected_${idx}_${guessedName.toLowerCase()}`, name: guessedName, icon: '', provider: p });
                }
            });
        } else if (!seenProviders.has(window.ethereum)) {
            seenProviders.add(window.ethereum);
            list.push({ id: 'window_ethereum', name: 'Browser Web3 Wallet', icon: '', provider: window.ethereum });
        }
    }

    // Legacy mobile in-app browser fallback if window.ethereum wasn't injected
    if (list.length === 0 && typeof window !== 'undefined') {
        const legacyCandidates = [
            { id: 'okxwallet', name: 'OKX Wallet', provider: window.okxwallet },
            { id: 'trustwallet', name: 'Trust Wallet', provider: window.trustwallet },
            { id: 'phantom_eth', name: 'Phantom', provider: window.phantom && window.phantom.ethereum },
            { id: 'bitget_eth', name: 'Bitget Wallet', provider: window.bitkeep && window.bitkeep.ethereum }
        ];
        legacyCandidates.forEach((c) => {
            if (c.provider && typeof c.provider.request === 'function' && !seenProviders.has(c.provider)) {
                seenProviders.add(c.provider);
                list.push({ id: c.id, name: c.name, icon: '', provider: c.provider });
            }
        });
    }
    return list;
}

function getInjectedEthereumProvider() {
    if (activeInjectedProvider) return activeInjectedProvider;
    const wallets = getAvailableEvmWallets();
    if (wallets.length === 0) return null;
    try {
        const savedId = sessionStorage.getItem(SELECTED_WALLET_RDNS_KEY);
        if (savedId) {
            const matched = wallets.find(w => w.id === savedId);
            if (matched) return matched.provider;
        }
    } catch (_) {}
    return wallets[0].provider;
}

function bindProviderLifecycleListeners(ethProvider) {
    if (!ethProvider || typeof ethProvider.on !== 'function' || ethProvider._litchessListenersBound) return;
    ethProvider._litchessListenersBound = true;
    ethProvider.on('accountsChanged', () => location.reload());
    ethProvider.on('chainChanged', () => location.reload());
}

function promptWalletPickerModal(wallets) {
    return new Promise((resolve) => {
        $('#lit-wallet-picker-modal').remove();
        const modal = $(`
            <div id="lit-wallet-picker-modal" class="promotion-backdrop" style="z-index: 9999;">
                <div class="promotion-card" style="max-width: 360px; width: 92%; text-align: left;">
                    <div class="promotion-title" style="margin-bottom: 12px; text-align: center;">Select Web3 Wallet</div>
                    <div id="lit-wallet-picker-list" style="display: flex; flex-direction: column; gap: 8px; margin-bottom: 12px;"></div>
                    <button type="button" id="lit-wallet-picker-cancel" class="btn-secondary promo-cancel-btn" style="width: 100%;">Cancel</button>
                </div>
            </div>
        `);

        const listEl = modal.find('#lit-wallet-picker-list');
        wallets.forEach((w) => {
            const iconHtml = w.icon
                ? `<img src="${sanitizeHTML(w.icon)}" alt="" style="width:24px;height:24px;border-radius:6px;object-fit:contain;" />`
                : `<span style="font-size:18px;">🔗</span>`;
            const btn = $(`
                <button type="button" class="btn-secondary" style="display:flex;align-items:center;gap:10px;width:100%;padding:10px 12px;justify-content:flex-start;font-weight:600;">
                    ${iconHtml}
                    <span>${sanitizeHTML(w.name)}</span>
                </button>
            `);
            btn.click(() => {
                modal.remove();
                resolve(w);
            });
            listEl.append(btn);
        });

        modal.find('#lit-wallet-picker-cancel').click(() => { modal.remove(); resolve(null); });
        modal.click(function (e) { if (e.target === this) { modal.remove(); resolve(null); } });
        $('body').append(modal);
    });
}

const LITEFORGE_NETWORK_PARAMS = {
    chainName: 'LitVM LiteForge Testnet',
    nativeCurrency: { name: 'zkLTC', symbol: 'zkLTC', decimals: 18 },
    rpcUrls: ['https://rpc.testnet.liteforge.zeeve.net'],
    blockExplorerUrls: ['https://explorer.testnet.liteforge.zeeve.net']
};

function isUserRejectedWalletError(err) {
    if (!err) return false;
    const code = Number(err.code ?? err?.data?.originalError?.code ?? err?.cause?.code);
    if (code === 4001) return true;
    const msg = String(err.message || err.reason || '').toLowerCase();
    return msg.includes('user rejected') || msg.includes('user denied') || msg.includes('rejected the request');
}

async function ensureLiteforgeNetwork(ethProvider) {
    if (!ethProvider || typeof ethProvider.request !== 'function') return false;
    const expectedChainDec = Number(ACTIVE_CHAIN_ID || 4441);
    const expectedChainHex = '0x' + expectedChainDec.toString(16);

    try {
        const rawChainId = await ethProvider.request({ method: 'eth_chainId' });
        const currentChainDec = typeof rawChainId === 'string' && rawChainId.startsWith('0x')
            ? parseInt(rawChainId, 16)
            : Number(rawChainId);
        if (currentChainDec === expectedChainDec) return true;
    } catch (_) {}

    try {
        await ethProvider.request({
            method: 'wallet_switchEthereumChain',
            params: [{ chainId: expectedChainHex }]
        });
        return true;
    } catch (switchError) {
        if (isUserRejectedWalletError(switchError)) {
            showToast("Please switch to LitVM LiteForge Testnet (Chain ID 4441) to play staked matches.", "warn", 5000);
            return false;
        }
        // Standard fallback across all EVM wallets (MetaMask, Rabby, OKX, Trust, Coinbase, Phantom, Bitget)
        try {
            await ethProvider.request({
                method: 'wallet_addEthereumChain',
                params: [{
                    chainId: expectedChainHex,
                    ...LITEFORGE_NETWORK_PARAMS
                }]
            });
            try {
                await ethProvider.request({
                    method: 'wallet_switchEthereumChain',
                    params: [{ chainId: expectedChainHex }]
                });
            } catch (_) {}
            return true;
        } catch (addError) {
            if (isUserRejectedWalletError(addError)) {
                showToast("Network addition cancelled. Add LitVM LiteForge (Chain ID 4441) in your wallet to continue.", "warn", 5500);
            } else {
                showToast("Could not auto-add LitVM LiteForge. Add RPC https://rpc.testnet.liteforge.zeeve.net (Chain ID 4441) manually.", "warn", 6500);
            }
            return false;
        }
    }
}

async function autoReconnectWallet() {
    const wallets = getAvailableEvmWallets();
    if (wallets.length === 0) return;

    // Prefer the previously chosen wallet, otherwise check all discovered wallets for an already-authorized account
    let orderedWallets = wallets.slice();
    try {
        const savedId = sessionStorage.getItem(SELECTED_WALLET_RDNS_KEY);
        if (savedId) {
            orderedWallets.sort((a, b) => (a.id === savedId ? -1 : b.id === savedId ? 1 : 0));
        }
    } catch (_) {}

    for (const w of orderedWallets) {
        try {
            const accounts = await w.provider.request({ method: 'eth_accounts' });
            if (accounts && accounts.length > 0) {
                activeInjectedProvider = w.provider;
                try { sessionStorage.setItem(SELECTED_WALLET_RDNS_KEY, w.id); } catch (_) {}
                bindProviderLifecycleListeners(w.provider);

                const rawChainId = await w.provider.request({ method: 'eth_chainId' }).catch(() => null);
                const currentChainDec = rawChainId
                    ? (typeof rawChainId === 'string' && rawChainId.startsWith('0x') ? parseInt(rawChainId, 16) : Number(rawChainId))
                    : null;
                if (currentChainDec !== null && currentChainDec !== Number(ACTIVE_CHAIN_ID || 4441)) {
                    await ensureLiteforgeNetwork(w.provider);
                }

                userWalletAddress = accounts[0].toLowerCase();
                const provider = new ethers.providers.Web3Provider(w.provider, 'any');
                signer = provider.getSigner();
                web3Provider = provider;
                chessContractInstance = new ethers.Contract(CONTRACT_ADDRESS, getActiveContractAbi(), signer);

                const truncated = userWalletAddress.slice(0, 6) + "..." + userWalletAddress.slice(-4);
                $('#wallet-address').text(truncated);
                $('#btn-connect-wallet-landing').text(`❌ DISCONNECT (${truncated})`).addClass('btn-wallet-disconnect');
                $('#btn-connect-wallet-arena').text('Disconnect').addClass('btn-wallet-disconnect');

                if (window.LitSocial && typeof window.LitSocial.onWalletChanged === 'function') {
                    window.LitSocial.onWalletChanged(userWalletAddress);
                }

                await detectContractExtendedTimeControls(chessContractInstance);
                await refreshVaultStatus();
                await fetchAndSetUsername();
                await checkClaimablePayoutBalance();
                setupGlobalMatchListener();
                return;
            }
        } catch (_) {}
    }
}

async function connectWeb3Wallet() {
    const wallets = getAvailableEvmWallets();
    if (wallets.length === 0) {
        showToast("No Web3 EVM wallet detected. Open in a Web3 wallet browser or install a wallet extension.", "error");
        return;
    }

    let chosen = wallets[0];
    if (wallets.length > 1) {
        chosen = await promptWalletPickerModal(wallets);
        if (!chosen) return;
    }

    const ethProvider = chosen.provider;
    try {
        // 1. Always authorize account access FIRST (standard EIP-1193 order required across mobile & desktop wallets)
        const accounts = await ethProvider.request({ method: 'eth_requestAccounts' });
        if (!accounts || accounts.length === 0) throw new Error("No accounts authorized");

        // 2. Prompt to switch to or add LitVM LiteForge Testnet (Chain ID 4441)
        const onLiteforge = await ensureLiteforgeNetwork(ethProvider);
        if (!onLiteforge) return;

        activeInjectedProvider = ethProvider;
        try { sessionStorage.setItem(SELECTED_WALLET_RDNS_KEY, chosen.id); } catch (_) {}
        bindProviderLifecycleListeners(ethProvider);

        userWalletAddress = accounts[0].toLowerCase();

        const provider = new ethers.providers.Web3Provider(ethProvider, 'any');
        signer = provider.getSigner();
        web3Provider = provider;
        chessContractInstance = new ethers.Contract(CONTRACT_ADDRESS, getActiveContractAbi(), signer);

        // Do NOT auto-trigger a wallet signature popup on connect — request EIP-4361 (SIWE)
        // sign-in only when the user explicitly signs in, starts a match, or takes a social action.
        const truncated = userWalletAddress.slice(0, 6) + "..." + userWalletAddress.slice(-4);
        $('#wallet-address').text(truncated);
        $('#btn-connect-wallet-landing').text(`❌ DISCONNECT (${truncated})`).addClass('btn-wallet-disconnect');
        $('#btn-connect-wallet-arena').text('Disconnect').addClass('btn-wallet-disconnect');
        $('#btn-find-match').prop('disabled', false);

        showToast(`Connected via ${chosen.name}: ${truncated}`, "success");
        if (window.LitSocial && typeof window.LitSocial.onWalletChanged === 'function') {
            window.LitSocial.onWalletChanged(userWalletAddress);
        }

        await detectContractExtendedTimeControls(chessContractInstance);
        await refreshVaultStatus();
        await fetchAndSetUsername();
        await checkClaimablePayoutBalance();
        setupGlobalMatchListener();
    } catch (err) {
        showToast("Wallet connection cancelled or failed.", "error");
    }
}

function disconnectWeb3Wallet() {
    if (userWalletAddress) {
        try { sessionStorage.removeItem(SESSION_DELEGATE_PREFIX + userWalletAddress.toLowerCase()); } catch (_) {}
        clearLocalVaultDelegateWallet(userWalletAddress);
    }
    try { sessionStorage.removeItem(SELECTED_WALLET_RDNS_KEY); } catch (_) {}
    activeInjectedProvider = null;
    userWalletAddress = null;
    signer = null;
    web3Provider = null;
    chessContractInstance = null;
    authSignature = null;
    cachedVaultBalanceEth = 0;
    cachedVaultSession = null;
    myUsername = guestIdentity.guestName;
    updateProfileRatingsDisplay();
    updateVaultAvailabilityUI();
    $('#wallet-address').text('Not Connected');
    $('#btn-claim-payout').addClass('hidden-element');
    $('#btn-connect-wallet-landing').text('🔗 CONNECT WALLET').removeClass('btn-wallet-disconnect');
    $('#btn-connect-wallet-arena').text('Connect').removeClass('btn-wallet-disconnect');
    if (window.LitSocial && typeof window.LitSocial.onWalletChanged === 'function') {
        window.LitSocial.onWalletChanged(null);
    }
    showToast("Wallet disconnected and session keys cleared.", "info");
}

// ============================================================================
// 13. MATCHMAKING: INSTANT SESSION VAULT, ESCROW QUEUE, FREE & TOURNAMENTS
// ============================================================================
function connectToMatchedRoom(matchId, white, black, fromVault = false) {
    if (!matchId || !userWalletAddress) return false;
    if (completedMatches.has(matchId)) return false;

    const safeWhite = (white || "").toLowerCase();
    const safeBlack = (black || "").toLowerCase();
    const safeUser = userWalletAddress.toLowerCase();

    if (safeWhite !== safeUser && safeBlack !== safeUser) return false;

    if (
        activeMatchId === matchId &&
        p2pSocket &&
        (p2pSocket.readyState === WebSocket.OPEN || p2pSocket.readyState === WebSocket.CONNECTING)
    ) {
        return true;
    }

    myAssignedColor = (safeWhite === safeUser) ? 'w' : 'b';
    opponentWallet = (safeWhite === safeUser) ? safeBlack : safeWhite;
    isInQueue = false;
    isQueuedInVault = false;
    activeMatchId = matchId;
    isPaidMode = true;
    isVaultMatch = !!fromVault;
    cubeMultiplier = 1;
    cubeOwner = null;
    isSpectator = false;
    isReplayMode = false;

    clearAllTimers();
    $('#btn-cancel-queue').addClass('hidden-element');
    $('#btn-find-match').removeClass('hidden-element').prop('disabled', true).text("Match in Progress");

    establishP2PConnection(activeMatchId, false);
    saveGameState();
    showToast(`Match started! You are playing as ${myAssignedColor === 'w' ? 'WHITE' : 'BLACK'}.`, "success");
    return true;
}

function setupGlobalMatchListener() {
    if (globalMatchStartedListener || !web3Provider) return;
    const escrow = new ethers.Contract(CONTRACT_ADDRESS, getActiveContractAbi(), web3Provider);

    globalMatchStartedListener = (matchId, white, black) => {
        connectToMatchedRoom(matchId, white, black, false);
    };

    try {
        escrow.on("MatchStarted(bytes32,address,address)", globalMatchStartedListener);
    } catch (_) {}
    try {
        escrow.on("MatchStarted(bytes32,address,address,uint256,uint256,bool)", (matchId, white, black, _ww, _wb, fromVault) => {
            connectToMatchedRoom(matchId, white, black, !!fromVault);
        });
    } catch (_) {}
}

function startQueuePolling() {
    if (queuePollingInterval) clearInterval(queuePollingInterval);
    if (!web3Provider) return;
    const escrow = new ethers.Contract(CONTRACT_ADDRESS, getActiveContractAbi(), web3Provider);

    queuePollingInterval = setInterval(async () => {
        if (!isInQueue || isQueuedInVault || activeMatchId || !userWalletAddress) {
            clearInterval(queuePollingInterval);
            return;
        }
        try {
            const currentStake = queuedStake || parseFloat($('#stake-amount-input').val()) || 0.01;
            const currentTc = (queuedTc !== undefined && queuedTc !== null) ? queuedTc : getTimeControlValue();

            const pendingMatches = await escrow.getPendingMatches(ethers.utils.parseEther(currentStake.toString()), currentTc);
            if (!isInQueue || activeMatchId) return;

            const safeUser = userWalletAddress.toLowerCase();
            const stillInQueue = pendingMatches.some(p => (p.player || "").toLowerCase() === safeUser);

            if (!stillInQueue) {
                const currentBlock = await web3Provider.getBlockNumber();
                const fromBlock = Math.max(0, currentBlock - 40);
                const filter = escrow.filters.MatchStarted();
                const events = await escrow.queryFilter(filter, fromBlock, currentBlock);

                if (!isInQueue || activeMatchId) return;

                for (let e of events) {
                    const args = e.args || {};
                    const matchId = args.matchId || args[0];
                    const white = args.white || args[1];
                    const black = args.black || args[2];
                    if (connectToMatchedRoom(matchId, white, black, !!args.fromVault)) return;
                }
            }
        } catch (_) {}
    }, 3500);
}

// Instant Zero-Popup Session Vault Matchmaking (V2)
async function initiateVaultMatchmaking(stake, timeControlName, sidePref) {
    if (!userWalletAddress || !signer) {
        showToast("Connect your Web3 wallet first.", "warn");
        return;
    }
    stake = normalizeStake(stake);
    if (!stake) { showToast("Invalid wager amount.", "error"); return; }

    await refreshVaultStatus();
    if (!contractSupportsV2Vault) {
        showToast("Session Vault requires LitChessEscrowV2 deployment.", "warn");
        return;
    }
    if (cachedVaultBalanceEth < Number(stake)) {
        showToast(`Deposit at least ${stake} zkLTC into your Session Vault first.`, "warn");
        openVaultModal();
        return;
    }
    if (!isLocalVaultKeyActiveOnChain()) {
        showToast("Authorize your 24h Zero-Popup Vault Session Key first.", "warn");
        openVaultModal();
        return;
    }

    const asymmetricOdds = $('#toggle-elo-odds').is(':checked');
    isPaidMode = true;
    isInQueue = true;
    isQueuedInVault = true;
    queuedStake = stake;

    $('#btn-find-match').addClass('hidden-element');
    $('#btn-cancel-queue').removeClass('hidden-element').text("Cancel Instant Vault Queue");
    appendSystemMessage(`⚡ Joining Instant Session Vault queue (${stake} zkLTC${asymmetricOdds ? ', Elo Odds ON' : ''})...`, false);

    closeP2PSocketCleanly();
    p2pSocket = new WebSocket(WS_URL);
    attachP2PAutoReconnect(p2pSocket);

    let vaultQueueSent = false;
    const sendVaultQueue = () => {
        if (vaultQueueSent || !p2pSocket || p2pSocket.readyState !== WebSocket.OPEN) return;
        vaultQueueSent = true;
        p2pSocket.send(JSON.stringify({
            type: 'QUEUE_VAULT_MATCH',
            stake,
            timeControl: timeControlName,
            sidePref,
            asymmetricOdds
        }));
    };

    p2pSocket.onmessage = async function (event) {
        try {
            const data = JSON.parse(event.data);
            if (data.type === 'SOCIAL_HELLO' && !vaultQueueSent) {
                const ok = await authenticateSocketForRatedIdentity(p2pSocket, data.nonce);
                if (!ok) {
                    showToast("Wallet session authentication required.", "error");
                    forceResetQueueUI();
                }
                return;
            }
            if (data.type === 'SOCIAL_AUTH_OK' && !vaultQueueSent) {
                sendVaultQueue();
                return;
            }
            if (data.type === 'QUEUED_VAULT_MATCH') {
                showToast(`⚡ Queued in Instant Vault (${data.stake} zkLTC) — zero popups!`, "info", 3000);
                return;
            }
            if (data.type === 'VAULT_MATCH_SIGN_REQUEST') {
                appendSystemMessage("🔐 Opponent matched! Co-signing EIP-712 Vault Agreement silently...", false);
                try {
                    const sig = await signEip712WithVaultOrWallet(data.domain, data.types, data.value);
                    if (p2pSocket && p2pSocket.readyState === WebSocket.OPEN) {
                        p2pSocket.send(JSON.stringify({
                            type: 'VAULT_MATCH_SIG',
                            matchId: data.matchId,
                            signature: sig
                        }));
                    }
                } catch (err) {
                    showToast("Vault agreement signing failed: " + err.message, "error");
                    forceResetQueueUI();
                }
                return;
            }
            if (data.type === 'VAULT_MATCH_STARTED') {
                isInQueue = false;
                isQueuedInVault = false;
                isPaidMode = true;
                isVaultMatch = true;
                cubeMultiplier = Number(data.cubeMultiplier || 1);
                cubeOwner = null;
                myAssignedColor = data.color || 'w';
                activeMatchId = data.matchId;
                p2pSocket._matchId = activeMatchId;
                opponentWallet = data.opponentWallet || null;
                opponentUsername = data.opponentName || 'Opponent';

                if (data.timeControl && timeControlLimits[data.timeControl]) {
                    $('#time-control-select').val(data.timeControl);
                    resetClocksToSelectedFormat();
                }
                $('#btn-cancel-queue').addClass('hidden-element');
                $('#btn-find-match').removeClass('hidden-element').prop('disabled', true).text("Match in Progress");

                const oddsNote = (data.wagerWhiteEth !== data.wagerBlackEth)
                    ? ` (Elo Odds: White ${data.wagerWhiteEth} vs Black ${data.wagerBlackEth} zkLTC)`
                    : ` (${data.wagerWhiteEth} zkLTC)`;
                showToast(`⚡ Instant Vault Match live${oddsNote}!`, "success");
                refreshVaultStatus();

                p2pSocket.send(JSON.stringify({
                    type: 'JOIN_ROOM',
                    matchId: activeMatchId,
                    color: myAssignedColor,
                    isPaidMode: true,
                    wallet: userWalletAddress,
                    guestId: myGuestId,
                    timeControlVal: getTimeControlValue(),
                    timeControlName: data.timeControl || timeControlName,
                    username: myUsername
                }));
                return;
            }
            handleStandardP2PMessage(data);
        } catch (_) {}
    };

    p2pSocket.onerror = function () {
        showToast("Vault matchmaking socket error.", "error");
        forceResetQueueUI();
    };
}

async function initiateChainMatchmaking(stake, tcValue, sidePref) {
    if (!signer || !userWalletAddress) {
        showToast("Connect your Web3 wallet first.", "warn");
        return;
    }

    const selectedTcName = $('#time-control-select').val() || 'blitz';
    if (!contractSupportsExtendedTc && (selectedTcName === 'blitz3_2' || selectedTcName === 'blitz5')) {
        showToast("Staked public queue on V1 supports 1+0 Bullet, 3+0 Blitz, and 10+0 Rapid. Deploy V2 or select 3+0 Blitz.", "warn", 5500);
        return;
    }

    stake = normalizeStake(stake);
    if (!stake) { showToast("Invalid wager amount.", "error"); return; }

    $('#btn-find-match').prop('disabled', true).text("Confirming in Wallet...");
    setupGlobalMatchListener();

    try {
        await getOrCreateDelegatedSession(userWalletAddress, signer);

        const escrow = new ethers.Contract(CONTRACT_ADDRESS, getActiveContractAbi(), signer);
        const stakeWei = ethers.utils.parseEther(stake.toString());

        const tx = await escrow.queueForMatch(stakeWei, tcValue, sidePref, { value: stakeWei });
        appendSystemMessage("⛓️ Escrow transaction submitted. Waiting for confirmation...", false);
        const receipt = await tx.wait();

        if (activeMatchId) return;

        let matchEvent = receipt.events?.find(e => e.event === 'MatchStarted');
        if (!matchEvent && receipt.logs) {
            for (let log of receipt.logs) {
                try {
                    const parsed = escrow.interface.parseLog(log);
                    if (parsed && parsed.name === 'MatchStarted') { matchEvent = parsed; break; }
                } catch (_) {}
            }
        }

        if (matchEvent) {
            const args = matchEvent.args || {};
            connectToMatchedRoom(args.matchId || args[0], args.white || args[1], args.black || args[2], !!args.fromVault);
            return;
        }

        appendSystemMessage("⏳ Queued on-chain. Searching for opponent...", false);
        queuedStake = stake;
        queuedTc = tcValue;
        isInQueue = true;
        isQueuedInVault = false;
        isPaidMode = true;
        $('#btn-find-match').addClass('hidden-element');
        $('#btn-cancel-queue').removeClass('hidden-element').text("Cancel Queue & Refund");
        saveGameState();
        startQueuePolling();

        if (queueTimeout) clearTimeout(queueTimeout);
        queueTimeout = setTimeout(async () => {
            if (isInQueue && !activeMatchId) {
                showToast("Queue timeout reached. Refunding stake...", "warn");
                await cancelQueue(true);
            }
        }, QUEUE_TIMEOUT_SECONDS * 1000);
    } catch (err) {
        let msg = err.reason || err.message || "Transaction rejected";
        showToast("Queue Error: " + msg, "error");
        forceResetQueueUI();
    }
}

function attachP2PAutoReconnect(sockRef) {
    sockRef.onclose = function () {
        if (sockRef._intentionalClose) return;
        if (activeMatchId && isMatchActive && !gameResultSettled && !isReplayMode && !isSpectator) {
            if (p2pReconnectTimer) clearTimeout(p2pReconnectTimer);
            p2pReconnectTimer = setTimeout(() => {
                p2pReconnectTimer = null;
                if (activeMatchId && isMatchActive && !gameResultSettled) {
                    establishP2PConnection(activeMatchId, true, true);
                }
            }, 1500);
        }
    };
}

async function authenticateSocketForRatedIdentity(sockRef, nonce) {
    if (!sockRef || sockRef.readyState !== WebSocket.OPEN || !userWalletAddress || !nonce) return false;
    const cleanWallet = userWalletAddress.toLowerCase();
    const expectedMsg = `LITCHESS_SOCIAL_${cleanWallet}_${nonce}`;
    const delegateBundle = getCachedDelegatedSession(cleanWallet) || (signer ? await getOrCreateDelegatedSession(cleanWallet, signer) : null);
    if (delegateBundle && delegateBundle.delegateWallet) {
        const sig = await delegateBundle.delegateWallet.signMessage(expectedMsg);
        sockRef.send(JSON.stringify({
            type: 'AUTH_SOCIAL',
            wallet: cleanWallet,
            signature: sig,
            delegateAddress: delegateBundle.delegateAddress,
            delegateSignature: delegateBundle.delegateSignature,
            delegateExpiresAt: delegateBundle.delegateExpiresAt,
            delegateMessage: delegateBundle.delegateMessage
        }));
        return true;
    }
    return false;
}

function initiateFreeMatchmaking(overrideSidePref = null) {
    isPaidMode = false;
    isVaultMatch = false;
    isInQueue = true;
    isQueuedInVault = false;
    const prefToUse = (overrideSidePref !== null && overrideSidePref !== undefined) ? overrideSidePref : getSidePreferenceValue();
    const selectedTc = $('#time-control-select').val() || 'blitz';
    $('#btn-find-match').addClass('hidden-element');
    $('#btn-cancel-queue').removeClass('hidden-element').text("Cancel Queue");
    appendSystemMessage("🔍 Searching for an opponent in Free Mode pool...", false);

    closeP2PSocketCleanly();
    p2pSocket = new WebSocket(WS_URL);
    attachP2PAutoReconnect(p2pSocket);

    let queuedSent = false;
    const sendFreeQueue = () => {
        if (queuedSent || !p2pSocket || p2pSocket.readyState !== WebSocket.OPEN) return;
        queuedSent = true;
        p2pSocket.send(JSON.stringify({
            type: 'QUEUE_FREE_MATCH',
            wallet: userWalletAddress || null,
            guestId: myGuestId,
            username: myUsername,
            timeControl: selectedTc,
            sidePref: prefToUse
        }));
    };

    p2pSocket.onopen = function () { if (!userWalletAddress) sendFreeQueue(); };

    p2pSocket.onmessage = async function (event) {
        try {
            const data = JSON.parse(event.data);
            if (data.type === 'SOCIAL_HELLO' && userWalletAddress && !queuedSent) {
                const ok = await authenticateSocketForRatedIdentity(p2pSocket, data.nonce);
                if (!ok) sendFreeQueue();
                return;
            }
            if (data.type === 'SOCIAL_AUTH_OK' && !queuedSent) { sendFreeQueue(); return; }
            if (data.type === 'QUEUED_FREE_MATCH') {
                if (!userWalletAddress && data.username) { myUsername = data.username; updateProfileRatingsDisplay(); }
                showToast("Joined Free Match queue. Waiting for opponent...", "info", 2500);
                return;
            }
            if (data.type === 'FREE_MATCH_FOUND') {
                isInQueue = false;
                myAssignedColor = data.color;
                isMatchActive = true;
                activeMatchId = data.matchId;
                p2pSocket._matchId = activeMatchId;
                isAuthenticated = true;

                if (data.timeControl && timeControlLimits[data.timeControl]) {
                    $('#time-control-select').val(data.timeControl);
                    resetClocksToSelectedFormat();
                }
                if (!userWalletAddress && data.myName) myUsername = data.myName;
                if (data.opponentName) opponentUsername = data.opponentName;
                updateProfileRatingsDisplay();

                $('#btn-cancel-queue').addClass('hidden-element');
                $('#btn-find-match').removeClass('hidden-element').prop('disabled', true).text("Match in Progress");

                board.orientation(myAssignedColor === 'w' ? 'white' : 'black');
                reapplyBoardHighlights();

                p2pSocket.send(JSON.stringify({
                    type: 'JOIN_ROOM',
                    matchId: activeMatchId,
                    color: myAssignedColor,
                    isPaidMode: false,
                    timeControlName: data.timeControl || selectedTc,
                    wallet: userWalletAddress || null,
                    guestId: myGuestId,
                    username: myUsername
                }));
                return;
            }
            handleStandardP2PMessage(data);
        } catch (_) {}
    };

    p2pSocket.onerror = function () {
        showToast("Error connecting to matchmaking server.", "error");
        forceResetQueueUI();
    };
}

async function initiateTournamentJoin() {
    const rawId = $('#tourney-id-input').val().trim() || 'litforge-main-arena';
    const stake = normalizeStake($('#stake-amount-input').val() || 0.01) || '0.01';
    const selectedTc = $('#time-control-select').val() || 'blitz';

    if (isPaidMode) {
        if (!userWalletAddress || !signer) {
            showToast("Connect your Web3 wallet first to enter a staked tournament.", "warn");
            return;
        }
        try {
            $('#btn-find-match').prop('disabled', true).text("Joining On-Chain Tourney...");
            await getOrCreateDelegatedSession(userWalletAddress, signer);
            const escrow = new ethers.Contract(CONTRACT_ADDRESS, getActiveContractAbi(), signer);
            const tourneyBytes32 = ethers.utils.id(rawId);
            const info = await escrow.tournaments(tourneyBytes32);
            const alreadyParticipant = await escrow.tournamentParticipants(tourneyBytes32, userWalletAddress);
            const feeWei = ethers.utils.parseEther(stake);

            if (!alreadyParticipant) {
                if (!info.isActive) {
                    showToast("Initializing new Tournament on LitVM...", "info");
                    const createTx = await escrow.createTournament(tourneyBytes32, feeWei);
                    await createTx.wait();
                }
                const joinTx = await escrow.joinTournament(tourneyBytes32, { value: info.isActive ? info.entryFee : feeWei });
                await joinTx.wait();
                showToast("On-chain tournament entry confirmed!", "success");
            } else {
                showToast("On-chain tournament deposit already verified!", "info");
            }
        } catch (err) {
            showToast("On-chain tournament entry failed: " + (err.reason || err.message || ""), "error");
            $('#btn-find-match').prop('disabled', false).text("JOIN TOURNAMENT");
            return;
        } finally {
            $('#btn-find-match').prop('disabled', false).text("JOIN TOURNAMENT");
        }
    }

    $('#tourney-standings-box').removeClass('hidden-element');
    const tourneyPayload = JSON.stringify({
        type: 'CREATE_OR_JOIN_TOURNEY',
        tourneyId: rawId,
        wallet: userWalletAddress || null,
        guestId: myGuestId,
        username: myUsername,
        entryFee: stake,
        timeControl: selectedTc,
        isPaid: isPaidMode
    });

    closeP2PSocketCleanly();
    p2pSocket = new WebSocket(WS_URL);
    attachP2PAutoReconnect(p2pSocket);

    let tourneyJoinSent = false;
    const sendTourneyJoin = () => {
        if (tourneyJoinSent || !p2pSocket || p2pSocket.readyState !== WebSocket.OPEN) return;
        tourneyJoinSent = true;
        p2pSocket.send(tourneyPayload);
    };

    p2pSocket.onopen = () => { if (!userWalletAddress) sendTourneyJoin(); };

    p2pSocket.onmessage = async (ev) => {
        const d = JSON.parse(ev.data);
        if (d.type === 'SOCIAL_HELLO' && userWalletAddress && !tourneyJoinSent) {
            const ok = await authenticateSocketForRatedIdentity(p2pSocket, d.nonce);
            if (!ok) sendTourneyJoin();
            return;
        }
        if (d.type === 'SOCIAL_AUTH_OK' && !tourneyJoinSent) { sendTourneyJoin(); return; }
        if (d.type === 'FREE_MATCH_FOUND') {
            myAssignedColor = d.color;
            isMatchActive = true;
            activeMatchId = d.matchId;
            p2pSocket._matchId = activeMatchId;
            isAuthenticated = true;
            if (d.timeControl && timeControlLimits[d.timeControl]) {
                $('#time-control-select').val(d.timeControl);
                resetClocksToSelectedFormat();
            }
            if (!userWalletAddress && d.myName) myUsername = d.myName;
            if (d.opponentName) opponentUsername = d.opponentName;
            updateProfileRatingsDisplay();
            board.orientation(myAssignedColor === 'w' ? 'white' : 'black');
            reapplyBoardHighlights();
            p2pSocket.send(JSON.stringify({
                type: 'JOIN_ROOM',
                matchId: activeMatchId,
                color: myAssignedColor,
                isPaidMode: false,
                timeControlName: d.timeControl || selectedTc,
                wallet: userWalletAddress || null,
                guestId: myGuestId,
                username: myUsername
            }));
        } else {
            handleStandardP2PMessage(d);
        }
    };
    showToast(`Entered Tournament "${rawId}"!`, "success");
}

function establishP2PConnection(matchId, isRestored = false, forceReconnect = false) {
    if (
        !forceReconnect &&
        p2pSocket &&
        (p2pSocket.readyState === WebSocket.OPEN || p2pSocket.readyState === WebSocket.CONNECTING) &&
        p2pSocket._matchId === matchId
    ) {
        return;
    }

    closeP2PSocketCleanly();
    p2pSocket = new WebSocket(WS_URL);
    p2pSocket._matchId = matchId;
    attachP2PAutoReconnect(p2pSocket);

    let joinRoomSent = false;
    const sendJoinRoom = () => {
        if (joinRoomSent || !p2pSocket || p2pSocket.readyState !== WebSocket.OPEN) return;
        joinRoomSent = true;
        p2pSocket.send(JSON.stringify({
            type: 'JOIN_ROOM',
            matchId: matchId,
            color: myAssignedColor,
            isPaidMode: isPaidMode,
            wallet: userWalletAddress || null,
            guestId: myGuestId,
            timeControlVal: getTimeControlValue(),
            timeControlName: $('#time-control-select').val() || 'blitz',
            username: myUsername
        }));
    };

    p2pSocket.onopen = function () {
        if (isPaidMode || !userWalletAddress) sendJoinRoom();
    };
    p2pSocket.onerror = function () {
        showToast("WebSocket link interrupted. Reconnecting...", "warn");
    };
    p2pSocket.onmessage = async function (event) {
        const data = JSON.parse(event.data);
        if (!isPaidMode && userWalletAddress && !joinRoomSent) {
            if (data.type === 'SOCIAL_HELLO') {
                const ok = await authenticateSocketForRatedIdentity(p2pSocket, data.nonce);
                if (!ok) sendJoinRoom();
                return;
            }
            if (data.type === 'SOCIAL_AUTH_OK') { sendJoinRoom(); return; }
        }
        handleStandardP2PMessage(data, isRestored);
    };
}

function requestMatchAbort() {
    if (gameResultSettled || !isMatchActive || game.history().length >= 2) return;
    if (p2pSocket && p2pSocket.readyState === WebSocket.OPEN) {
        $('#btn-abort').prop('disabled', true).text("Aborting...");
        $('#game-phase').text(isPaidMode ? "Status: Aborting & Refunding On-Chain..." : "Status: Aborting...");
        appendSystemMessage(
            isPaidMode
                ? "⛓️ Requesting Oracle to abort match and refund stakes in full..."
                : "🛑 Aborting match...",
            false
        );
        p2pSocket.send(JSON.stringify({ type: 'ABORT_MATCH', sessionId: mySessionId, isPaidMode }));
        if (abortFallbackTimer) clearTimeout(abortFallbackTimer);
        abortFallbackTimer = setTimeout(() => {
            if (activeMatchId && !gameResultSettled) resetMatchEnvironment();
        }, isPaidMode ? 25000 : 3000);
    } else {
        resetMatchEnvironment();
    }
}

// ============================================================================
// 14. P2P MESSAGE HANDLER (INCLUDING DOUBLING CUBE & EIP-712 CO-SIGNING)
// ============================================================================
function handleStandardP2PMessage(data, isRestored = false) {
    if (!data || !data.type) return;

    if (data.type === 'SOCIAL_HELLO' || data.type === 'SOCIAL_AUTH_OK' || data.type === 'FRIENDS_SYNC' || data.type === 'LOBBY_TELEMETRY') return;

    if (data.type === 'ERROR') {
        appendSystemMessage("⚠️ " + data.reason, true);
        showToast(data.reason, "error");
        if (isQueuedInVault) forceResetQueueUI();
        return;
    }

    if (data.type === 'SETTLEMENT_SIGN_REQUEST') {
        if (isSpectator) return;
        $('#tx-status-badge').text('🔐 Co-Signing EIP-712...').removeClass('hidden-element');
        (async () => {
            try {
                const sig = await signEip712WithVaultOrWallet(data.domain, data.types, data.value);
                if (p2pSocket && p2pSocket.readyState === WebSocket.OPEN) {
                    p2pSocket.send(JSON.stringify({
                        type: 'SETTLEMENT_SIG',
                        matchId: data.matchId,
                        signature: sig
                    }));
                }
            } catch (_) {}
        })();
        return;
    }

    if (data.type === 'CUBE_OFFER_SENT') {
        pendingCubeSent = true;
        updateDoublingCubeUI();
        showToast(`🎲 Doubling Cube (${data.nextMultiplier}x) proposed to opponent!`, "info");
        return;
    }

    if (data.type === 'CUBE_OFFER' && data.fromClientId !== mySessionId) {
        pendingCubeOffer = true;
        $('#cube-offer-title').text(`🎲 ${data.fromName || 'Opponent'} offered the Doubling Cube (${data.nextMultiplier}x)!`);
        $('#cube-offer-sub').text(`Accept to double stakes from your Vault (${data.newWhiteEth} / ${data.newBlackEth} zkLTC) & own the cube, or Drop to concede at ${data.currentMultiplier}x.`);
        $('#btn-accept-cube').text(`🎲 Accept (${data.nextMultiplier}x)`);
        $('#btn-drop-cube').text(`🏳️ Drop (Resign ${data.currentMultiplier}x)`);
        $('#cube-offer-prompt').removeClass('hidden-element');
        appendSystemMessage(`🎲 ${data.fromName || 'Opponent'} offered the Doubling Cube (${data.nextMultiplier}x)!`, false);
        updateDoublingCubeUI();
        EventBus.emit('notification');
        return;
    }

    if (data.type === 'CUBE_SIGN_REQUEST') {
        if (isSpectator) return;
        $('#cube-offer-prompt').addClass('hidden-element');
        $('#tx-status-badge').text(`🎲 Locking ${data.value.newMultiplier}x Cube...`).removeClass('hidden-element');
        (async () => {
            try {
                const sig = await signEip712WithVaultOrWallet(data.domain, data.types, data.value);
                if (p2pSocket && p2pSocket.readyState === WebSocket.OPEN) {
                    p2pSocket.send(JSON.stringify({ type: 'CUBE_SIG', signature: sig }));
                }
            } catch (err) {
                showToast("Doubling Cube EIP-712 signing failed.", "error");
            }
        })();
        return;
    }

    if (data.type === 'CUBE_ESCALATED') {
        pendingCubeOffer = false;
        pendingCubeSent = false;
        $('#cube-offer-prompt').addClass('hidden-element');
        cubeMultiplier = Number(data.cubeMultiplier || cubeMultiplier);
        cubeOwner = data.cubeOwner || null;
        $('#tx-status-badge').text(`🎲 ${cubeMultiplier}x Cube Locked`).removeClass('hidden-element');
        updateDoublingCubeUI();
        saveGameState();
        refreshVaultStatus();
        appendSystemMessage(`🎲 DOUBLING CUBE ACCEPTED! Stakes escalated to ${cubeMultiplier}x (${data.wagerWhiteEth} / ${data.wagerBlackEth} zkLTC)!`, false);
        showToast(`🎲 Stakes doubled to ${cubeMultiplier}x!`, "success");
        EventBus.emit('promotion');
        return;
    }

    if (data.type === 'CUBE_DROPPED') {
        pendingCubeOffer = false;
        pendingCubeSent = false;
        $('#cube-offer-prompt').addClass('hidden-element');
        if (!gameResultSettled && isMatchActive) {
            if (isSpectator) {
                handleMatchCompletion(data.winnerColor === 'w' ? 'white_win' : 'black_win', 'cube_drop');
            } else {
                const iWon = data.winnerColor === myAssignedColor;
                appendSystemMessage(iWon ? "🎲 Opponent dropped the Doubling Cube — You win at current stakes!" : "🏳️ You dropped the Doubling Cube.", !iWon);
                handleMatchCompletion(iWon ? 'win' : 'loss', 'cube_drop');
            }
        }
        return;
    }

    if (data.type === 'CUBE_CANCELLED') {
        pendingCubeOffer = false;
        pendingCubeSent = false;
        $('#cube-offer-prompt').addClass('hidden-element');
        updateDoublingCubeUI();
        showToast(data.reason || "Doubling Cube cancelled.", "warn");
        return;
    }

    if (data.type === 'TX_SUBMITTED') {
        const prefix = data.zeroTrust ? '🔐 Zero-Trust Settling' : (data.action === 'ABORT' ? '⛓️ Refunding' : '⛓️ Settling');
        $('#tx-status-badge').text(`${prefix} (${data.txHash.slice(0, 8)}...)`).removeClass('hidden-element');
        appendSystemMessage(`${prefix} on-chain tx: ${data.txHash}`, false);
        return;
    }

    if (data.type === 'TX_SETTLED') {
        const badgeText = data.zeroTrust ? '🔐 Zero-Trust Settled' : '✅ Settled On-Chain';
        $('#tx-status-badge').text(badgeText).removeClass('hidden-element');
        appendSystemMessage(`${badgeText}: ${data.txHash}`, false);
        showToast(data.zeroTrust ? "🔐 Zero-Trust EIP-712 co-signed payout confirmed!" : "On-chain payout confirmed!", "success");
        checkClaimablePayoutBalance();
        refreshVaultStatus();
        return;
    }

    if (data.type === 'TOURNEY_STATE' && data.tournament) {
        const t = data.tournament;
        const box = $('#tourney-leaderboard-list').empty();
        (t.standings || []).forEach((s, idx) => {
            box.append(`<div class="tourney-row"><span>#${idx + 1} ${sanitizeHTML(s.username)}</span><strong>${s.points} pts (${s.wins}W)</strong></div>`);
        });
        return;
    }

    if (data.type === 'MATCH_ABORTED') {
        if (abortFallbackTimer) { clearTimeout(abortFallbackTimer); abortFallbackTimer = null; }
        if (activeMatchId) completedMatches.add(activeMatchId);
        const msg = isPaidMode
            ? `🛑 Match aborted. Full stake refunded${isVaultMatch ? ' to your Vault' : ' on-chain'}${data.txHash ? ' (' + data.txHash.slice(0, 10) + '...)' : ''}!`
            : "🛑 Match aborted.";
        appendSystemMessage(msg, false);
        showToast(msg, "info", 5000);
        checkClaimablePayoutBalance();
        refreshVaultStatus();
        resetMatchEnvironment();
        return;
    }

    if (data.type === 'PREDICTION_POOL_UPDATE') {
        renderPredictionPoolUI(data.pool);
        if (isSpectator && data.matchId) refreshUserSpectatorBets(data.matchId);
        return;
    }

    if (data.type === 'BOUNTY_CLAIMED') {
        const iWonBounty = userWalletAddress && data.winnerWallet && userWalletAddress.toLowerCase() === data.winnerWallet.toLowerCase();
        const msg = iWonBounty
            ? `🏆 BOUNTY CLAIMED! ${Number(data.rewardEth || 0)} zkLTC paid out for "${data.bountyTitle}"!`
            : `🎯 Position Bounty "${data.bountyTitle}" (${Number(data.rewardEth || 0)} zkLTC) claimed by ${data.winnerName}!`;
        appendSystemMessage(msg, false);
        showToast(msg, iWonBounty ? "success" : "info", 6000);
        return;
    }

    if (data.type === 'BOUNTY_DEFENDED') {
        const msg = `🛡️ Position Bounty "${data.bountyTitle}" (${Number(data.rewardEth || 0)} zkLTC) successfully defended — remains live on the Bounty Board!`;
        appendSystemMessage(msg, false);
        showToast(msg, "info", 5000);
        return;
    }

    if (data.type === 'FAIRPLAY_AUDIT_PENDING') {
        $('#tx-status-badge').text('🛡️ Fair-Play Check...').removeClass('hidden-element');
        appendSystemMessage(data.message || '🛡️ Running automated Fair-Play verification...', false);
        return;
    }

    if (data.type === 'FAIRPLAY_HOLD_ACTIVE') {
        $('#tx-status-badge').text('🚨 Fair-Play Hold').removeClass('hidden-element');
        appendSystemMessage(data.message || '🛡️ Payout held for Fair-Play review.', true);
        showToast('🛡️ Payout held for Fair-Play verification. Funds remain safely in escrow.', 'warn', 7000);
        return;
    }

    if (data.type === 'FAIRPLAY_HOLD_RESOLVED') {
        const labels = {
            approved: '✅ Fair-Play review cleared — payout released!',
            refunded: '🛡️ Fair-Play review concluded — match stakes refunded.',
            forfeited_to_opponent: '🛡️ Fair-Play violation confirmed — payout awarded to clean opponent.'
        };
        const msg = labels[data.resolution] || '🛡️ Fair-Play review resolved.';
        appendSystemMessage(msg, false);
        showToast(msg, 'info', 6000);
        checkClaimablePayoutBalance(true);
        refreshVaultStatus();
        return;
    }

    if (data.type === 'FAIRPLAY_REPORT') {
        renderFairPlayReportCard(data);
        return;
    }

    if (data.type === 'FAIRPLAY_FLAG_ACK') {
        if (data.matchId) fairPlayFlaggedMatches.add(data.matchId);
        $('#btn-flag-fairplay').prop('disabled', true).text('🚩 Flagged ✓');
        showToast(data.message || 'Match flagged for Fair-Play review.', data.duplicate ? 'info' : 'success', 4500);
        return;
    }

    if (data.type === 'SPECTATOR_MODE') {
        if (data.sessionId) mySessionId = data.sessionId;
        enterSpectatorMode();
        return;
    }

    if (data.type === 'RECEIVE_SPECTATOR_CHAT') {
        if (data.fromClientId !== mySessionId) appendSpectatorMessage(data.sender, data.text);
        return;
    }

    if (data.type === 'MOVE_ERROR') {
        showToast("Illegal move: " + data.reason, "error");
        game.undo();
        board.position(game.fen(), false);
        clearSquareSelection();
        updateCheckHighlight();
        updateCapturedPiecesAndMaterial();
        renderLiveMoveNotation();
        updateLifecycleButtons();
        updateTurnStatusDisplay();
        return;
    }

    if (data.type === 'CLOCK_SYNC') {
        if (isMatchActive && !gameResultSettled) syncClocksFromServerPayload(data);
        return;
    }

    if (data.type === 'TIME_OUT') {
        syncClocksFromServerPayload(data);
        const flaggedColor = data.flaggedColor || (data.winnerColor === 'w' ? 'b' : (data.winnerColor === 'b' ? 'w' : null));
        const bottomColor = isSpectator ? 'w' : myAssignedColor;
        if (flaggedColor) {
            if (flaggedColor === bottomColor) {
                userTimeRemaining = 0;
                $('#user-clock').text('00:00').addClass('clock-flagged').removeClass('clock-running');
            } else {
                opponentTimeRemaining = 0;
                $('#opponent-clock').text('00:00').addClass('clock-flagged').removeClass('clock-running');
            }
        }
        if (data.winnerColor) {
            if (isSpectator) {
                appendSystemMessage(`⏱️ Flagged! ${data.winnerColor === 'w' ? 'White' : 'Black'} wins on time.`, false);
                handleMatchCompletion(data.winnerColor === 'w' ? 'white_win' : 'black_win', 'timeout');
            } else {
                const iWon = data.winnerColor === myAssignedColor;
                appendSystemMessage(iWon ? "⏱️ Opponent ran out of time! You win!" : "⏱️ Your clock flagged! Time out.", !iWon);
                handleMatchCompletion(iWon ? 'win' : 'loss', 'timeout');
            }
        } else {
            appendSystemMessage("🤝 Time out against insufficient mating material — Draw!", false);
            handleMatchCompletion('draw', 'timeout_vs_insufficient_material');
        }
        return;
    }

    if (data.type === 'DRAW_OFFER' && data.fromClientId !== mySessionId) {
        pendingDrawOfferFromOpponent = true;
        $('#draw-offer-prompt').removeClass('hidden-element');
        appendSystemMessage("🤝 Opponent offered a draw.", false);
        EventBus.emit('notification');
        return;
    }

    if (data.type === 'DRAW_RESPONSE' && data.fromClientId !== mySessionId) {
        $('#draw-offer-prompt').addClass('hidden-element');
        pendingDrawOfferFromOpponent = false;
        if (data.accepted) handleMatchCompletion('draw', 'mutual_agreement');
        else showToast("Opponent declined draw offer.", "info");
        return;
    }

    if (data.type === 'TAKEBACK_SENT') {
        pendingTakebackSent = true;
        updateLifecycleButtons();
        showToast(`Takeback request sent (undo ${data.pliesToUndo === 2 ? '2 moves' : '1 move'}).`, "info");
        return;
    }

    if (data.type === 'TAKEBACK_OFFER' && data.fromClientId !== mySessionId) {
        pendingTakebackOfferFromOpponent = true;
        const moveWord = data.pliesToUndo === 2 ? '2 half-moves' : 'last move';
        $('#takeback-offer-text').text(`↩️ ${data.fromName || 'Opponent'} requested a takeback (${moveWord})`);
        $('#takeback-offer-prompt').removeClass('hidden-element');
        appendSystemMessage(`↩️ ${data.fromName || 'Opponent'} requested a takeback.`, false);
        updateLifecycleButtons();
        EventBus.emit('notification');
        return;
    }

    if (data.type === 'TAKEBACK_DECLINED') {
        pendingTakebackSent = false;
        pendingTakebackOfferFromOpponent = false;
        $('#takeback-offer-prompt').addClass('hidden-element');
        updateLifecycleButtons();
        if (data.fromClientId !== mySessionId) {
            showToast("Opponent declined your takeback request.", "warn");
            appendSystemMessage("✖ Opponent declined takeback request.", false);
        }
        return;
    }

    if (data.type === 'TAKEBACK_CANCELLED') {
        pendingTakebackSent = false;
        pendingTakebackOfferFromOpponent = false;
        $('#takeback-offer-prompt').addClass('hidden-element');
        updateLifecycleButtons();
        return;
    }

    if (data.type === 'TAKEBACK_ACCEPTED') {
        pendingTakebackSent = false;
        pendingTakebackOfferFromOpponent = false;
        pendingDrawOfferFromOpponent = false;
        $('#takeback-offer-prompt, #draw-offer-prompt').addClass('hidden-element');
        clearPendingPremoves();
        clearSquareSelection();

        if (Array.isArray(data.moves)) {
            resetChessToMatchStart(game);
            for (const m of data.moves) game.move({ from: m.from, to: m.to, promotion: m.promotion || 'q' });
            board.position(game.fen(), false);
            if (data.moves.length > 0) {
                const lm = game.history({ verbose: true }).pop();
                if (lm) highlightLastMove(lm.from, lm.to);
            } else {
                clearMoveHighlights();
            }
        }

        syncClocksFromServerPayload(data);
        updateCheckHighlight();
        updateCapturedPiecesAndMaterial();
        renderLiveMoveNotation();
        if (game.history().length < 2) startOpeningCountdownDisplay();
        else stopOpeningCountdownDisplay();
        runChessClockEngine();
        updateLifecycleButtons();
        updateTurnStatusDisplay();
        saveGameState();
        EventBus.emit('moveMade', { captured: false });
        appendSystemMessage("↩️ Takeback accepted — position reverted.", false);
        showToast("Takeback accepted!", "success");
        return;
    }

    switch (data.type) {
        case 'ROOM_JOINED':
            mySessionId = data.sessionId;
            if (data.color && !isSpectator) myAssignedColor = data.color;
            if (data.fundedFromVault) isVaultMatch = true;
            if (!userWalletAddress && data.username && !isSpectator) myUsername = data.username;
            if (opponentDisconnectTimer) { clearInterval(opponentDisconnectTimer); opponentDisconnectTimer = null; }
            isSpectator = false;
            isReplayMode = false;
            isAnalysisMode = false;
            $('#spectator-banner').addClass('hidden-element');
            $('#combat-chat-heading').text('💬 Combat Comms');
            $('#chat-text-input').attr('placeholder', 'Transmit message...');
            board.orientation(myAssignedColor === 'w' ? 'white' : 'black');
            reapplyBoardHighlights();
            setChatEnabled(true);
            isMatchActive = true;
            $('#match-settings-box').addClass('hidden-element');
            $('#analysis-moves-panel').removeClass('hidden-element');
            $('#live-action-controls').removeClass('hidden-element');
            updateProfileRatingsDisplay();
            renderLiveMoveNotation();
            EventBus.emit('gameStart');

            if (isPaidMode) {
                isAuthenticated = !!data.authenticated;
                if (data.nonce && !isAuthenticated) {
                    (async () => {
                        try {
                            if (!userWalletAddress || !signer) await autoReconnectWallet();
                            if (!userWalletAddress) return;
                            const cleanWallet = userWalletAddress.toLowerCase();
                            const expectedMessage = `LITCHESS_AUTH_${cleanWallet}_${data.nonce}`;
                            const delegateBundle = getCachedDelegatedSession(cleanWallet) || (signer ? await getOrCreateDelegatedSession(cleanWallet, signer) : null);

                            if (delegateBundle && delegateBundle.delegateWallet) {
                                authSignature = await delegateBundle.delegateWallet.signMessage(expectedMessage);
                                if (p2pSocket && p2pSocket.readyState === WebSocket.OPEN) {
                                    p2pSocket.send(JSON.stringify({
                                        type: 'SET_WALLET',
                                        sessionId: mySessionId,
                                        wallet: cleanWallet,
                                        signature: authSignature,
                                        delegateAddress: delegateBundle.delegateAddress,
                                        delegateSignature: delegateBundle.delegateSignature,
                                        delegateExpiresAt: delegateBundle.delegateExpiresAt,
                                        delegateMessage: delegateBundle.delegateMessage,
                                        isPaidMode: true
                                    }));
                                }
                            } else if (signer) {
                                authSignature = await signer.signMessage(expectedMessage);
                                if (p2pSocket && p2pSocket.readyState === WebSocket.OPEN) {
                                    p2pSocket.send(JSON.stringify({
                                        type: 'SET_WALLET',
                                        sessionId: mySessionId,
                                        wallet: cleanWallet,
                                        signature: authSignature,
                                        isPaidMode: true
                                    }));
                                }
                            }
                        } catch (e) {
                            showToast("Signature required to authenticate match moves.", "error");
                        }
                    })();
                }
            } else {
                isAuthenticated = true;
                startOpeningCountdownDisplay();
            }

            updateLifecycleButtons();
            runChessClockEngine();
            saveGameState();
            break;

        case 'GAME_STATE':
            if (data.initialFen) {
                activeInitialFen = data.initialFen;
            }
            if (typeof data.isPaidMode === 'boolean') {
                isPaidMode = data.isPaidMode;
            }
            if (data.bountyId) {
                activeBountyMeta = {
                    bountyId: data.bountyId,
                    title: data.bountyTitle || 'Position Bounty',
                    rewardEth: data.bountyRewardEth || 0,
                    creator: data.bountyCreator || null,
                    challenger: data.bountyChallenger || null
                };
                $('#bounty-match-banner')
                    .text(`🎯 POSITION BOUNTY (${Number(data.bountyRewardEth || 0)} zkLTC): "${data.bountyTitle || 'Custom FEN'}"`)
                    .removeClass('hidden-element');
            }
            if (Array.isArray(data.moves)) {
                resetChessToMatchStart(game);
                for (const m of data.moves) game.move({ from: m.from, to: m.to, promotion: m.promotion || 'q' });
                if (!isAnalysisMode) board.position(game.fen(), false);
                if (data.moves.length > 0) {
                    const lm = game.history({ verbose: true }).pop();
                    if (lm) highlightLastMove(lm.from, lm.to);
                }
            } else if (activeInitialFen) {
                resetChessToMatchStart(game);
                if (!isAnalysisMode) board.position(game.fen(), false);
            }
            if (data.timeControlName && timeControlLimits[data.timeControlName]) {
                $('#time-control-select').val(data.timeControlName);
            }
            if (typeof data.fundedFromVault === 'boolean') isVaultMatch = data.fundedFromVault;
            if (data.cubeMultiplier) cubeMultiplier = Number(data.cubeMultiplier);
            if (data.cubeOwner !== undefined) cubeOwner = data.cubeOwner;
            syncClocksFromServerPayload(data);

            if (isSpectator) {
                isMatchActive = !data.gameEnded;
                if (data.gameEnded) gameResultSettled = true;
                spectatorWhiteName = data.whiteUsername || 'White';
                spectatorBlackName = data.blackUsername || 'Black';
                opponentWallet = data.blackWallet || null;
                if (data.whiteRatings) playerRatings = data.whiteRatings;
                if (data.blackRatings) opponentRatings = data.blackRatings;
            } else {
                if (myAssignedColor === 'w') {
                    if (data.whiteUsername && data.whiteUsername !== 'White') myUsername = data.whiteUsername;
                    if (data.blackUsername && data.blackUsername !== 'Black') opponentUsername = data.blackUsername;
                    if (data.blackWallet) opponentWallet = data.blackWallet;
                    if (data.whiteRatings) playerRatings = data.whiteRatings;
                    if (data.blackRatings) opponentRatings = data.blackRatings;
                } else {
                    if (data.blackUsername && data.blackUsername !== 'Black') myUsername = data.blackUsername;
                    if (data.whiteUsername && data.whiteUsername !== 'White') opponentUsername = data.whiteUsername;
                    if (data.whiteWallet) opponentWallet = data.whiteWallet;
                    if (data.blackRatings) playerRatings = data.blackRatings;
                    if (data.whiteRatings) opponentRatings = data.whiteRatings;
                }
                if (data.whiteWallet && data.blackWallet) {
                    if (createdChallengeMatchId && window.LitSocial && typeof window.LitSocial.clearPendingClaim === 'function') {
                        window.LitSocial.clearPendingClaim(createdChallengeMatchId);
                    }
                    if (activeMatchId && window.LitSocial && typeof window.LitSocial.clearPendingClaim === 'function') {
                        window.LitSocial.clearPendingClaim(activeMatchId);
                    }
                    createdChallengeMatchId = null;
                    $('#challenge-link-display').addClass('hidden-element');
                }
            }
            $('#analysis-moves-panel').removeClass('hidden-element');
            updateProfileRatingsDisplay();
            updateCapturedPiecesAndMaterial();
            updateCheckHighlight();
            renderLiveMoveNotation();
            updateLifecycleButtons();
            updateTurnStatusDisplay();
            runChessClockEngine();
            if (data.predictionPool || (isSpectator && isPaidMode && contractSupportsV2Vault)) {
                renderPredictionPoolUI(data.predictionPool || currentPredictionPool);
                if (isSpectator && activeMatchId) refreshUserSpectatorBets(activeMatchId);
            }
            break;

        case 'WALLET_REGISTERED':
            if (data.color && data.color !== myAssignedColor) {
                myAssignedColor = data.color;
                board.orientation(myAssignedColor === 'w' ? 'white' : 'black');
                reapplyBoardHighlights();
            }
            if (data.fundedFromVault) isVaultMatch = true;
            if (data.username && !isSpectator) myUsername = data.username;
            isAuthenticated = true;
            updateProfileRatingsDisplay();
            updateLifecycleButtons();
            if (data.waitingForOpponent) {
                $('#game-phase').text("Status: Waiting for opponent to accept challenge...");
            } else {
                createdChallengeMatchId = null;
                $('#challenge-link-display').addClass('hidden-element');
                startOpeningCountdownDisplay();
                updateTurnStatusDisplay();
            }
            appendSystemMessage(`🛡️ Cryptographic session verified (${myAssignedColor === 'w' ? 'WHITE' : 'BLACK'}${isVaultMatch ? ' • VAULT' : ''}).`, false);
            break;

        case 'USER_INFO':
            if (!isSpectator && (data.fromClientId !== mySessionId || (data.color && data.color !== myAssignedColor))) {
                opponentUsername = String(data.username || 'Opponent').slice(0, 32);
                if (data.wallet) opponentWallet = data.wallet;
                if (data.ratings) opponentRatings = data.ratings;
                updateProfileRatingsDisplay();
                appendSystemMessage(`⚔️ Matched against ${opponentUsername}`, false);
            }
            break;

        case 'RATINGS_UPDATED':
            if (data.ratings) {
                const fmt = getRatingBucket();
                const oldRating = playerRatings[fmt] || 2000;
                playerRatings = data.ratings;
                const newRating = playerRatings[fmt] || 2000;
                const diff = newRating - oldRating;
                if (diff !== 0) {
                    appendSystemMessage(`📈 Rating updated: ${newRating} (${diff > 0 ? '+' : ''}${diff})`, false);
                }
                updateProfileRatingsDisplay();
            }
            break;

        case 'RESIGN':
            if (!gameResultSettled && isMatchActive) {
                if (isSpectator) {
                    const res = data.winnerColor === 'w' ? 'white_win' : 'black_win';
                    appendSystemMessage(`🏳️ ${data.winnerColor === 'w' ? 'Black' : 'White'} resigned.`, false);
                    handleMatchCompletion(res, 'resignation');
                } else {
                    appendSystemMessage("🏳️ Opponent resigned. You win!", false);
                    handleMatchCompletion('win', 'resignation');
                }
            }
            break;

        case 'OPPONENT_JOINED':
        case 'OPPONENT_RECONNECTED':
            if (opponentDisconnectTimer) { clearInterval(opponentDisconnectTimer); opponentDisconnectTimer = null; }
            createdChallengeMatchId = null;
            $('#challenge-link-display').addClass('hidden-element');
            appendSystemMessage("🟢 Opponent connected to arena.", false);
            if (game.history().length < 2) startOpeningCountdownDisplay();
            updateTurnStatusDisplay();
            break;

        case 'OPPONENT_DISCONNECTED':
            if (!gameResultSettled && isMatchActive) {
                if (opponentDisconnectTimer) clearInterval(opponentDisconnectTimer);
                const waitSecs = game.history().length < 2 ? 25 : 60;
                appendSystemMessage(`⚠️ Opponent disconnected! ${waitSecs}s countdown started...`, true);
                let secondsLeft = waitSecs;
                opponentDisconnectTimer = setInterval(() => {
                    if (gameResultSettled || !isMatchActive) { clearInterval(opponentDisconnectTimer); return; }
                    secondsLeft--;
                    $('#game-phase').text(`Opponent Disconnected (${secondsLeft}s)`);
                    if (secondsLeft <= 0) clearInterval(opponentDisconnectTimer);
                }, 1000);
            }
            break;

        case 'OPPONENT_MOVE':
            if (!gameResultSettled && isMatchActive && data.fromClientId !== mySessionId) {
                if (pendingDrawOfferFromOpponent) {
                    pendingDrawOfferFromOpponent = false;
                    $('#draw-offer-prompt').addClass('hidden-element');
                }
                if (pendingTakebackOfferFromOpponent || pendingTakebackSent) {
                    pendingTakebackOfferFromOpponent = false;
                    pendingTakebackSent = false;
                    $('#takeback-offer-prompt').addClass('hidden-element');
                }
                var targetPiece = game.get(data.to);
                var captured = !!(targetPiece && targetPiece.color !== game.turn());

                const oppMove = game.move({ from: data.from, to: data.to, promotion: data.promotion || 'q' });
                if (!oppMove) { strengthenReconnection(); break; }

                syncClocksFromServerPayload(data);
                if (!isSpectator || !isAnalysisMode) {
                    clearSquareSelection();
                    highlightLastMove(data.from, data.to);
                    board.position(game.fen());
                    updateCheckHighlight();
                    updateCapturedPiecesAndMaterial();
                }
                renderLiveMoveNotation();
                EventBus.emit('moveMade', { captured: captured || !!(oppMove.flags && oppMove.flags.includes('e')) });
                if (oppMove.flags && (oppMove.flags.includes('k') || oppMove.flags.includes('q'))) EventBus.emit('castle');
                if (oppMove.promotion) EventBus.emit('promotion');

                if (game.history().length < 2) startOpeningCountdownDisplay();
                else stopOpeningCountdownDisplay();

                checkGameStatus();
                if (!game.game_over() && !gameResultSettled) executePremoves();
                runChessClockEngine();
                updateLifecycleButtons();
                updateTurnStatusDisplay();
                if (isSpectator && isPaidMode && contractSupportsV2Vault && game.history().length === 20) {
                    renderPredictionPoolUI(currentPredictionPool);
                }
                saveGameState();
            }
            break;

        case 'RECEIVE_CHAT':
            if (data.fromClientId !== mySessionId) appendMessage(data.sender, data.text);
            break;

        case 'GAME_ENDED':
            if (!gameResultSettled && isMatchActive) {
                const reasonText = data.reason || 'completed';
                if (!data.winnerColor) handleMatchCompletion('draw', reasonText);
                else if (isSpectator) handleMatchCompletion(data.winnerColor === 'w' ? 'white_win' : 'black_win', reasonText);
                else handleMatchCompletion(data.winnerColor === myAssignedColor ? 'win' : 'loss', reasonText);
            }
            break;

        case 'REMATCH_OFFER':
            if (gameResultSettled && data.fromClientId !== mySessionId) {
                showRematchButtons();
                EventBus.emit('notification');
            }
            break;

        case 'REMATCH_RESPONSE':
            if (gameResultSettled && data.fromClientId !== mySessionId && data.accepted) {
                startNewRematch();
            }
            break;
    }
}

// ============================================================================
// 15. PURE CLICK / TAP-AND-DROP BOARD ENGINE, VARIATION BOARD & PREMOVES
// ============================================================================
function canPremove() {
    return currentMode !== 'solo' && isMatchActive && !gameResultSettled && isAuthenticated &&
        game.turn() !== myAssignedColor && !isSpectator && !isAnalysisMode && !pendingCubeOffer;
}

function isCastlingPremovePair(fromSq, toSq) {
    const pFrom = game.get(fromSq);
    const pTo = game.get(toSq);
    if (!pFrom || !pTo || pFrom.color !== myAssignedColor || pTo.color !== myAssignedColor) return false;
    return pFrom.type === 'k' && pTo.type === 'r' && (
        (myAssignedColor === 'w' && fromSq === 'e1' && (toSq === 'h1' || toSq === 'a1')) ||
        (myAssignedColor === 'b' && fromSq === 'e8' && (toSq === 'h8' || toSq === 'a8'))
    );
}

function executePremoves() {
    if (pendingPremoves.length === 0 || game.game_over() || gameResultSettled || pendingCubeOffer) return;
    const pm = pendingPremoves.shift();
    renderPremoveHighlights();

    let targetSq = pm.to;
    if (pm.from === 'e1' && pm.to === 'h1') targetSq = 'g1';
    else if (pm.from === 'e1' && pm.to === 'a1') targetSq = 'c1';
    else if (pm.from === 'e8' && pm.to === 'h8') targetSq = 'g8';
    else if (pm.from === 'e8' && pm.to === 'a8') targetSq = 'c8';

    const move = game.move({ from: pm.from, to: targetSq, promotion: pm.promotion || 'q' });
    if (move) {
        clearSquareSelection();
        highlightLastMove(move.from, move.to);
        board.position(game.fen(), false);
        updateCheckHighlight();
        updateCapturedPiecesAndMaterial();
        renderLiveMoveNotation();
        if (p2pSocket && p2pSocket.readyState === WebSocket.OPEN) {
            p2pSocket.send(JSON.stringify({
                type: 'CHESS_MOVE',
                sessionId: mySessionId,
                from: move.from,
                to: move.to,
                promotion: pm.promotion || 'q',
                isPremove: true
            }));
        }
        EventBus.emit('moveMade', { captured: !!move.captured, isPremove: true });
        if (move.flags && (move.flags.includes('k') || move.flags.includes('q'))) EventBus.emit('castle');
        if (move.promotion) EventBus.emit('promotion');
        if (game.history().length >= 2) stopOpeningCountdownDisplay();
        updateActiveClockGlow();
        updateLifecycleButtons();
        checkGameStatus();
        updateTurnStatusDisplay();
        saveGameState();
    } else {
        clearPendingPremoves();
        board.position(game.fen(), false);
    }
}

function selectSquareAndHighlightTargets(square) {
    clearSquareSelection();
    selectedSquare = square;

    if (canPremove()) {
        $(`.square-${square}`).addClass('square-selected square-selected-premove');
        return;
    }

    $(`.square-${square}`).addClass('square-selected');
    const activeChess = isAnalysisMode ? analysisGame : game;
    const legalMoves = activeChess.moves({ square: square, verbose: true });
    legalMoves.forEach(m => {
        if (m.captured || (m.flags && m.flags.includes('e'))) $(`.square-${m.to}`).addClass('square-legal-capture');
        else $(`.square-${m.to}`).addClass('square-legal-move');
    });
}

function initChessboard() {
    function executeAnalysisVariationMove(source, target, promotion) {
        const move = analysisGame.move({ from: source, to: target, promotion: promotion });
        if (!move) { board.position(analysisGame.fen(), false); return false; }
        clearSquareSelection();
        highlightLastMove(source, target);
        board.position(analysisGame.fen());
        updateCheckHighlight();
        updateCapturedPiecesAndMaterial();
        calculateSimulatedEvaluation(analysisGame.fen());
        EventBus.emit('moveMade', { captured: !!move.captured });
        if (move.flags && (move.flags.includes('k') || move.flags.includes('q'))) EventBus.emit('castle');
        if (move.promotion) EventBus.emit('promotion');
        if (analysisGame.in_check()) EventBus.emit('check');
        return true;
    }

    function executeMove(source, target, promotion) {
        var activeTurnBeforeMove = game.turn();
        var move = game.move({ from: source, to: target, promotion: promotion });
        if (move === null) { board.position(game.fen(), false); return false; }

        clearSquareSelection();
        highlightLastMove(source, target);
        updateCheckHighlight();
        updateCapturedPiecesAndMaterial();
        renderLiveMoveNotation();
        EventBus.emit('moveMade', { captured: !!move.captured });

        if (move.flags && (move.flags.includes('k') || move.flags.includes('q'))) EventBus.emit('castle');
        if (move.promotion) EventBus.emit('promotion');

        if (currentMode === 'solo') {
            var format = $('#time-control-select').val();
            var inc = timeControlIncrements[format] || 0;
            if (inc > 0 && game.history().length >= 3) {
                if (activeTurnBeforeMove === myAssignedColor) userTimeRemaining += inc;
                else opponentTimeRemaining += inc;
                repaintBothClocks();
            }
        }

        board.position(game.fen());

        if (currentMode === 'solo') {
            runChessClockEngine();
            checkGameStatus();
            updateLifecycleButtons();
            updateTurnStatusDisplay();
            if (!gameResultSettled) setTimeout(executeBotTurn, 220);
        } else {
            if (pendingTakebackOfferFromOpponent || pendingTakebackSent) {
                pendingTakebackOfferFromOpponent = false;
                pendingTakebackSent = false;
                $('#takeback-offer-prompt').addClass('hidden-element');
            }
            if (p2pSocket && p2pSocket.readyState === WebSocket.OPEN) {
                p2pSocket.send(JSON.stringify({
                    type: 'CHESS_MOVE',
                    sessionId: mySessionId,
                    from: source,
                    to: target,
                    promotion: promotion,
                    isPremove: false
                }));
            }
            if (game.history().length < 2) startOpeningCountdownDisplay();
            else stopOpeningCountdownDisplay();

            runChessClockEngine();
            updateLifecycleButtons();
            checkGameStatus();
            updateTurnStatusDisplay();
            saveGameState();
        }
        return true;
    }

    board = ChessBoard('myBoard', {
        draggable: false,
        position: 'start',
        moveSpeed: 120,
        pieceTheme: getPieceThemeUrl
    });

    $('#myBoard').off('click', '.square-55d63').on('click', '.square-55d63', function () {
        if (pendingPromotion) return;
        const clickedSq = $(this).attr('data-square');
        if (!clickedSq) return;

        if (isAnalysisMode && gameResultSettled) {
            if (analysisGame.game_over()) { clearSquareSelection(); return; }
            if (selectedSquare && selectedSquare !== clickedSq) {
                const legalMoves = analysisGame.moves({ square: selectedSquare, verbose: true });
                if (legalMoves.some(m => m.to === clickedSq)) {
                    const movingPiece = analysisGame.get(selectedSquare);
                    const promoRank = movingPiece && movingPiece.color === 'w' ? '8' : '1';
                    const fromSq = selectedSquare;
                    clearSquareSelection();
                    if (movingPiece && movingPiece.type === 'p' && clickedSq[1] === promoRank) {
                        showPromotionSelector(movingPiece.color, function (chosenPiece) {
                            hidePromotionSelector();
                            executeAnalysisVariationMove(fromSq, clickedSq, chosenPiece);
                        });
                    } else {
                        executeAnalysisVariationMove(fromSq, clickedSq, 'q');
                    }
                    return;
                }
            }
            const sqPiece = analysisGame.get(clickedSq);
            if (sqPiece && sqPiece.color === analysisGame.turn()) {
                if (selectedSquare === clickedSq) clearSquareSelection();
                else selectSquareAndHighlightTargets(clickedSq);
            } else {
                clearSquareSelection();
            }
            return;
        }

        if (!isMatchActive || gameResultSettled || isSpectator || game.game_over()) {
            clearSquareSelection();
            return;
        }
        if (pendingCubeOffer) {
            showToast("Accept or Drop the Doubling Cube proposal first.", "warn");
            return;
        }
        if (isPaidMode && !isAuthenticated) {
            showToast("Verifying cryptographic session...", "warn");
            clearSquareSelection();
            return;
        }
        if (currentMode === 'solo' && isBotThinking) return;

        if (canPremove()) {
            const clickedPiece = game.get(clickedSq);
            if (selectedSquare && selectedSquare === clickedSq) { clearSquareSelection(); return; }
            if (selectedSquare && clickedPiece && clickedPiece.color === myAssignedColor && !isCastlingPremovePair(selectedSquare, clickedSq)) {
                selectSquareAndHighlightTargets(clickedSq);
                return;
            }
            if (selectedSquare && selectedSquare !== clickedSq) {
                const fromSq = selectedSquare;
                const movingPiece = game.get(fromSq);
                clearSquareSelection();
                if (movingPiece && movingPiece.type === 'p') {
                    const promoRank = movingPiece.color === 'w' ? '8' : '1';
                    if (clickedSq[1] === promoRank) {
                        showPromotionSelector(movingPiece.color, function (chosenPiece) {
                            hidePromotionSelector();
                            pendingPremoves = [{ from: fromSq, to: clickedSq, promotion: chosenPiece }];
                            renderPremoveHighlights();
                        });
                        return;
                    }
                }
                pendingPremoves = [{ from: fromSq, to: clickedSq, promotion: 'q' }];
                renderPremoveHighlights();
                return;
            }
            if (clickedPiece && clickedPiece.color === myAssignedColor) selectSquareAndHighlightTargets(clickedSq);
            else clearSquareSelection();
            return;
        }

        if (game.turn() !== myAssignedColor) { clearSquareSelection(); return; }

        if (selectedSquare && selectedSquare !== clickedSq) {
            const legalMoves = game.moves({ square: selectedSquare, verbose: true });
            if (legalMoves.some(m => m.to === clickedSq)) {
                const fromSq = selectedSquare;
                const movingPiece = game.get(fromSq);
                clearSquareSelection();
                if (movingPiece && movingPiece.type === 'p') {
                    const promoRank = movingPiece.color === 'w' ? '8' : '1';
                    if (clickedSq[1] === promoRank) {
                        showPromotionSelector(movingPiece.color, function (chosenPiece) {
                            hidePromotionSelector();
                            executeMove(fromSq, clickedSq, chosenPiece);
                        });
                        return;
                    }
                }
                executeMove(fromSq, clickedSq, 'q');
                return;
            }
        }

        const sqPiece = game.get(clickedSq);
        if (sqPiece && sqPiece.color === myAssignedColor) {
            if (selectedSquare === clickedSq) clearSquareSelection();
            else selectSquareAndHighlightTargets(clickedSq);
        } else {
            clearSquareSelection();
        }
    });

    $('#board-frame-wrapper').off('contextmenu').on('contextmenu', function (e) {
        e.preventDefault();
        clearSquareSelection();
        if (pendingPremoves.length > 0) {
            clearPendingPremoves();
            showToast("Premove cleared.", "info", 1500);
        }
    });
}

// ============================================================================
// 16. PERSISTENT LOBBY TELEMETRY & SOCIAL BRIDGE
// ============================================================================
function connectLobbyTelemetrySocket() {
    if (lobbySocket && lobbySocket.readyState === WebSocket.OPEN) {
        lobbySocket.send(JSON.stringify({ type: 'GET_LOBBY_TELEMETRY' }));
        return;
    }
    if (lobbySocket && lobbySocket.readyState === WebSocket.CONNECTING) return;

    try {
        lobbySocket = new WebSocket(WS_URL);

        lobbySocket.onopen = function () {
            if (lobbyReconnectTimer) { clearTimeout(lobbyReconnectTimer); lobbyReconnectTimer = null; }
            if (window.LitSocial && typeof window.LitSocial.onSocketOpen === 'function') {
                window.LitSocial.onSocketOpen(lobbySocket);
            }
            lobbySocket.send(JSON.stringify({ type: 'GET_LOBBY_TELEMETRY' }));
        };

        lobbySocket.onmessage = function (ev) {
            try {
                const data = JSON.parse(ev.data);
                if (window.LitSocial && typeof window.LitSocial.handleMessage === 'function') {
                    if (window.LitSocial.handleMessage(data)) return;
                }
                if (data.type === 'BOUNTIES_LIST') {
                    renderBountiesList(data.bounties);
                    return;
                }
                if (data.type === 'BOUNTY_DUEL_INCOMING') {
                    renderBountyDuelBanner(data, 'incoming');
                    return;
                }
                if (data.type === 'BOUNTY_DUEL_SENT') {
                    renderBountyDuelBanner(data, 'outgoing');
                    return;
                }
                if (data.type === 'BOUNTY_DUEL_DECLINED') {
                    clearBountyDuelBanner();
                    showToast(`${data.creatorName || 'Bounty creator'} declined the bounty duel.`, "warn");
                    return;
                }
                if (data.type === 'BOUNTY_DUEL_EXPIRED') {
                    clearBountyDuelBanner();
                    return;
                }
                if (data.type === 'BOUNTY_MATCH_STARTED') {
                    launchBountyMatch(data);
                    return;
                }
                if (data.type === 'FAIRPLAY_FLAG_ACK') {
                    if (data.matchId) fairPlayFlaggedMatches.add(data.matchId);
                    $('#btn-flag-fairplay').prop('disabled', true).text('🚩 Flagged ✓');
                    showToast(data.message || 'Match flagged for Fair-Play review.', data.duplicate ? 'info' : 'success', 4500);
                    return;
                }
                if (data.type === 'ERROR') {
                    showToast(data.reason || 'Action failed.', "error");
                    return;
                }
                if (data.type === 'LOBBY_TELEMETRY') {
                    if (data.totalGames) $('#total-games').text(Number(data.totalGames).toLocaleString());
                    if (data.activeGames !== undefined) $('#active-games').text(data.activeGames);
                    if (data.playersOnline !== undefined) $('#players-online').text(data.playersOnline);
                    if (data.activeBountiesCount !== undefined) {
                        $('#bounties-count-pill-home, #mob-nav-badge-bounties').text(data.activeBountiesCount).toggleClass('hidden-element', Number(data.activeBountiesCount) === 0);
                    }

                    const listEl = $('#live-matches-list').empty();
                    if (Array.isArray(data.liveMatches) && data.liveMatches.length > 0) {
                        $('#live-matches-ticker').removeClass('hidden-element');
                        data.liveMatches.forEach(m => {
                            const cubeTag = m.cubeMultiplier > 1 ? ` 🎲${m.cubeMultiplier}x` : '';
                            const poolTag = m.poolTotalEth > 0 ? ` 🏟️${Number(m.poolTotalEth).toFixed(2)}` : (m.isPaid ? ' 💰' : '');
                            const bountyTag = m.bountyRewardEth > 0 ? ` 🎯${m.bountyRewardEth}` : '';
                            const pill = $(`<div class="ticker-match-pill">⚔️ <strong>${sanitizeHTML(m.white)}</strong> vs <strong>${sanitizeHTML(m.black)}</strong> (${sanitizeHTML(m.timeControl)}${cubeTag}${poolTag}${bountyTag})</div>`);
                            pill.click(() => spectateMatchById(m.matchId));
                            listEl.append(pill);
                        });
                    } else {
                        $('#live-matches-ticker').addClass('hidden-element');
                    }
                }
            } catch (_) {}
        };

        lobbySocket.onclose = function () {
            if (!lobbyReconnectTimer) {
                lobbyReconnectTimer = setTimeout(() => {
                    lobbyReconnectTimer = null;
                    connectLobbyTelemetrySocket();
                }, 3500);
            }
        };
    } catch (_) {}
}
window.connectLobbyTelemetrySocket = connectLobbyTelemetrySocket;

window.LitChessBridge = {
    getContext() {
        return {
            wallet: userWalletAddress,
            guestId: myGuestId,
            username: myUsername,
            signer,
            contract: chessContractInstance,
            lobbySocket,
            opponentWallet,
            opponentUsername,
            isMatchActive
        };
    },
    async claimEscrowBalance() { await claimFailedPayoutOnChain(); },
    async refreshClaimableBalance(silent = true) { await checkClaimablePayoutBalance(silent); },
    launchDirectMatch(data) {
        if (!data || !data.matchId) return;
        if (isMatchActive && !gameResultSettled && !isSpectator) {
            showToast("Finish your current match before starting a new duel.", "warn");
            return;
        }
        resetMatchEnvironment();
        currentMode = '2p';
        isPaidMode = !!data.isPaid;

        $('#toggle-paid-mode').prop('checked', isPaidMode);
        $('#staking-ui-container').toggleClass('disabled-ui', !isPaidMode);
        $('#paid-label-text').toggleClass('active-text', isPaidMode);
        $('#free-label-text').toggleClass('active-text', !isPaidMode);

        if (data.timeControl && timeControlLimits[data.timeControl]) $('#time-control-select').val(data.timeControl);
        if (data.isPaid && data.stake) $('#stake-amount-input').val(data.stake);

        setupUIPerMode();
        resetClocksToSelectedFormat();

        $('#home-view-container').addClass('hidden-element');
        $('#arena-app-wrapper').removeClass('hidden-element');
        if (board === null) initChessboard();
        else board.resize();

        activeMatchId = data.matchId;
        myAssignedColor = data.color || 'w';
        opponentUsername = data.opponentName || 'Opponent';
        opponentWallet = data.opponentWallet || null;
        isSpectator = false;
        isReplayMode = false;

        board.orientation(myAssignedColor === 'w' ? 'white' : 'black');
        reapplyBoardHighlights();
        updateProfileRatingsDisplay();
        updateFloatingControls();

        $('#match-settings-box').addClass('hidden-element');
        $('#btn-find-match').prop('disabled', true).text("Match in Progress");

        establishP2PConnection(activeMatchId, false);
        saveGameState();
        showToast(`⚔️ Direct duel launched vs ${opponentUsername} (${myAssignedColor === 'w' ? 'WHITE' : 'BLACK'})!`, "success");
    },
    loadReplayForAnalysis(gameRecord) {
        if (!gameRecord || !gameRecord.pgn) { showToast("No PGN moves stored for this match.", "warn"); return; }
        if (isMatchActive && !gameResultSettled && !isSpectator) {
            showToast("Finish your live match before opening a replay.", "warn");
            return;
        }
        resetMatchEnvironment();
        $('#home-view-container').addClass('hidden-element');
        $('#arena-app-wrapper').removeClass('hidden-element');
        if (board === null) initChessboard();
        else board.resize();

        isReplayMode = true;
        replayWhiteName = gameRecord.whiteName || 'White';
        replayBlackName = gameRecord.blackName || 'Black';
        gameResultSettled = true;
        isAnalysisMode = true;
        isMatchActive = false;
        myAssignedColor = 'w';

        game.reset();
        game.load_pgn(gameRecord.pgn);
        analysisMovesList = game.history();
        analysisCurrentIndex = analysisMovesList.length - 1;
        analysisGame.load(game.fen());

        board.orientation('white');
        $('#match-settings-box, #live-action-controls, #btn-rematch, #btn-view-analysis').addClass('hidden-element');
        $('#post-game-controls, #analysis-moves-panel, #analysis-controls').removeClass('hidden-element');
        $('#analysis-eval-gauge').removeClass('hidden-eval');
        $('#game-phase').text(`Status: Replay Review (${(gameRecord.timeControl || 'blitz').toUpperCase()})`);

        updateProfileRatingsDisplay();
        renderLiveMoveNotation();
        displayHistoricalMoveIndex();
        updateFloatingControls();
        showToast(`Loaded replay: ${replayWhiteName} vs ${replayBlackName}. Use ← / → or play variations!`, "info", 4000);
    },
    openClubTournament(tourneyId) {
        if (isMatchActive && !gameResultSettled && !isSpectator) {
            showToast("Finish your live match before entering a club tournament.", "warn");
            return;
        }
        resetMatchEnvironment();
        currentMode = 'tourney';
        setupUIPerMode();
        $('#home-view-container').addClass('hidden-element');
        $('#arena-app-wrapper').removeClass('hidden-element');
        if (board === null) initChessboard();
        else board.resize();

        $('#tourney-id-input').val(tourneyId);
        updateFloatingControls();
        showToast(`🏆 Club Arena "${tourneyId}" loaded! Choose Free or Stake zkLTC and click Join Tournament.`, "info", 4500);
    }
};

// ============================================================================
// 17. UI HELPERS & MATCH LIFECYCLE
// ============================================================================
function sanitizeHTML(str) {
    return String(str)
        .replace(/&/g, '\x26amp;')
        .replace(/</g, '\x26lt;')
        .replace(/>/g, '\x26gt;')
        .replace(/"/g, '\x26quot;')
        .replace(/'/g, '\x26#39;');
}

function getRatingBucket(fmt) {
    const f = String(fmt || $('#time-control-select').val() || 'blitz').toLowerCase();
    if (f.startsWith('bullet')) return 'bullet';
    if (f.startsWith('rapid')) return 'rapid';
    return 'blitz';
}

function getTimeControlValueForName(tcName) {
    const val = String(tcName || 'blitz').toLowerCase();
    if (val === "bullet") return 0;
    if (val === "rapid") return 2;
    if (val === "blitz3_2") return contractSupportsExtendedTc ? 3 : 1;
    if (val === "blitz5") return contractSupportsExtendedTc ? 4 : 1;
    return 1;
}
window.getTimeControlValueForName = getTimeControlValueForName;

function getTimeControlValue() { return getTimeControlValueForName($('#time-control-select').val()); }
function getSidePreferenceValue() { return parseInt($('input[name="sidePref"]:checked').val() || 2, 10); }

function updateQuickAddOpponentButton() {
    const canQuickAdd = !isSpectator &&
        !isReplayMode &&
        currentMode !== 'solo' &&
        !!opponentWallet &&
        !!userWalletAddress &&
        opponentWallet.toLowerCase() !== userWalletAddress.toLowerCase() &&
        !(window.LitSocial && typeof window.LitSocial.isFriend === 'function' && window.LitSocial.isFriend(opponentWallet));

    $('#btn-quick-add-opponent').toggleClass('hidden-element', !canQuickAdd);
}

function updateProfileRatingsDisplay() {
    var activeFormat = getRatingBucket();
    if (isReplayMode) {
        $('#user-name').text(replayWhiteName);
        $('#user-rating').text('(White)');
        $('#opponent-name').text(replayBlackName);
        $('#opponent-rating').text('(Black)');
        updateQuickAddOpponentButton();
        return;
    }
    if (isSpectator) {
        $('#user-name').text(spectatorWhiteName);
        $('#user-rating').text(`(${playerRatings[activeFormat] || 2000})`);
        $('#opponent-name').text(spectatorBlackName);
        $('#opponent-rating').text(`(${opponentRatings[activeFormat] || 2000})`);
        updateQuickAddOpponentButton();
        return;
    }
    $('#user-name').text(myUsername);
    $('#user-rating').text(currentMode !== 'solo' ? `(${playerRatings[activeFormat] || 2000})` : '');
    $('#opponent-name').text(opponentUsername);
    $('#opponent-rating').text(currentMode !== 'solo' ? `(${opponentRatings[activeFormat] || 2000})` : '');
    updateQuickAddOpponentButton();
}
window.updateProfileRatingsDisplay = updateProfileRatingsDisplay;

function resetClocksToSelectedFormat() {
    var format = $('#time-control-select').val();
    var duration = timeControlLimits[format] || 180;
    userTimeRemaining = duration;
    opponentTimeRemaining = duration;
    $('#user-clock').text(formatSecondsToDigitalString(userTimeRemaining)).removeClass('clock-running clock-flagged');
    $('#opponent-clock').text(formatSecondsToDigitalString(opponentTimeRemaining)).removeClass('clock-running clock-flagged');
}

function updateTurnStatusDisplay() {
    if (gameResultSettled || !isMatchActive) return;
    if (isSpectator) {
        $('#game-phase').text(`Status: Spectating (${game.turn() === 'w' ? "White's turn" : "Black's turn"})`);
        return;
    }
    var who = (myAssignedColor === game.turn()) ? "Your turn" : "Opponent's turn";
    $('#game-phase').text(`Status: ${who}`);
}

function stopOpeningCountdownDisplay() {
    if (openingCountdownInterval) { clearInterval(openingCountdownInterval); openingCountdownInterval = null; }
}

function startOpeningCountdownDisplay() {
    stopOpeningCountdownDisplay();
    if (currentMode === 'solo' || isSpectator) return;
    if (isPaidMode && !isAuthenticated) return;
    if (game.history().length >= 2) return;

    let remaining = 42;
    const renderPhase = () => {
        if (gameResultSettled || !isMatchActive || game.history().length >= 2) {
            stopOpeningCountdownDisplay();
            return;
        }
        const waitingOn = game.turn() === 'w' ? "White's opening move" : "Black's opening move";
        $('#game-phase').text(`Status: Awaiting ${waitingOn} (${remaining}s)`);
    };
    renderPhase();
    openingCountdownInterval = setInterval(() => {
        remaining = Math.max(0, remaining - 1);
        renderPhase();
        if (remaining <= 0) stopOpeningCountdownDisplay();
    }, 1000);
}

function clearAllTimers() {
    if (queuePollingInterval) clearInterval(queuePollingInterval);
    clearInterval(chessClockTicker);
    stopOpeningCountdownDisplay();
    if (p2pReconnectTimer) { clearTimeout(p2pReconnectTimer); p2pReconnectTimer = null; }
    if (abortFallbackTimer) { clearTimeout(abortFallbackTimer); abortFallbackTimer = null; }
    if (queueTimeout) { clearTimeout(queueTimeout); queueTimeout = null; }
    if (opponentDisconnectTimer) { clearInterval(opponentDisconnectTimer); opponentDisconnectTimer = null; }
    if (pairingTimeoutId) clearTimeout(pairingTimeoutId);
}

function checkGameStatus() {
    if (!isMatchActive) return;
    updateCheckHighlight();

    if (game.in_checkmate()) {
        var winnerIsWhite = (game.turn() === 'b');
        appendSystemMessage(`👑 Checkmate! ${winnerIsWhite ? "White" : "Black"} victorious!`, false);
        flashCheckmatedKing();
        if (isSpectator) {
            handleMatchCompletion(winnerIsWhite ? 'white_win' : 'black_win', 'checkmate');
        } else {
            var iAmWinner = (winnerIsWhite && myAssignedColor === 'w') || (!winnerIsWhite && myAssignedColor === 'b');
            handleMatchCompletion(iAmWinner ? 'win' : 'loss', 'checkmate');
        }
        return;
    }
    if (game.in_check()) EventBus.emit('check');
    if (game.in_stalemate()) {
        appendSystemMessage("🤝 Draw by Stalemate!", false);
        handleMatchCompletion('draw', 'stalemate');
    } else if (game.in_threefold_repetition()) {
        appendSystemMessage("🤝 Draw by Threefold Repetition!", false);
        handleMatchCompletion('draw', 'threefold_repetition');
    } else if (game.insufficient_material()) {
        appendSystemMessage("🤝 Draw by Insufficient Mating Material!", false);
        handleMatchCompletion('draw', 'insufficient_material');
    } else if (game.in_draw()) {
        appendSystemMessage("🤝 Draw by 50-Move Rule!", false);
        handleMatchCompletion('draw', 'fifty_move_rule');
    }
}

function handleMatchCompletion(result, reason = '') {
    if (gameResultSettled) return;
    gameResultSettled = true;
    if (activeMatchId) completedMatches.add(activeMatchId);

    clearAllTimers();
    clearPendingPremoves();
    clearSquareSelection();
    pendingTakebackOfferFromOpponent = false;
    pendingTakebackSent = false;
    pendingCubeOffer = false;
    pendingCubeSent = false;
    $('#takeback-offer-prompt, #draw-offer-prompt, #cube-offer-prompt').addClass('hidden-element');
    if (!isSpectator) setChatEnabled(false);
    isMatchActive = false;
    $('.chess-clock').removeClass('clock-running');
    $('#live-action-controls').addClass('hidden-element');
    $('#post-game-controls').removeClass('hidden-element');
    injectFairPlayUiElements();
    if (currentMode !== 'solo' && activeMatchId && !isReplayMode) {
        const alreadyFlagged = fairPlayFlaggedMatches.has(activeMatchId);
        $('#btn-flag-fairplay')
            .removeClass('hidden-element')
            .prop('disabled', alreadyFlagged)
            .text(alreadyFlagged ? '🚩 Flagged ✓' : '🚩 Flag Fair-Play');
    } else {
        $('#btn-flag-fairplay').addClass('hidden-element');
    }
    $('#analysis-moves-panel, #analysis-controls').removeClass('hidden-element');
    renderLiveMoveNotation();

    const reasonSuffix = reason ? ` (${String(reason).replace(/_/g, ' ')})` : '';
    let label = '🤝 Draw';
    if (result === 'win') label = '🏆 Victory';
    else if (result === 'loss') label = '💀 Defeat';
    else if (result === 'white_win') label = '🏆 White Wins';
    else if (result === 'black_win') label = '🏆 Black Wins';

    $('#game-phase').text(`Status: ${label}${reasonSuffix}`);
    showToast(`Match Completed: ${label}${reasonSuffix}`, (result === 'win' || result === 'white_win' || result === 'black_win') ? 'success' : 'info');

    EventBus.emit('gameEnd', { result, reason });
    localStorage.removeItem(STORAGE_KEY);
}

function resetMatchEnvironment() {
    clearAllTimers();
    clearPendingPremoves();
    clearSquareSelection();
    clearChallengeQueryFromUrl();
    pendingChallengeInvite = null;
    createdChallengeMatchId = null;

    closeP2PSocketCleanly();
    game.reset();
    analysisGame.reset();
    if (board) { board.start(false); board.orientation('white'); }
    analysisMovesList = [];
    analysisCurrentIndex = -1;
    gameResultSettled = false;
    isAnalysisMode = false;
    isReplayMode = false;
    isVaultMatch = false;
    cubeMultiplier = 1;
    cubeOwner = null;
    pendingCubeOffer = false;
    pendingCubeSent = false;
    pendingDrawOffer = false;
    pendingDrawOfferFromOpponent = false;
    pendingTakebackOfferFromOpponent = false;
    pendingTakebackSent = false;
    pendingRematchOffer = false;
    isInQueue = false;
    isQueuedInVault = false;
    activeMatchId = null;
    activeInitialFen = null;
    activeBountyMeta = null;
    currentPredictionPool = null;
    mySpectatorBets = { 1: 0, 2: 0, 3: 0, claimed: false };
    isMatchActive = false;
    isSpectator = false;
    opponentWallet = null;
    opponentUsername = "Opponent";
    lastTimeoutClaimAt = 0;
    setChatEnabled(false);

    $('#combat-chat-heading').text('💬 Combat Comms');
    $('#chat-text-input').attr('placeholder', 'Transmit message...');
    fairPlayHiddenSince = null;
    fairPlayBlurredSince = null;
    $('#challenge-link-display, #spectator-banner, #bounty-match-banner, #spectator-prediction-panel, #gladiator-cut-badge, #tx-status-badge, #engine-best-move-badge, #cube-multiplier-badge, #fairplay-report-card, #btn-flag-fairplay').addClass('hidden-element');
    $('#analysis-eval-gauge').addClass('hidden-eval');
    $('#analysis-controls, #analysis-moves-panel, #post-game-controls').addClass('hidden-element');
    $('#match-settings-box, #live-action-controls').removeClass('hidden-element');
    $('#takeback-offer-prompt, #draw-offer-prompt, #cube-offer-prompt').addClass('hidden-element');
    $('#btn-abort').prop('disabled', true).text("Abort Match");
    $('#btn-double-cube').addClass('hidden-element').prop('disabled', true).text("🎲 Double (2x)");
    $('#btn-takeback').prop('disabled', true).text("↩️ Takeback");
    $('#btn-resign, #btn-draw').prop('disabled', true);
    $('#game-phase').text("Status: Idle");
    $('#btn-view-analysis, #btn-rematch').removeClass('hidden-element');
    $('#opening-name-badge').text("Starting Position");
    $('#notation-list-box').empty();

    updateProfileRatingsDisplay();
    resetClocksToSelectedFormat();
    updateCapturedPiecesAndMaterial();
    clearMoveHighlights();
    hidePromotionSelector();
    localStorage.removeItem(STORAGE_KEY);
    forceResetQueueUI();
}

function handleFindMatchButtonClick() {
    if (pendingChallengeInvite) {
        acceptPendingPaidChallenge();
        return;
    }
    if (currentMode === 'solo') {
        startSoloMatch();
        return;
    }
    if (currentMode === '2p') {
        if (isPaidMode) {
            if (userWalletAddress === null) {
                showToast("Please connect your Web3 wallet first.", "warn");
                connectWeb3Wallet();
                return;
            }
            var stake = normalizeStake($('#stake-amount-input').val());
            if (!stake) {
                showToast('Enter a valid wager (max ' + MAX_STAKE_ZKLTC + ' zkLTC).', "error");
                return;
            }
            const useVault = contractSupportsV2Vault && $('#toggle-vault-mode').is(':checked');
            if (useVault) {
                initiateVaultMatchmaking(stake, $('#time-control-select').val() || 'blitz', getSidePreferenceValue());
            } else {
                initiateChainMatchmaking(stake, getTimeControlValue(), getSidePreferenceValue());
            }
        } else {
            initiateFreeMatchmaking();
        }
    } else if (currentMode === 'tourney') {
        initiateTournamentJoin();
    }
}

function forceResetQueueUI() {
    isInQueue = false;
    isQueuedInVault = false;
    if (queuePollingInterval) clearInterval(queuePollingInterval);
    if (queueTimeout) clearTimeout(queueTimeout);
    const useVault = contractSupportsV2Vault && $('#toggle-vault-mode').is(':checked');
    const defaultLabel = currentMode === 'solo'
        ? "START ENGINE MATCH"
        : (currentMode === 'tourney'
            ? (isPaidMode ? "JOIN TOURNAMENT" : "JOIN FREE TOURNAMENT")
            : (isPaidMode
                ? (useVault ? "⚡ INSTANT VAULT MATCH" : "JOIN MATCHMAKING QUEUE")
                : "FIND FREE MATCH"));

    $('#btn-find-match')
        .removeClass('hidden-element')
        .prop('disabled', false)
        .text(pendingChallengeInvite ? `ACCEPT CHALLENGE (${pendingChallengeInvite.stake} zkLTC)` : defaultLabel)
        .off('click')
        .on('click', handleFindMatchButtonClick);

    $('#btn-cancel-queue').addClass('hidden-element');
}

async function cancelQueue() {
    if (isQueuedInVault) {
        if (p2pSocket && p2pSocket.readyState === WebSocket.OPEN) {
            p2pSocket.send(JSON.stringify({ type: 'CANCEL_VAULT_QUEUE' }));
        }
        forceResetQueueUI();
        showToast("Left Instant Session Vault queue.", "info");
        return;
    }
    if (!isPaidMode) {
        if (p2pSocket && p2pSocket.readyState === WebSocket.OPEN) {
            p2pSocket.send(JSON.stringify({ type: 'CANCEL_FREE_QUEUE' }));
        }
        forceResetQueueUI();
        showToast("Left matchmaking queue.", "info");
        return;
    }
    if (!userWalletAddress || !signer) { forceResetQueueUI(); return; }
    const stake = queuedStake || parseFloat($('#stake-amount-input').val()) || 0.01;
    const tcValue = (queuedTc !== undefined && queuedTc !== null) ? queuedTc : getTimeControlValue();
    const escrow = new ethers.Contract(CONTRACT_ADDRESS, getActiveContractAbi(), signer);
    try {
        const tx = await escrow.cancelQueue(ethers.utils.parseEther(stake.toString()), tcValue);
        showToast("Cancelling queue & refunding stake...", "info");
        await tx.wait();
        showToast("Queue cancelled. Stake refunded in full!", "success");
        forceResetQueueUI();
    } catch (err) {
        forceResetQueueUI();
    }
}

function setupAnalysisNavigation() {
    $('#btn-view-analysis').click(function () {
        isAnalysisMode = true;
        analysisMovesList = game.history();
        analysisCurrentIndex = analysisMovesList.length - 1;
        analysisGame.load(game.fen());

        $('#analysis-eval-gauge').removeClass('hidden-eval');
        $('#analysis-controls, #analysis-moves-panel').removeClass('hidden-element');
        $('#match-settings-box').addClass('hidden-element');

        renderLiveMoveNotation();
        calculateSimulatedEvaluation(analysisGame.fen());
        showToast("Interactive Analysis active: tap or click pieces to test variations!", "info", 3500);
        $(this).addClass('hidden-element');
    });

    $('#btn-nav-first').click(() => {
        if (!gameResultSettled && !isSpectator) return;
        isAnalysisMode = true;
        analysisCurrentIndex = -1;
        resetChessToMatchStart(analysisGame);
        board.position(activeInitialFen || 'start', false);
        clearMoveHighlights();
        updateCheckHighlight();
        updateCapturedPiecesAndMaterial();
        updateOpeningExplorerBadge([]);
        calculateSimulatedEvaluation(activeInitialFen || 'start');
        $('.notation-move-cell').removeClass('active-move');
    });

    $('#btn-nav-prev').click(() => {
        if (!gameResultSettled && !isSpectator) return;
        isAnalysisMode = true;
        if (analysisCurrentIndex >= 0) {
            analysisCurrentIndex--;
            if (analysisCurrentIndex === -1) {
                resetChessToMatchStart(analysisGame);
                board.position(activeInitialFen || 'start', false);
                clearMoveHighlights();
                updateCheckHighlight();
                updateCapturedPiecesAndMaterial();
                updateOpeningExplorerBadge([]);
                calculateSimulatedEvaluation(activeInitialFen || 'start');
                $('.notation-move-cell').removeClass('active-move');
            } else {
                displayHistoricalMoveIndex();
            }
        }
    });

    $('#btn-nav-next').click(() => {
        if (!gameResultSettled && !isSpectator) return;
        isAnalysisMode = true;
        if (analysisCurrentIndex < analysisMovesList.length - 1) {
            analysisCurrentIndex++;
            displayHistoricalMoveIndex();
        }
    });

    $('#btn-nav-last').click(() => {
        if (!gameResultSettled && !isSpectator) return;
        if (isSpectator && !gameResultSettled) {
            isAnalysisMode = false;
            analysisCurrentIndex = analysisMovesList.length - 1;
            board.position(game.fen(), false);
            clearSquareSelection();
            const lm = game.history({ verbose: true }).pop();
            if (lm) highlightLastMove(lm.from, lm.to);
            else clearMoveHighlights();
            updateCheckHighlight();
            updateCapturedPiecesAndMaterial();
            renderLiveMoveNotation();
            return;
        }
        isAnalysisMode = true;
        if (analysisMovesList.length > 0) {
            analysisCurrentIndex = analysisMovesList.length - 1;
            displayHistoricalMoveIndex();
        }
    });

    $(document).keydown(function (e) {
        if ($('#analysis-moves-panel').hasClass('hidden-element')) return;
        if (!gameResultSettled && !isSpectator) return;
        if (e.target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;
        if (e.key === 'ArrowLeft') $('#btn-nav-prev').click();
        else if (e.key === 'ArrowRight') $('#btn-nav-next').click();
    });
}

function setChatEnabled(enabled) {
    $('#chat-text-input, #btn-send-chat, .preset-phrase, .preset-emoji').prop('disabled', !enabled);
}

function appendMessage(sender, text) {
    var chatBox = $('#chat-messages-box');
    chatBox.append(`<div class="user-msg"><span class="sender">${sanitizeHTML(sender)}:</span> ${sanitizeHTML(text)}</div>`);
    chatBox.scrollTop(chatBox[0].scrollHeight);
}

function appendSpectatorMessage(sender, text) {
    var chatBox = $('#chat-messages-box');
    chatBox.append(`<div class="spectator-msg"><span class="sender">👁️ ${sanitizeHTML(sender)}:</span> ${sanitizeHTML(text)}</div>`);
    chatBox.scrollTop(chatBox[0].scrollHeight);
}

function appendSystemMessage(text, isWarning) {
    var chatBox = $('#chat-messages-box');
    chatBox.append(`<div class="${isWarning ? "warning-msg" : "system-msg"}">${sanitizeHTML(text)}</div>`);
    chatBox.scrollTop(chatBox[0].scrollHeight);
}

function showRematchButtons() {
    const chatBox = $('#chat-messages-box');
    const btnContainer = $('<div style="display:flex; gap:8px; margin:6px 0;"></div>');
    const acceptBtn = $('<button style="background:#10b981; flex:1;">Accept Rematch</button>');
    const declineBtn = $('<button class="btn-danger" style="flex:1;">Decline</button>');
    acceptBtn.click(() => {
        if (p2pSocket && p2pSocket.readyState === WebSocket.OPEN) {
            p2pSocket.send(JSON.stringify({ type: 'REMATCH_RESPONSE', accepted: true, sessionId: mySessionId }));
        }
        btnContainer.remove();
        setTimeout(() => startNewRematch(), 160);
    });
    declineBtn.click(() => {
        if (p2pSocket && p2pSocket.readyState === WebSocket.OPEN) {
            p2pSocket.send(JSON.stringify({ type: 'REMATCH_RESPONSE', accepted: false, sessionId: mySessionId }));
        }
        btnContainer.remove();
    });
    btnContainer.append(acceptBtn, declineBtn);
    chatBox.append(btnContainer);
    chatBox.scrollTop(chatBox[0].scrollHeight);
}

function startNewRematch() {
    const wasVault = isVaultMatch;
    const nextSidePref = (myAssignedColor === 'w') ? 1 : 0;
    $('#side-pref-container input[value="' + nextSidePref + '"]').prop('checked', true);

    resetMatchEnvironment();
    var stake = $('#stake-amount-input').val() || 0.01;
    if (isPaidMode) {
        if (wasVault && contractSupportsV2Vault) {
            initiateVaultMatchmaking(stake, $('#time-control-select').val() || 'blitz', nextSidePref);
        } else {
            initiateChainMatchmaking(stake, getTimeControlValue(), nextSidePref);
        }
    } else {
        initiateFreeMatchmaking(nextSidePref);
    }
}

function startSoloMatch() {
    let pref = getSidePreferenceValue();
    if (pref === 2) pref = Math.random() < 0.5 ? 0 : 1;
    myAssignedColor = pref === 0 ? 'w' : 'b';

    opponentWallet = null;
    opponentUsername = "LitEngine (" + $('#bot-difficulty-select').val().toUpperCase() + ")";
    updateProfileRatingsDisplay();
    board.orientation(myAssignedColor === 'w' ? 'white' : 'black');
    isMatchActive = true;
    isAuthenticated = true;
    isAnalysisMode = false;
    isReplayMode = false;
    gameResultSettled = false;
    game.reset();
    analysisGame.reset();
    board.start(false);
    clearMoveHighlights();
    resetClocksToSelectedFormat();
    updateCapturedPiecesAndMaterial();
    renderLiveMoveNotation();
    $('#match-settings-box').addClass('hidden-element');
    $('#analysis-moves-panel').removeClass('hidden-element');
    $('#live-action-controls').removeClass('hidden-element');
    appendSystemMessage("🤖 Engine match initialized vs " + opponentUsername, false);
    EventBus.emit('gameStart');

    runChessClockEngine();
    updateTurnStatusDisplay();

    if (myAssignedColor === 'b') setTimeout(executeBotTurn, 400);
}

function setupUIPerMode() {
    $('#solo-difficulty-container, #tournament-input-container, #side-pref-container, #tourney-standings-box').addClass('hidden-element');
    $('#payment-toggle-container').removeClass('hidden-element');
    $('#chat-messages-box').empty();

    if (currentMode === 'solo') {
        $('#mode-title-display').text('🤖 Alpha-Beta Engine Arena');
        $('#solo-difficulty-container, #side-pref-container').removeClass('hidden-element');
        $('#payment-toggle-container').addClass('hidden-element');
        isPaidMode = false;
        $('#staking-ui-container').addClass('disabled-ui');
    } else if (currentMode === 'tourney') {
        $('#mode-title-display').text('🏆 Tournament Arena Hub');
        $('#tournament-input-container, #tourney-standings-box').removeClass('hidden-element');
        isPaidMode = $('#toggle-paid-mode').is(':checked');
        $('#staking-ui-container').toggleClass('disabled-ui', !isPaidMode);
    } else {
        $('#mode-title-display').text('⚔️ Two Players Escrow Arena');
        $('#side-pref-container').removeClass('hidden-element');
        isPaidMode = $('#toggle-paid-mode').is(':checked');
        $('#staking-ui-container').toggleClass('disabled-ui', !isPaidMode);
    }
    updateVaultAvailabilityUI();
    forceResetQueueUI();
    updateProfileRatingsDisplay();
    updateFloatingControls();
}

function updateFloatingControls() {
    var $fc = $('#floating-controls');
    var inArena = $('#arena-app-wrapper').is(':visible');
    var mobileSheetOpen = !$('#settings-panel').hasClass('hidden-element') || !$('#challenge-link-display').hasClass('hidden-element');
    if (inArena) {
        $fc.removeClass('hidden-element');
        $('#btn-create-challenge, #mob-more-create-challenge').toggleClass('hidden-element', currentMode === 'solo');
    } else {
        if (!mobileSheetOpen) $fc.addClass('hidden-element');
        $('#mob-more-create-challenge').addClass('hidden-element');
    }
}

// ============================================================================
// 18. BOOTSTRAP
// ============================================================================
EventBus.on('moveMade', (d) => soundManager.play(d && d.captured ? 'capture' : 'move'));
EventBus.on('check', () => soundManager.play('check'));
EventBus.on('castle', () => soundManager.play('castle'));
EventBus.on('promotion', () => soundManager.play('promotion'));
EventBus.on('notification', () => soundManager.play('notification'));
EventBus.on('gameEnd', () => soundManager.play('gameEnd'));
EventBus.on('gameStart', () => soundManager.play('gameStart'));

$(document).ready(function () {
    $('body').append(`
        <div id="promotion-selector" class="promotion-backdrop hidden-element">
            <div class="promotion-card">
                <div class="promotion-title">Promote Pawn</div>
                <div class="promotion-options">
                    <button type="button" class="promo-choice-btn" id="promo-btn-q" title="Queen"><img id="promo-queen" alt="Queen" /></button>
                    <button type="button" class="promo-choice-btn" id="promo-btn-r" title="Rook"><img id="promo-rook" alt="Rook" /></button>
                    <button type="button" class="promo-choice-btn" id="promo-btn-b" title="Bishop"><img id="promo-bishop" alt="Bishop" /></button>
                    <button type="button" class="promo-choice-btn" id="promo-btn-n" title="Knight"><img id="promo-knight" alt="Knight" /></button>
                </div>
                <button type="button" id="promo-cancel-btn" class="btn-secondary promo-cancel-btn">Cancel</button>
            </div>
        </div>
    `);

    $('#promo-btn-q').click(() => { if (pendingPromotion) pendingPromotion.callback('q'); });
    $('#promo-btn-r').click(() => { if (pendingPromotion) pendingPromotion.callback('r'); });
    $('#promo-btn-b').click(() => { if (pendingPromotion) pendingPromotion.callback('b'); });
    $('#promo-btn-n').click(() => { if (pendingPromotion) pendingPromotion.callback('n'); });
    $('#promo-cancel-btn').click(() => { hidePromotionSelector(); clearSquareSelection(); });
    $('#promotion-selector').click(function (e) { if (e.target === this) { hidePromotionSelector(); clearSquareSelection(); } });

    // Session Vault modal bindings
    $('#btn-open-vault-home, #btn-open-vault-arena').click(openVaultModal);
    $('#btn-close-vault-modal').click(() => $('#vault-modal').addClass('hidden-element'));
    $('#vault-modal').click(function (e) { if (e.target === this) $(this).addClass('hidden-element'); });
    $('#btn-vault-deposit').click(handleVaultDeposit);
    $('#btn-vault-withdraw').click(handleVaultWithdraw);
    $('#btn-vault-authorize-session').click(handleAuthorizeVaultSession);
    $('#btn-vault-revoke-session').click(handleRevokeVaultSession);
    $('#toggle-vault-mode').change(() => forceResetQueueUI());

    // Doubling Cube action bindings
    $('#btn-double-cube').click(() => {
        if (!isMatchActive || !isVaultMatch || gameResultSettled || pendingCubeSent || pendingCubeOffer) return;
        if (p2pSocket && p2pSocket.readyState === WebSocket.OPEN) {
            p2pSocket.send(JSON.stringify({ type: 'CUBE_OFFER', sessionId: mySessionId }));
        }
    });
    $('#btn-accept-cube').click(() => {
        if (p2pSocket && p2pSocket.readyState === WebSocket.OPEN) {
            p2pSocket.send(JSON.stringify({ type: 'CUBE_RESPONSE', accepted: true, sessionId: mySessionId }));
        }
        $('#cube-offer-prompt').addClass('hidden-element');
    });
    $('#btn-drop-cube').click(() => {
        if (p2pSocket && p2pSocket.readyState === WebSocket.OPEN) {
            p2pSocket.send(JSON.stringify({ type: 'CUBE_RESPONSE', accepted: false, sessionId: mySessionId }));
        }
        $('#cube-offer-prompt').addClass('hidden-element');
        pendingCubeOffer = false;
    });

    // Spectator Prediction Pool bindings
    $('.spec-outcome-card').click(function () {
        const outVal = parseInt($(this).data('outcome'), 10);
        if ([1, 2, 3].includes(outVal)) {
            selectedBetOutcome = outVal;
            updateSelectedOutcomeButtonLabel();
        }
    });
    $('.spec-preset-btn').click(function () {
        $('#spec-bet-amount-input').val($(this).data('amt'));
    });
    $('#btn-place-spec-bet').click(placeSpectatorPredictionBet);
    $('#btn-claim-spec-winnings').click(claimSpectatorPoolWinnings);

    // Custom-FEN Open Position Bounties bindings
    $('#btn-open-bounties-home, #btn-open-bounties-arena').click(openBountiesModal);
    $('#btn-close-bounties-modal').click(() => $('#bounties-modal').addClass('hidden-element'));
    $('#bounties-modal').click(function (e) { if (e.target === this) $(this).addClass('hidden-element'); });
    $('#bounty-tab-browse').click(() => switchBountiesTab('browse'));
    $('#bounty-tab-create').click(() => switchBountiesTab('create'));
    $('#bounty-preset-select').change(function () {
        const key = $(this).val();
        const preset = BOUNTY_PRESET_POSITIONS[key];
        if (preset) {
            bountyCreatePreviewOrientation = null;
            $('#bounty-title-input').val(preset.title);
            $('#bounty-fen-input').val(preset.fen);
            $('#bounty-creator-color').val(preset.creatorColor);
            validateBountyFenInput();
        }
    });
    $('#bounty-fen-input').on('input', validateBountyFenInput);
    $('#bounty-creator-color').change(() => {
        bountyCreatePreviewOrientation = null;
        updateBountyCreatePreview();
    });
    $('#btn-flip-bounty-create-preview').click(() => {
        const creatorCol = $('#bounty-creator-color').val() === 'b' ? 'b' : 'w';
        const current = bountyCreatePreviewOrientation || creatorCol;
        bountyCreatePreviewOrientation = current === 'w' ? 'b' : 'w';
        updateBountyCreatePreview();
    });
    $('#btn-submit-bounty').click(handleCreatePositionBounty);

    $(document).on('click', '.btn-zoom-bounty', function () {
        const bId = String($(this).data('bounty-id') || '').toLowerCase();
        const found = (cachedBountiesData.active || []).find(x => String(x.bountyId).toLowerCase() === bId);
        if (found) openBountyZoomModal(found);
    });
    $('#btn-close-bounty-zoom').click(() => $('#bounty-zoom-modal').addClass('hidden-element'));
    $('#bounty-zoom-modal').click(function (e) { if (e.target === this) $(this).addClass('hidden-element'); });
    $('#btn-bounty-zoom-flip').click(() => {
        bountyZoomOrientation = bountyZoomOrientation === 'w' ? 'b' : 'w';
        renderBountyZoomBoard();
    });
    $('#btn-bounty-zoom-copy').click(() => {
        if (activeBountyZoomData && activeBountyZoomData.fen) {
            navigator.clipboard.writeText(activeBountyZoomData.fen);
            showToast("Bounty FEN copied to clipboard!", "success", 2000);
        }
    });
    $('#btn-bounty-zoom-challenge').click(() => {
        if (activeBountyZoomData && activeBountyZoomData.bountyId) {
            $('#bounty-zoom-modal').addClass('hidden-element');
            handleChallengePositionBounty(activeBountyZoomData.bountyId);
        }
    });

    $(document).on('click', '.btn-challenge-bounty', function () {
        handleChallengePositionBounty($(this).data('bounty-id'));
    });
    $(document).on('click', '.btn-cancel-bounty', function () {
        handleCancelPositionBounty($(this).data('bounty-id'), this);
    });
    $(document).on('click', '.btn-copy-bounty-fen', function () {
        navigator.clipboard.writeText($(this).data('fen') || '');
        showToast("Bounty FEN copied to clipboard!", "success", 2000);
    });
    $(document).on('click', '#btn-bounty-duel-accept', () => {
        if (activeBountyDuel && lobbySocket && lobbySocket.readyState === WebSocket.OPEN) {
            $('#btn-bounty-duel-accept').prop('disabled', true).text('Launching...');
            lobbySocket.send(JSON.stringify({ type: 'BOUNTY_DUEL_RESPOND', duelId: activeBountyDuel.duelId, accepted: true }));
        }
    });
    $(document).on('click', '#btn-bounty-duel-decline', () => {
        if (activeBountyDuel && lobbySocket && lobbySocket.readyState === WebSocket.OPEN) {
            lobbySocket.send(JSON.stringify({ type: 'BOUNTY_DUEL_RESPOND', duelId: activeBountyDuel.duelId, accepted: false }));
        }
        clearBountyDuelBanner();
    });
    $(document).on('click', '#btn-bounty-duel-cancel', () => {
        if (activeBountyDuel && lobbySocket && lobbySocket.readyState === WebSocket.OPEN) {
            lobbySocket.send(JSON.stringify({ type: 'BOUNTY_DUEL_CANCEL', duelId: activeBountyDuel.duelId }));
        }
        clearBountyDuelBanner();
    });

    loadSettings();
    setupUsernameModalHandlers();
    bindFairPlayTelemetryListeners();
    injectFairPlayUiElements();
    connectLobbyTelemetrySocket();
    setInterval(connectLobbyTelemetrySocket, 12000);
    setInterval(() => {
        if (userWalletAddress) {
            checkClaimablePayoutBalance(true);
            if (contractSupportsV2Vault) refreshVaultStatus();
        }
    }, 45000);

    soundManager.bindUnlockListeners();
    ['move', 'capture', 'check', 'castle', 'promotion', 'notification', 'gameStart', 'gameEnd'].forEach(s => {
        soundManager.loadSound(s, [`public/sounds/${s}.mp3`, `sounds/${s}.mp3`]);
    });

    const injectedEth = getInjectedEthereumProvider();
    if (injectedEth) bindProviderLifecycleListeners(injectedEth);

    let boardResizeTimer = null;
    $(window).on('resize orientationchange', () => {
        if (!board) return;
        clearTimeout(boardResizeTimer);
        boardResizeTimer = setTimeout(() => { board.resize(); reapplyBoardHighlights(); }, 120);
    });

    $('#btn-flip-board').click(() => { if (board) { board.flip(); reapplyBoardHighlights(); } });
    $('#btn-copy-pgn').click(() => {
        if (isLiveMultiplayerMatchForTelemetry()) sendFairPlayTelemetry('PGN_COPY', 0);
        navigator.clipboard.writeText(game.pgn() || "No moves played yet.");
        showToast("PGN copied to clipboard!", "success");
    });
    $('#btn-copy-fen').click(() => {
        if (isLiveMultiplayerMatchForTelemetry()) sendFairPlayTelemetry('FEN_COPY', 0);
        const activeChess = isAnalysisMode ? analysisGame : game;
        navigator.clipboard.writeText(activeChess.fen());
        showToast("FEN copied to clipboard!", "success");
    });
    $('#btn-clear-premove').click(() => clearPendingPremoves());
    $('#btn-claim-payout').click(() => claimFailedPayoutOnChain());

    $('#btn-toggle-settings').click(() => $('#settings-panel').toggleClass('hidden-element'));
    $('#sound-toggle').change(function () {
        soundManager.enabled = $(this).is(':checked');
        localStorage.setItem('litchess_soundEnabled', soundManager.enabled);
    });
    $('#piece-theme-select').change(function () { applyPieceTheme($(this).val()); });
    $('#board-theme-select').change(function () { applyBoardTheme($(this).val()); });

    $('.mode-btn').click(function () {
        currentMode = $(this).data('mode');
        setupUIPerMode();
        $('#home-view-container').addClass('hidden-element');
        $('#arena-app-wrapper').removeClass('hidden-element');
        if (board === null) initChessboard();
        else { board.resize(); reapplyBoardHighlights(); }
        updateFloatingControls();
    });

    $('#toggle-paid-mode').change(function () {
        isPaidMode = $(this).is(':checked');
        $('#staking-ui-container').toggleClass('disabled-ui', !isPaidMode);
        $('#paid-label-text').toggleClass('active-text', isPaidMode);
        $('#free-label-text').toggleClass('active-text', !isPaidMode);
        updateVaultAvailabilityUI();
        forceResetQueueUI();
    });

    $('#btn-send-chat').click(() => {
        var rawInput = $('#chat-text-input').val().trim();
        if (!rawInput) return;
        if (isSpectator) {
            appendSpectatorMessage(myUsername, rawInput);
            if (p2pSocket && p2pSocket.readyState === WebSocket.OPEN) {
                p2pSocket.send(JSON.stringify({ type: 'SPECTATOR_CHAT', text: rawInput, sender: myUsername }));
            }
        } else {
            appendMessage(myUsername, rawInput);
            if (p2pSocket && p2pSocket.readyState === WebSocket.OPEN) {
                p2pSocket.send(JSON.stringify({ type: 'CHAT_MESSAGE', sessionId: mySessionId, text: rawInput }));
            }
        }
        $('#chat-text-input').val('');
    });
    $('#chat-text-input').keypress(e => { if (e.which === 13) $('#btn-send-chat').click(); });
    $('.preset-phrase, .preset-emoji').click(function () {
        $('#chat-text-input').val($(this).text());
        $('#btn-send-chat').click();
    });

    $('#btn-abort').click(() => requestMatchAbort());

    $('#btn-takeback').click(() => {
        if (gameResultSettled || !isMatchActive || isSpectator) return;
        if (currentMode === 'solo') {
            if (isBotThinking) return;
            const plies = (game.turn() === myAssignedColor) ? 2 : 1;
            if (game.history().length < plies) { showToast("No move to take back.", "warn"); return; }
            for (let i = 0; i < plies; i++) game.undo();
            clearSquareSelection();
            board.position(game.fen(), false);
            const hist = game.history({ verbose: true });
            if (hist.length > 0) highlightLastMove(hist[hist.length - 1].from, hist[hist.length - 1].to);
            else clearMoveHighlights();
            updateCheckHighlight();
            updateCapturedPiecesAndMaterial();
            renderLiveMoveNotation();
            updateLifecycleButtons();
            updateTurnStatusDisplay();
            EventBus.emit('moveMade', { captured: false });
            appendSystemMessage("↩️ Move taken back.", false);
            showToast("Move taken back.", "info", 2000);
            return;
        }
        if (pendingTakebackSent || pendingTakebackOfferFromOpponent) return;
        if (isPaidMode && !isAuthenticated) return;
        const minPlies = (game.turn() === myAssignedColor) ? 2 : 1;
        if (game.history().length < minPlies) { showToast("No move available to take back yet.", "warn"); return; }
        if (p2pSocket && p2pSocket.readyState === WebSocket.OPEN) {
            pendingTakebackSent = true;
            updateLifecycleButtons();
            p2pSocket.send(JSON.stringify({ type: 'TAKEBACK_OFFER', sessionId: mySessionId }));
        }
    });

    $('#btn-accept-takeback').click(() => {
        if (p2pSocket && p2pSocket.readyState === WebSocket.OPEN) {
            p2pSocket.send(JSON.stringify({ type: 'TAKEBACK_RESPONSE', accepted: true, sessionId: mySessionId }));
        }
        $('#takeback-offer-prompt').addClass('hidden-element');
        pendingTakebackOfferFromOpponent = false;
        updateLifecycleButtons();
    });

    $('#btn-decline-takeback').click(() => {
        if (p2pSocket && p2pSocket.readyState === WebSocket.OPEN) {
            p2pSocket.send(JSON.stringify({ type: 'TAKEBACK_RESPONSE', accepted: false, sessionId: mySessionId }));
        }
        $('#takeback-offer-prompt').addClass('hidden-element');
        pendingTakebackOfferFromOpponent = false;
        updateLifecycleButtons();
    });

    $('#btn-resign').click(() => {
        if (!gameResultSettled && game.history().length >= 2 && isMatchActive) {
            appendSystemMessage(`🏳️ ${myUsername} resigned.`, true);
            if (p2pSocket && p2pSocket.readyState === WebSocket.OPEN) {
                p2pSocket.send(JSON.stringify({ type: 'RESIGN', sessionId: mySessionId }));
            }
            handleMatchCompletion('loss', 'resignation');
        }
    });
    $('#btn-draw').click(() => {
        if (!gameResultSettled && game.history().length >= 2 && isMatchActive && currentMode !== 'solo' && !isSpectator) {
            pendingDrawOffer = true;
            p2pSocket.send(JSON.stringify({ type: 'DRAW_OFFER', sessionId: mySessionId }));
            showToast("Draw offer transmitted to opponent.", "info");
        }
    });
    $('#btn-accept-draw').click(() => {
        if (p2pSocket && p2pSocket.readyState === WebSocket.OPEN) {
            p2pSocket.send(JSON.stringify({ type: 'DRAW_RESPONSE', accepted: true, sessionId: mySessionId }));
        }
        $('#draw-offer-prompt').addClass('hidden-element');
        pendingDrawOfferFromOpponent = false;
        handleMatchCompletion('draw', 'mutual_agreement');
    });
    $('#btn-decline-draw').click(() => {
        if (p2pSocket && p2pSocket.readyState === WebSocket.OPEN) {
            p2pSocket.send(JSON.stringify({ type: 'DRAW_RESPONSE', accepted: false, sessionId: mySessionId }));
        }
        $('#draw-offer-prompt').addClass('hidden-element');
        pendingDrawOfferFromOpponent = false;
    });

    $('#btn-new-game').click(() => resetMatchEnvironment());
    $('#btn-return-menu, #btn-return-menu-top').click(() => {
        resetMatchEnvironment();
        $('#arena-app-wrapper').addClass('hidden-element');
        $('#home-view-container').removeClass('hidden-element');
        updateFloatingControls();
        connectLobbyTelemetrySocket();
    });
    $('#btn-rematch').click(() => {
        if (currentMode === 'solo') startSoloMatch();
        else if (gameResultSettled && p2pSocket && p2pSocket.readyState === WebSocket.OPEN) {
            p2pSocket.send(JSON.stringify({ type: 'REMATCH_OFFER', sessionId: mySessionId }));
            showToast("Rematch offer sent!", "info");
        }
    });
    $('#btn-cancel-queue').click(() => cancelQueue());
    $('#btn-reconnect').click(() => strengthenReconnection());

    $('.tier-btn').click(function () {
        $('.tier-btn').removeClass('selected-tier');
        $(this).addClass('selected-tier');
        $('#stake-amount-input').val($(this).data('amount'));
    });

    setupAnalysisNavigation();
    resetClocksToSelectedFormat();
    setChatEnabled(false);

    $('#btn-create-challenge').click(createChallengeLink);
    $('#btn-copy-challenge-link').click(() => {
        navigator.clipboard.writeText($('#challenge-link-text').text());
        showToast("Challenge URL copied to clipboard!", "success");
    });
    $('#btn-cancel-challenge').click(cancelCreatedChallengeLink);

    $('#time-control-select').change(function () {
        updateProfileRatingsDisplay();
        resetClocksToSelectedFormat();
        saveGameState();
    });

    $('#btn-connect-wallet-landing, #btn-connect-wallet-arena').click(function () {
        if (userWalletAddress === null) connectWeb3Wallet();
        else disconnectWeb3Wallet();
    });

    $('#btn-find-match').off('click').on('click', handleFindMatchButtonClick);

    // =========================================================================
    // MOBILE-ONLY BOTTOM NAVIGATION BAR & COLLAPSIBLE ARENA ⋯ MENU
    // =========================================================================
    function setMobileNavActive(tabKey) {
        $('#mobile-bottom-nav .mob-nav-btn').removeClass('active');
        if (tabKey) $(`#mobile-bottom-nav .mob-nav-btn[data-mob-nav="${tabKey}"]`).addClass('active');
    }

    function closeArenaMoreDrawer() {
        $('#arena-more-drawer').addClass('hidden-element');
        $('#btn-arena-more-toggle').removeClass('open');
    }

    function closeMobileSettingsSheet() {
        $('#settings-panel').addClass('hidden-element');
        if (!$('#arena-app-wrapper').is(':visible') && $('#challenge-link-display').hasClass('hidden-element')) {
            $('#floating-controls').addClass('hidden-element');
        }
        setMobileNavActive('play');
    }

    function toggleMobileSettingsSheet() {
        const $panel = $('#settings-panel');
        const willOpen = $panel.hasClass('hidden-element');
        closeArenaMoreDrawer();
        if (willOpen) {
            $('#floating-controls').removeClass('hidden-element');
            $panel.removeClass('hidden-element');
            setMobileNavActive('settings');
        } else {
            closeMobileSettingsSheet();
        }
    }

    function scrollElementIntoViewSmooth(selector) {
        const el = document.querySelector(selector);
        if (el && typeof el.scrollIntoView === 'function') {
            el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
    }

    $('#mob-nav-play').click(() => {
        closeArenaMoreDrawer();
        $('#settings-panel').addClass('hidden-element');
        $('#bounties-modal, #vault-modal, #moderation-inbox-modal, #player-profile-modal').addClass('hidden-element');
        setMobileNavActive('play');
        if ($('#arena-app-wrapper').is(':visible')) {
            scrollElementIntoViewSmooth('.board-panel');
        } else {
            const hero = document.getElementById('home-view-container');
            if (hero) hero.scrollTo({ top: 0, behavior: 'smooth' });
        }
    });

    $('#mob-nav-bounties').click(() => {
        closeArenaMoreDrawer();
        $('#settings-panel').addClass('hidden-element');
        setMobileNavActive('bounties');
        openBountiesModal();
    });

    $('#mob-nav-vault').click(() => {
        closeArenaMoreDrawer();
        $('#settings-panel').addClass('hidden-element');
        setMobileNavActive('vault');
        openVaultModal();
    });

    $('#mob-nav-hub').click(() => {
        closeArenaMoreDrawer();
        $('#settings-panel').addClass('hidden-element');
        $('#bounties-modal, #vault-modal').addClass('hidden-element');
        setMobileNavActive('hub');
        if (!$('#arena-app-wrapper').is(':visible')) {
            $('.mode-btn[data-mode="2p"]').click();
        }
        setTimeout(() => scrollElementIntoViewSmooth('.social-panel'), 90);
    });

    $('#mob-nav-settings').click(() => {
        toggleMobileSettingsSheet();
    });

    $('#btn-close-settings-mobile').click(() => {
        closeMobileSettingsSheet();
    });

    $('#btn-close-challenge-box-mobile').click(() => {
        $('#challenge-link-display').addClass('hidden-element');
    });

    // Reset active bottom nav highlight when modals close
    $('#btn-close-bounties-modal, #btn-close-vault-modal').click(() => {
        setMobileNavActive('play');
    });

    // Collapsible Arena ⋯ Drawer
    $('#btn-arena-more-toggle').click((e) => {
        e.stopPropagation();
        const $drawer = $('#arena-more-drawer');
        const opening = $drawer.hasClass('hidden-element');
        $drawer.toggleClass('hidden-element', !opening);
        $('#btn-arena-more-toggle').toggleClass('open', opening);
    });

    $('#mob-more-create-challenge').click(() => {
        closeArenaMoreDrawer();
        createChallengeLink();
    });
    $('#mob-more-copy-pgn').click(() => {
        closeArenaMoreDrawer();
        $('#btn-copy-pgn').click();
    });
    $('#mob-more-copy-fen').click(() => {
        closeArenaMoreDrawer();
        $('#btn-copy-fen').click();
    });
    $('#mob-more-bounties').click(() => {
        closeArenaMoreDrawer();
        openBountiesModal();
    });
    $('#mob-more-vault').click(() => {
        closeArenaMoreDrawer();
        openVaultModal();
    });
    $('#mob-more-moderation').click(() => {
        closeArenaMoreDrawer();
        if (window.LitSocial && typeof window.LitSocial.openModerationInbox === 'function') {
            window.LitSocial.openModerationInbox();
        }
    });
    $('#mob-more-settings').click(() => {
        toggleMobileSettingsSheet();
    });

    $(document).on('click', (e) => {
        if (!$(e.target).closest('#arena-more-menu-wrap').length) {
            closeArenaMoreDrawer();
        }
        if (
            window.innerWidth <= 600 &&
            !$('#settings-panel').hasClass('hidden-element') &&
            !$(e.target).closest('#settings-panel, #mob-nav-settings, #mob-more-settings, #btn-toggle-settings').length
        ) {
            closeMobileSettingsSheet();
        }
    });

    // Sync public contract config first, then reconnect wallet & check invite/restore state
    syncServerPublicConfig().finally(() => {
        autoReconnectWallet().finally(() => {
            const openedChallengeLink = checkForChallengeLink();
            if (!openedChallengeLink) restoreGameState();
        });
    });
});
