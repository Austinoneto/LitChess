/**
 * ============================================================================
 * LITCHESS INSTITUTIONAL ZERO-TRUST ORACLE & WEB SERVER (server.js) — V3 BUILD
 * ============================================================================
 * Capabilities:
 *  - Strict static asset allowlist & canonical path traversal protection
 *  - HTTP security headers (CSP, X-Frame-Options, nosniff) & Slowloris timeouts
 *  - Public read-only /api/config endpoint (syncs CONTRACT_ADDRESS & V2 flag)
 *  - Expiring 24h delegated session keys & cryptographic wallet enforcement
 *  - Non-Custodial Session Vault Instant Matchmaking (Zero-Popup EIP-712)
 *  - Elo-Calibrated Asymmetric Odds matching (fair wagers across Elo gaps)
 *  - Mid-Game Doubling Cube protocol (2x -> 4x -> 8x via dual EIP-712 sigs)
 *  - Hybrid Zero-Trust EIP-712 Co-Signed Settlement (resolveMatchBySignedState)
 *    with automatic 6-second Oracle fallback on disconnect/refusal
 *  - Automatic V2 vs V1 escrow contract detection (100% backward-compatible)
 *  - RPC-timeout-protected TransactionRelayer & Move-10 Prediction Pool lock
 * ============================================================================
 */

const http = require('http');
const https = require('https');
const WebSocket = require('ws');
const crypto = require('crypto');
const ethers = require('ethers');
const { Chess } = require('chess.js');
const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const { createSocialServer } = require('./social-server');

const localJsonStorageFallback = {
    async initStorage() {},
    async loadJSON(_key, filePath, fallback = null) {
        try {
            if (filePath && fs.existsSync(filePath)) {
                const raw = await fs.promises.readFile(filePath, 'utf8');
                if (raw && raw.trim()) return JSON.parse(raw);
            }
        } catch (err) {
            console.warn(`[STORAGE] Local read warning (${path.basename(filePath)}):`, err.message);
        }
        return fallback;
    },
    async saveJSON(_key, filePath, data) {
        const tmp = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        await fs.promises.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
        await fs.promises.rename(tmp, filePath);
    }
};

let externalStorage = localJsonStorageFallback;
try {
    const loaded = require('./storage');
    if (loaded && typeof loaded.saveJSON === 'function' && typeof loaded.loadJSON === 'function') {
        externalStorage = loaded;
        console.log('[STORAGE] Loaded external storage.js adapter.');
    } else {
        console.warn('[STORAGE] storage.js missing loadJSON/saveJSON — using local JSON fallback.');
    }
} catch (err) {
    console.warn('[STORAGE] Could not load ./storage.js (' + err.message + ') — using local JSON fallback.');
}

// =====================================================================
// 0. BUILT-IN .ENV AUTO-LOADER
// =====================================================================
(function loadDotEnv() {
    const candidates = [path.join(__dirname, '.env'), path.join(__dirname, '.env.txt')];
    for (const envPath of candidates) {
        if (fs.existsSync(envPath)) {
            try {
                const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
                for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed || trimmed.startsWith('#')) continue;
                    const eqIdx = trimmed.indexOf('=');
                    if (eqIdx === -1) continue;
                    const key = trimmed.slice(0, eqIdx).trim();
                    const val = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
                    if (key && !process.env[key]) {
                        process.env[key] = val;
                    }
                }
                console.log(`[CONFIG] Loaded environment variables from ${path.basename(envPath)}`);
                break;
            } catch (err) {
                console.warn(`[CONFIG] Could not read ${path.basename(envPath)}:`, err.message);
            }
        }
    }
})();

// =====================================================================
// 1. BLOCKCHAIN, EIP-712 & ORACLE CONFIGURATION
// =====================================================================
const RPC_URL = (process.env.RPC_URL || "https://rpc.testnet.liteforge.zeeve.net").trim();
const CONTRACT_ADDRESS = ethers.getAddress((process.env.CONTRACT_ADDRESS || "0xd5CD3c90eBF65052711a9d3215C71eb1a5f73CAE").trim());
const USERNAME_REGISTRY_ADDRESS = ethers.getAddress((process.env.USERNAME_REGISTRY_ADDRESS || "0x7ff44d488B5e75adF4ba35B9fbAca68ce9BE92AE").trim());

const provider = new ethers.JsonRpcProvider(RPC_URL);
let activeChainId = parseInt(process.env.CHAIN_ID || '4441', 10);
let isV2Contract = false;

const SERVER_PRIVATE_KEY = process.env.SERVER_PRIVATE_KEY;
if (!SERVER_PRIVATE_KEY) {
    console.error('FATAL: SERVER_PRIVATE_KEY is not set in .env or environment.');
    process.exit(1);
}
if (!/^0x[0-9a-fA-F]{64}$/.test(SERVER_PRIVATE_KEY)) {
    console.error('FATAL: SERVER_PRIVATE_KEY is malformed. Expected 0x + 64 hex chars.');
    process.exit(1);
}

const serverWallet = new ethers.Wallet(SERVER_PRIVATE_KEY, provider);
console.log('🔑 Oracle wallet loaded:', serverWallet.address);

// Unified V1 + V2 Escrow ABI
const CONTRACT_ABI = [
    // V1 + V2 Shared Functions
    "function resolveMatch(bytes32 _matchId, address _winner) external",
    "function serverAbortMatch(bytes32 _matchId) external",
    "function resolveTournament(bytes32 _tourneyId, address _winner) external",
    "function tournaments(bytes32) external view returns (bytes32 tourneyId, uint256 entryFee, uint256 totalPot, address creator, bool isActive)",
    "function tournamentParticipants(bytes32, address) external view returns (bool)",
    // V1 matches() getter
    "function matches(bytes32) external view returns (bytes32 matchId, address playerWhite, address playerBlack, uint256 wagerAmount, uint8 status, uint256 lastMoveTimestamp, uint8 timeControl)",
    // V2 Session Vault, Doubling Cube, EIP-712 Settlement & Prediction Pools
    "function vaultBalances(address) external view returns (uint256)",
    "function vaultSessions(address) external view returns (address delegate, uint256 maxPerMatchStake, uint256 maxSessionSpend, uint256 spentAmount, uint64 expiresAt, uint64 nonce, bool active)",
    "function startVaultMatch((bytes32 matchId, address playerWhite, address playerBlack, uint256 wagerWhite, uint256 wagerBlack, uint8 tc, uint64 deadline) p, bytes _sigWhite, bytes _sigBlack) external",
    "function escalateDoublingCube((bytes32 matchId, uint8 newMultiplier, uint256 additionalWhite, uint256 additionalBlack, uint64 deadline) p, bytes _sigWhite, bytes _sigBlack) external",
    "function resolveMatchBySignedState((bytes32 matchId, address winner, uint256 moveCount, bytes32 fenHash, uint8 cubeMultiplier) p, bytes _sigWhite, bytes _sigBlack) external",
    "function lockPredictionPool(bytes32 _matchId) external",
    "function predictionPools(bytes32) external view returns (uint256 totalWhite, uint256 totalBlack, uint256 totalDraw, bool locked, bool settled, uint8 winningOutcome)",
    "function gladiatorCutBps() external view returns (uint256)",
    "function spectatorFeeBps() external view returns (uint256)",
    "function bounties(bytes32) external view returns (bytes32 bountyId, address creator, bytes32 fenHash, uint256 rewardAmount, uint16 minElo, uint8 timeControl, uint64 deadline, bool active, bool claimed, address winner)",
    "function claimPositionBounty(bytes32 _bountyId, address _winner) external",
    "function owner() external view returns (address)"
];
const CONTRACT_V2_MATCH_ABI = [
    "function matches(bytes32) external view returns (bytes32 matchId, address playerWhite, address playerBlack, uint256 wagerWhite, uint256 wagerBlack, uint256 wagerAmount, uint8 status, uint256 lastMoveTimestamp, uint8 timeControl, bool fundedFromVault, uint8 cubeMultiplier)"
];

const escrowContract = new ethers.Contract(CONTRACT_ADDRESS, CONTRACT_ABI, serverWallet);
const escrowV2Reader = new ethers.Contract(CONTRACT_ADDRESS, CONTRACT_V2_MATCH_ABI, provider);

const USERNAME_REGISTRY_ABI = [
    "function getUsername(address _user) external view returns (string)"
];
const usernameRegistry = new ethers.Contract(USERNAME_REGISTRY_ADDRESS, USERNAME_REGISTRY_ABI, provider);

// Exact EIP-712 Type Definitions matching LitChessEscrowV2.sol
function getEip712Domain() {
    return {
        name: "LitChessEscrowV2",
        version: "2",
        chainId: activeChainId,
        verifyingContract: CONTRACT_ADDRESS
    };
}

const VAULT_MATCH_TYPES = {
    VaultMatchAgreement: [
        { name: 'matchId', type: 'bytes32' },
        { name: 'playerWhite', type: 'address' },
        { name: 'playerBlack', type: 'address' },
        { name: 'wagerWhite', type: 'uint256' },
        { name: 'wagerBlack', type: 'uint256' },
        { name: 'timeControl', type: 'uint8' },
        { name: 'deadline', type: 'uint64' }
    ]
};

const DOUBLING_CUBE_TYPES = {
    DoublingCubeAgreement: [
        { name: 'matchId', type: 'bytes32' },
        { name: 'newMultiplier', type: 'uint8' },
        { name: 'additionalWhite', type: 'uint256' },
        { name: 'additionalBlack', type: 'uint256' },
        { name: 'deadline', type: 'uint64' }
    ]
};

const STATE_SETTLEMENT_TYPES = {
    StateSettlement: [
        { name: 'matchId', type: 'bytes32' },
        { name: 'winner', type: 'address' },
        { name: 'moveCount', type: 'uint256' },
        { name: 'fenHash', type: 'bytes32' },
        { name: 'cubeMultiplier', type: 'uint8' }
    ]
};

const RESTRICTED_WORDS = ["fool", "idiot", "you're are crazy", "nonsense", "shit", "kill", "nigga", "cunt"];
const GENERIC_NAMES = new Set(['', 'player', 'guest', 'opponent', 'white', 'black', 'you', 'anon', 'anonymous']);

function ensureBytes32(id) {
    if (!id) return ethers.ZeroHash;
    let cleanId = id.toString().trim();
    if (!cleanId.startsWith('0x')) cleanId = '0x' + cleanId;
    if (cleanId.length > 66) cleanId = cleanId.slice(0, 66);
    return ethers.zeroPadValue(cleanId, 32);
}

function withTimeout(promise, ms, label = 'RPC call') {
    let timer;
    const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

function parseAndValidateSiweDelegateMessage(rawMessage, expectedWallet, expectedDelegate, expectedHost = '') {
    if (typeof rawMessage !== 'string' || rawMessage.length < 80 || rawMessage.length > 1600) return null;
    if (rawMessage.includes('\r')) return null;

    const lines = rawMessage.split('\n');
    if (lines.length < 11) return null;

    const domainMatch = /^([a-zA-Z0-9.-]+(?::\d{1,5})?) wants you to sign in with your Ethereum account:$/.exec(lines[0]);
    if (!domainMatch) return null;
    const domain = domainMatch[1].toLowerCase();

    // Domain binding check against WS request Host and configured ALLOWED_ORIGINS
    const allowedHosts = new Set();
    if (expectedHost) allowedHosts.add(String(expectedHost).trim().toLowerCase());
    if (typeof allowedOriginsSet !== 'undefined') {
        for (const orig of allowedOriginsSet) {
            try { allowedHosts.add(new URL(orig).host.toLowerCase()); } catch (_) {}
        }
    }
    if (allowedHosts.size > 0 && !allowedHosts.has(domain)) {
        return null;
    }

    const msgAddr = lines[1].trim();
    if (!ethers.isAddress(msgAddr) || msgAddr.toLowerCase() !== expectedWallet) return null;
    if (lines[2] !== '') return null;

    const uriIdx = lines.findIndex((l, idx) => idx >= 3 && l.startsWith('URI: '));
    if (uriIdx === -1) return null;

    const fields = {};
    const resources = [];
    let inResources = false;
    for (let i = uriIdx; i < lines.length; i++) {
        const line = lines[i];
        if (inResources) {
            if (line.startsWith('- ')) {
                resources.push(line.slice(2).trim());
                continue;
            }
            return null;
        }
        if (line === 'Resources:') {
            inResources = true;
            continue;
        }
        const sep = line.indexOf(': ');
        if (sep === -1) return null;
        const k = line.slice(0, sep);
        const v = line.slice(sep + 2).trim();
        fields[k] = v;
    }

    try {
        const parsedUri = new URL(fields['URI'] || '');
        if ((parsedUri.protocol !== 'https:' && parsedUri.protocol !== 'http:') || parsedUri.host.toLowerCase() !== domain) {
            return null;
        }
    } catch (_) {
        return null;
    }

    if (fields['Version'] !== '1') return null;
    if (Number(fields['Chain ID']) !== Number(activeChainId)) return null;
    if (!/^[A-Za-z0-9]{8,64}$/.test(fields['Nonce'] || '')) return null;

    const issuedAtMs = Date.parse(fields['Issued At'] || '');
    const expMs = Date.parse(fields['Expiration Time'] || '');
    const now = Date.now();
    if (!Number.isFinite(issuedAtMs) || !Number.isFinite(expMs)) return null;
    if (issuedAtMs > now + 5 * 60 * 1000) return null;
    if (now > expMs || expMs <= issuedAtMs) return null;
    if ((expMs - issuedAtMs) > 25 * 60 * 60 * 1000) return null;

    const expectedPrefix = 'urn:litchess:delegate:';
    const hasMatchingDelegate = resources.some((res) => {
        if (!res.toLowerCase().startsWith(expectedPrefix)) return false;
        const addrPart = res.slice(expectedPrefix.length).trim();
        return ethers.isAddress(addrPart) && addrPart.toLowerCase() === expectedDelegate;
    });
    if (!hasMatchingDelegate) return null;

    return { domain, issuedAtMs, expMs };
}

function verifyDelegatedOrDirectSignature({
    wallet,
    expectedActionMsg,
    signature,
    delegateAddress,
    delegateSignature,
    delegateExpiresAt,
    delegateMessage,
    expectedHost
}) {
    const cleanWallet = String(wallet || '').toLowerCase();
    if (!ethers.isAddress(cleanWallet) || !signature) return null;

    if (delegateAddress && delegateSignature) {
        const cleanDelegate = String(delegateAddress).toLowerCase();
        if (!ethers.isAddress(cleanDelegate)) return null;

        let signedDelegatePayload = null;
        if (delegateMessage && typeof delegateMessage === 'string') {
            const siweValid = parseAndValidateSiweDelegateMessage(
                delegateMessage,
                cleanWallet,
                cleanDelegate,
                expectedHost || ''
            );
            if (!siweValid) return null;
            signedDelegatePayload = delegateMessage;
        } else if (delegateExpiresAt !== undefined && delegateExpiresAt !== null && delegateExpiresAt !== '') {
            // Legacy fallback for already-active tabs during rollout
            const expMs = Number(delegateExpiresAt);
            if (!Number.isFinite(expMs) || Date.now() > expMs) {
                return null;
            }
            signedDelegatePayload = `LITCHESS_DELEGATE_${cleanWallet}_${cleanDelegate}_${expMs}`;
        } else {
            signedDelegatePayload = `LITCHESS_DELEGATE_${cleanWallet}_${cleanDelegate}`;
        }

        const delegateSigner = ethers.verifyMessage(signedDelegatePayload, delegateSignature).toLowerCase();
        const actionSigner = ethers.verifyMessage(expectedActionMsg, signature).toLowerCase();
        if (delegateSigner === cleanWallet && actionSigner === cleanDelegate) {
            return cleanWallet;
        }
        return null;
    }

    const directSigner = ethers.verifyMessage(expectedActionMsg, signature).toLowerCase();
    return directSigner === cleanWallet ? cleanWallet : null;
}

async function readMatchOnChain(cleanMatchId) {
    if (isV2Contract) {
        const m = await withTimeout(escrowV2Reader.matches(cleanMatchId), 10000, 'v2.matches()');
        return {
            playerWhite: (m.playerWhite || '').toLowerCase(),
            playerBlack: (m.playerBlack || '').toLowerCase(),
            wagerWhite: m.wagerWhite,
            wagerBlack: m.wagerBlack,
            wagerAmount: m.wagerAmount,
            status: Number(m.status),
            timeControl: Number(m.timeControl),
            fundedFromVault: !!m.fundedFromVault,
            cubeMultiplier: Number(m.cubeMultiplier || 1)
        };
    }
    const m = await withTimeout(escrowContract.matches(cleanMatchId), 10000, 'v1.matches()');
    return {
        playerWhite: (m.playerWhite || '').toLowerCase(),
        playerBlack: (m.playerBlack || '').toLowerCase(),
        wagerWhite: m.wagerAmount,
        wagerBlack: m.wagerAmount,
        wagerAmount: m.wagerAmount,
        status: Number(m.status),
        timeControl: Number(m.timeControl),
        fundedFromVault: false,
        cubeMultiplier: 1
    };
}

async function isAuthorizedVaultSigner(playerWallet, recoveredAddress) {
    const cleanPlayer = String(playerWallet || '').toLowerCase();
    const cleanRec = String(recoveredAddress || '').toLowerCase();
    if (!cleanPlayer || !cleanRec) return false;
    if (cleanRec === cleanPlayer) return true;
    if (!isV2Contract) return false;
    try {
        const s = await withTimeout(escrowContract.vaultSessions(cleanPlayer), 8000, 'vaultSessions()');
        const nowSec = Math.floor(Date.now() / 1000);
        return Boolean(s.active) && String(s.delegate || '').toLowerCase() === cleanRec && Number(s.expiresAt) >= nowSec;
    } catch (_) {
        return false;
    }
}

async function detectChainAndContractVersion() {
    try {
        const net = await withTimeout(provider.getNetwork(), 8000, 'getNetwork()');
        if (net && net.chainId) activeChainId = Number(net.chainId);
    } catch (e) {
        console.warn('[CONFIG] Network chainId probe warning, defaulting to', activeChainId);
    }
    try {
        await withTimeout(escrowContract.vaultBalances(serverWallet.address), 8000, 'vaultBalances()');
        isV2Contract = true;
        try {
            const [gBps, sBps] = await Promise.all([
                withTimeout(escrowContract.gladiatorCutBps(), 5000, 'gladiatorCutBps'),
                withTimeout(escrowContract.spectatorFeeBps(), 5000, 'spectatorFeeBps')
            ]);
            cachedGladiatorBps = Number(gBps || 300);
            cachedSpectatorFeeBps = Number(sBps || 200);
        } catch (_) {}
        console.log('🏦 Detected LitChessEscrowV2 contract! Session Vault, Doubling Cube, Prediction Pools & Position Bounties ACTIVE.');
    } catch (_) {
        isV2Contract = false;
        console.log('📜 Detected LitChessEscrow V1 contract. Deploy LitChessEscrowV2.sol to unlock Vault & Doubling Cube.');
    }
    await resolveAdminOwnerWallet();
}

// =====================================================================
// CROSS-VERSION CHESS.JS COMPATIBILITY & FIDE MATERIAL VERIFIER
// =====================================================================
function chessIsGameOver(c) {
    if (typeof c.isGameOver === 'function') return c.isGameOver();
    if (typeof c.game_over === 'function') return c.game_over();
    return false;
}

function chessIsCheckmate(c) {
    if (typeof c.isCheckmate === 'function') return c.isCheckmate();
    if (typeof c.in_checkmate === 'function') return c.in_checkmate();
    return false;
}

function chessIsStalemate(c) {
    if (typeof c.isStalemate === 'function') return c.isStalemate();
    if (typeof c.in_stalemate === 'function') return c.in_stalemate();
    return false;
}

function chessIsThreefold(c) {
    if (typeof c.isThreefoldRepetition === 'function') return c.isThreefoldRepetition();
    if (typeof c.in_threefold_repetition === 'function') return c.in_threefold_repetition();
    return false;
}

function chessIsInsufficient(c) {
    if (typeof c.isInsufficientMaterial === 'function') return c.isInsufficientMaterial();
    if (typeof c.insufficient_material === 'function') return c.insufficient_material();
    return false;
}

function getChessGameEndReason(c) {
    if (chessIsCheckmate(c)) return 'checkmate';
    if (chessIsStalemate(c)) return 'stalemate';
    if (chessIsThreefold(c)) return 'threefold_repetition';
    if (chessIsInsufficient(c)) return 'insufficient_material';
    return 'fifty_move_rule';
}

function hasSufficientMatingMaterial(chessInstance, color) {
    const b = chessInstance.board();
    let pawns = 0, rooks = 0, queens = 0, bishops = 0, knights = 0;
    for (let r = 0; r < 8; r++) {
        for (let c = 0; c < 8; c++) {
            const p = b[r][c];
            if (!p || p.color !== color) continue;
            if (p.type === 'p') pawns++;
            else if (p.type === 'r') rooks++;
            else if (p.type === 'q') queens++;
            else if (p.type === 'b') bishops++;
            else if (p.type === 'n') knights++;
        }
    }
    if (pawns > 0 || rooks > 0 || queens > 0) return true;
    if (bishops >= 2) return true;
    if (bishops >= 1 && knights >= 1) return true;
    if (knights >= 3) return true;
    return false;
}

console.log("=====================================================");
console.log("🛡️  LITCHESS INSTITUTIONAL ZERO-TRUST ORACLE V3");
console.log("🔑 Oracle Wallet    :", serverWallet.address);
console.log("📜 Escrow Contract  :", CONTRACT_ADDRESS);
console.log("🪪 Username Registry:", USERNAME_REGISTRY_ADDRESS);
console.log("🌐 RPC Endpoint     :", RPC_URL);
console.log("=====================================================");

// =====================================================================
// 2. FAULT-TOLERANT PERSISTENT RATINGS & STATS ENGINE
// =====================================================================
const RATINGS_FILE = path.join(__dirname, 'ratings.json');
let playerRatings = {};
let totalGamesPlayedCount = 24837;
let saveChain = Promise.resolve();
const usernameToAddress = new Map();

async function initExternalStorage() {
    if (!externalStorage) return;
    const initFn = externalStorage.initStorage || externalStorage.init || externalStorage.initDb || externalStorage.connect;
    if (typeof initFn === 'function') {
        try {
            await initFn();
        } catch (err) {
            console.warn('[STORAGE] External storage init warning:', err.message);
        }
    }
}

async function storageLoadRatingsDoc() {
    try {
        const doc = await externalStorage.loadJSON('ratings', RATINGS_FILE, null);
        if (doc && typeof doc === 'object') return doc;
    } catch (err) {
        console.warn('[RATINGS] Storage read failed, falling back to local file:', err.message);
    }
    if (fs.existsSync(RATINGS_FILE)) {
        const raw = await fs.promises.readFile(RATINGS_FILE, 'utf8');
        if (raw && raw.trim()) return JSON.parse(raw);
    }
    return null;
}

async function storageSaveRatingsDoc(payload) {
    try {
        await externalStorage.saveJSON('ratings', RATINGS_FILE, payload);
        return;
    } catch (err) {
        console.warn('[RATINGS] Storage save failed, falling back to local file:', err.message);
    }
    const tmp = `${RATINGS_FILE}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await fs.promises.writeFile(tmp, JSON.stringify(payload, null, 2), 'utf8');
    await fs.promises.rename(tmp, RATINGS_FILE);
}

async function loadRatings() {
    try {
        const parsed = await storageLoadRatingsDoc();
        if (!parsed) {
            playerRatings = {};
            await saveRatings();
            return;
        }
        const clone = { ...parsed };
        if (clone._meta && typeof clone._meta.totalGames === 'number') {
            totalGamesPlayedCount = clone._meta.totalGames;
            delete clone._meta;
        }
        playerRatings = clone;
        for (const [addr, record] of Object.entries(playerRatings)) {
            if (record && record.username && !GENERIC_NAMES.has(String(record.username).toLowerCase())) {
                usernameToAddress.set(String(record.username).toLowerCase(), addr.toLowerCase());
            }
        }
        console.log(`[RATINGS] Loaded ${Object.keys(playerRatings).length} player rating records.`);
    } catch (e) {
        console.error("[RATINGS] Failed to load ratings – initializing clean store.", e.message);
        playerRatings = {};
        await saveRatings();
    }
}

async function saveRatings() {
    try {
        saveChain = saveChain.then(async () => {
            const payload = {
                _meta: { totalGames: totalGamesPlayedCount, updatedAt: Date.now() },
                ...playerRatings
            };
            await storageSaveRatingsDoc(payload);
        });
        await saveChain;
    } catch (e) {
        console.error("[RATINGS] Save failed:", e.message);
    }
}

// =====================================================================
// 2B. PERSISTENT CUSTOM-FEN OPEN POSITION BOUNTIES STORE (V2)
// =====================================================================
const BOUNTIES_FILE = path.join(__dirname, 'bounties.json');
let positionBounties = [];
let bountySaveChain = Promise.resolve();
const pendingBountyDuels = new Map(); // duelId -> { ... }

async function loadBounties() {
    try {
        const parsed = await externalStorage.loadJSON('bounties', BOUNTIES_FILE, []);
        if (Array.isArray(parsed)) {
            positionBounties = parsed;
            console.log(`[BOUNTIES] Loaded ${positionBounties.length} position bounty records.`);
            return;
        }
    } catch (err) {
        console.warn('[BOUNTIES] Load warning:', err.message);
    }
    positionBounties = [];
}

async function saveBounties() {
    try {
        bountySaveChain = bountySaveChain.then(async () => {
            await externalStorage.saveJSON('bounties', BOUNTIES_FILE, positionBounties);
        });
        await bountySaveChain;
    } catch (err) {
        console.error('[BOUNTIES] Save failed:', err.message);
    }
}

function normalizeFenString(rawFen) {
    if (!rawFen || typeof rawFen !== 'string') return '';
    return rawFen.trim().replace(/\s+/g, ' ');
}

function validatePlayableFen(rawFen) {
    const normalized = normalizeFenString(rawFen);
    if (normalized.length < 15 || normalized.length > 120) return null;
    try {
        const c = new Chess();
        const loaded = c.load(normalized);
        if (loaded === false) return null;
        if (chessIsGameOver(c)) return null;
        return { fen: normalized, turn: c.turn() };
    } catch (_) {
        return null;
    }
}

function ensurePlayerRecord(addr) {
    addr = String(addr).toLowerCase();
    if (!playerRatings[addr]) {
        playerRatings[addr] = {
            bullet: 2000,
            blitz: 2000,
            rapid: 2000,
            gamesPlayed: 0,
            wins: 0,
            draws: 0,
            losses: 0,
            username: null
        };
    }
    return playerRatings[addr];
}

function ratingBucketForFormat(format) {
    const f = String(format || 'blitz').toLowerCase();
    if (f.startsWith('bullet')) return 'bullet';
    if (f.startsWith('rapid')) return 'rapid';
    return 'blitz';
}

function getRating(addr, format) {
    const rec = ensurePlayerRecord(addr);
    const bucket = ratingBucketForFormat(format);
    return rec[bucket] || 2000;
}

function setRating(addr, format, value) {
    const rec = ensurePlayerRecord(addr);
    const bucket = ratingBucketForFormat(format);
    rec[bucket] = Math.max(100, Math.round(value));
}

function getRatingsObject(addr) {
    const rec = ensurePlayerRecord(addr);
    return {
        bullet: rec.bullet || 2000,
        blitz: rec.blitz || 2000,
        rapid: rec.rapid || 2000,
        gamesPlayed: rec.gamesPlayed || 0,
        wins: rec.wins || 0,
        draws: rec.draws || 0,
        losses: rec.losses || 0
    };
}

// =====================================================================
// TIME CONTROL CONFIGURATION (All 5 V2 Formats)
// =====================================================================
const tcMap = {
    bullet:   { time: 60,  inc: 0, idx: 0, name: 'bullet',   ratingBucket: 'bullet' },
    blitz:    { time: 180, inc: 0, idx: 1, name: 'blitz',    ratingBucket: 'blitz'  },
    rapid:    { time: 600, inc: 0, idx: 2, name: 'rapid',    ratingBucket: 'rapid'  },
    blitz3_2: { time: 180, inc: 2, idx: 3, name: 'blitz3_2', ratingBucket: 'blitz'  },
    blitz5:   { time: 300, inc: 0, idx: 4, name: 'blitz5',   ratingBucket: 'blitz'  }
};

function getTimeControlConfig(nameOrKey) {
    const key = String(nameOrKey || 'blitz').toLowerCase();
    return tcMap[key] || tcMap.blitz;
}

function getTimeControlFromIndex(index) {
    const byIndex = {
        0: tcMap.bullet,
        1: tcMap.blitz,
        2: tcMap.rapid,
        3: tcMap.blitz3_2,
        4: tcMap.blitz5
    };
    return byIndex[Number(index)] || tcMap.blitz;
}

const paidMatchTcHints = new Map();
function registerMatchTcHint(matchId, tcName) {
    if (!matchId || !tcName) return;
    const cfg = tcMap[String(tcName).toLowerCase()];
    if (!cfg) return;
    const cleanId = ensureBytes32(matchId).toLowerCase();
    paidMatchTcHints.set(cleanId, cfg.name);
    if (paidMatchTcHints.size > 4000) {
        const firstKey = paidMatchTcHints.keys().next().value;
        if (firstKey) paidMatchTcHints.delete(firstKey);
    }
}

async function fetchUsername(address) {
    if (!address) return null;
    const cleanAddr = String(address).toLowerCase();
    const rec = ensurePlayerRecord(cleanAddr);
    try {
        const name = await withTimeout(usernameRegistry.getUsername(address), 5000, 'getUsername');
        if (name && name.trim().length > 0) {
            rec.username = name.trim();
            usernameToAddress.set(rec.username.toLowerCase(), cleanAddr);
            return rec.username;
        }
    } catch (_) {}
    if (rec.username && !GENERIC_NAMES.has(rec.username.toLowerCase())) return rec.username;
    return address.slice(0, 6) + "..." + address.slice(-4);
}

async function resolveParticipantName(rawName, wallet, guestId, sessionId) {
    if (wallet && ethers.isAddress(wallet)) {
        const onChain = await fetchUsername(wallet);
        if (onChain && !GENERIC_NAMES.has(onChain.toLowerCase())) return onChain;
    }
    const cleaned = String(rawName || '').trim().replace(/[^\w\- ]/g, '').slice(0, 24);
    if (cleaned && !GENERIC_NAMES.has(cleaned.toLowerCase())) {
        return cleaned;
    }
    const seed = String(guestId || sessionId || crypto.randomBytes(2).toString('hex'))
        .replace(/[^a-zA-Z0-9]/g, '');
    const suffix = (seed.slice(-4) || crypto.randomBytes(2).toString('hex')).toUpperCase();
    return `Guest_${suffix}`;
}

function normalizeGuestId(rawGuestId, fallbackSessionId) {
    const cleaned = String(rawGuestId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
    if (cleaned.length >= 4) return cleaned;
    return 'guest_' + String(fallbackSessionId || crypto.randomBytes(4).toString('hex')).slice(0, 12);
}

// =====================================================================
// 3. HARDENED HTTP STATIC SERVER + /api/config + WEBSOCKET SERVER
// =====================================================================
const PORT = parseInt(process.env.PORT || '8080', 10);

function normalizeOrigin(raw) {
    if (!raw) return '';
    let s = String(raw).trim().replace(/^["']|["']$/g, '').replace(/\/+$/, '').toLowerCase();
    if (s && !s.startsWith('http://') && !s.startsWith('https://')) {
        s = 'https://' + s;
    }
    return s;
}

const allowedOriginsSet = new Set(
    (process.env.ALLOWED_ORIGINS || '')
        .split(',')
        .map(normalizeOrigin)
        .filter(Boolean)
);
if (process.env.RENDER_EXTERNAL_URL && allowedOriginsSet.size > 0) {
    allowedOriginsSet.add(normalizeOrigin(process.env.RENDER_EXTERNAL_URL));
}
const ALLOWED_ORIGINS = [...allowedOriginsSet];
if (ALLOWED_ORIGINS.length === 0) {
    console.log('[SECURITY] ALLOWED_ORIGINS not set – accepting connections from any Origin.');
} else {
    console.log('[SECURITY] Normalized ALLOWED_ORIGINS:', ALLOWED_ORIGINS.join(', '));
}

const MAX_CONN_PER_IP = 30;
const MAX_ROOMS = 2000;
const MAX_QUEUE_PER_TC = 500;
const MAX_LAG_COMP_MS = 300;
const DEFAULT_LAG_COMP_MS = 80;
const OPENING_ABORT_SECONDS = 42;
const UNJOINED_PAID_ABORT_SECONDS = 75;
const COSIGN_SETTLEMENT_TIMEOUT_MS = 6500;

const connsPerIp = new Map();
const rooms = new Map();
const tournaments = new Map();
const freeQueues = { bullet: [], blitz: [], blitz3_2: [], blitz5: [], rapid: [] };
const vaultQueues = { bullet: [], blitz: [], blitz3_2: [], blitz5: [], rapid: [] };
const pendingVaultAgreements = new Map(); // matchId -> { ... }
const clientMessageCounts = new Map();

function evictCompletedRoomsIfNeeded() {
    if (rooms.size < MAX_ROOMS) return;
    for (const [id, r] of rooms.entries()) {
        if (r.gameEnded) {
            rooms.delete(id);
            if (rooms.size < MAX_ROOMS) return;
        }
    }
}

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.ogg': 'audio/ogg',
    '.ico': 'image/x-icon'
};

const PUBLIC_ROOT = path.resolve(__dirname, 'public');
const SOUNDS_ROOT = path.resolve(__dirname, 'sounds');
const ALLOWED_ROOT_FILES = new Set(['index.html', 'style.css', 'hero-bg.jpg', 'favicon.ico']);
const ALLOWED_PUBLIC_EXTS = new Set(['.html', '.css', '.js', '.png', '.jpg', '.jpeg', '.svg', '.mp3', '.wav', '.ogg', '.ico']);

const SECURITY_HEADERS = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Content-Security-Policy': [
        "default-src 'self'",
        "script-src 'self' 'unsafe-inline' blob: https://code.jquery.com https://cdnjs.cloudflare.com https://unpkg.com https://cdn.jsdelivr.net",
        "worker-src 'self' blob:",
        "style-src 'self' 'unsafe-inline' https://unpkg.com",
        "img-src 'self' data: https://chessboardjs.com https://raw.githubusercontent.com",
        "media-src 'self' data: blob:",
        "connect-src 'self' ws: wss: https://rpc.testnet.liteforge.zeeve.net https://*.zeeve.net https://arweave.net https://*.arweave.net",
        "font-src 'self' data:",
        "object-src 'none'",
        "base-uri 'self'",
        "frame-ancestors 'none'"
    ].join('; ')
};

function resolveSafeStaticFile(rawUrl) {
    let decoded;
    try {
        decoded = decodeURIComponent((rawUrl || '/').split('?')[0]);
    } catch (_) {
        return null;
    }
    if (decoded.includes('\0')) return null;

    const normalized = path.posix.normalize(decoded);
    const relPath = normalized === '/' ? 'index.html' : normalized.replace(/^\/+/, '');
    if (!relPath || relPath.startsWith('..')) return null;

    // Never allow direct static browsing of admin.html (must go through ADMIN_PATH route)
    if (path.posix.basename(relPath).toLowerCase() === 'admin.html') return null;

    if (ALLOWED_ROOT_FILES.has(relPath)) {
        return path.resolve(__dirname, relPath);
    }

    const ext = path.extname(relPath).toLowerCase();
    if (!ALLOWED_PUBLIC_EXTS.has(ext)) return null;

    if (relPath.startsWith('public/')) {
        const candidate = path.resolve(__dirname, relPath);
        if (candidate.startsWith(PUBLIC_ROOT + path.sep)) return candidate;
        return null;
    }

    // Allow root ./sounds/ directory cleanly (falling back to ./public/sounds/ if moved)
    if (relPath.startsWith('sounds/')) {
        const rootSoundCandidate = path.resolve(__dirname, relPath);
        if (rootSoundCandidate.startsWith(SOUNDS_ROOT + path.sep) && fs.existsSync(rootSoundCandidate)) {
            return rootSoundCandidate;
        }
    }

    const publicCandidate = path.resolve(PUBLIC_ROOT, relPath);
    if (publicCandidate.startsWith(PUBLIC_ROOT + path.sep)) return publicCandidate;
    return null;
}

const FAIRPLAY_ADMIN_KEY = (process.env.FAIRPLAY_ADMIN_KEY || '').trim();
const ENV_ADMIN_OWNER_WALLET = (process.env.ADMIN_OWNER_WALLET || '').trim();
let resolvedAdminOwnerWallet = ethers.isAddress(ENV_ADMIN_OWNER_WALLET) ? ENV_ADMIN_OWNER_WALLET.toLowerCase() : null;

function normalizeAdminPath(raw) {
    if (!raw || typeof raw !== 'string') return '/admin';
    let s = raw.trim().replace(/^["']|["']$/g, '').replace(/\/+$/, '');
    if (!s) return '/admin';
    if (!s.startsWith('/')) s = '/' + s;
    if (s.length < 4 || s.length > 64 || !/^\/[a-zA-Z0-9/_-]+$/.test(s)) return '/admin';
    const low = s.toLowerCase();
    if (low === '/' || low === '/health' || low.startsWith('/api') || low.startsWith('/public') || low.startsWith('/sounds')) {
        return '/admin';
    }
    return s;
}

const ADMIN_ROUTE_PATH = normalizeAdminPath(process.env.ADMIN_PATH || '');
const ADMIN_CUSTOM_PATH_ACTIVE = ADMIN_ROUTE_PATH !== '/admin';
const ADMIN_SESSION_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const ADMIN_NONCE_TTL_MS = 5 * 60 * 1000;        // 5 minutes
const ADMIN_MAX_FAILURES = 5;
const ADMIN_FAIL_WINDOW_MS = 15 * 60 * 1000;     // 15 minutes
const ADMIN_LOCKOUT_MS = 15 * 60 * 1000;         // 15 minute IP lockout after 5 bad attempts
const ADMIN_RATE_WINDOW_MS = 60 * 1000;          // 1 minute
const ADMIN_RATE_MAX_REQ = 45;

const adminIpLimiter = new Map();      // ip -> { reqCount, reqWindowStart, failures, firstFailAt, lockedUntil }
const adminPendingNonces = new Map();  // nonce -> { nonce, address, ip, message, expiresAt }
const adminSessions = new Map();       // token -> { wallet, ip, uaHash, authMethod, createdAt, expiresAt }
const pendingFairPlayHolds = new Map(); // matchId -> persisted hold record (+ optional live room ref)

async function resolveAdminOwnerWallet() {
    if (resolvedAdminOwnerWallet) {
        console.log(`[SECURITY] Admin Owner Wallet (from env): ${resolvedAdminOwnerWallet.slice(0, 6)}...${resolvedAdminOwnerWallet.slice(-4)}`);
        return resolvedAdminOwnerWallet;
    }
    try {
        const onChainOwner = await withTimeout(escrowContract.owner(), 8000, 'escrow.owner()');
        if (onChainOwner && ethers.isAddress(onChainOwner) && onChainOwner !== ethers.ZeroAddress) {
            resolvedAdminOwnerWallet = onChainOwner.toLowerCase();
            console.log(`[SECURITY] Admin Owner Wallet (auto-loaded from contract owner()): ${resolvedAdminOwnerWallet.slice(0, 6)}...${resolvedAdminOwnerWallet.slice(-4)}`);
        }
    } catch (err) {
        console.warn('[SECURITY] Could not auto-read contract owner():', err.message);
    }
    return resolvedAdminOwnerWallet;
}

function getEffectiveAdminAuthMode() {
    const hasKey = Boolean(FAIRPLAY_ADMIN_KEY && FAIRPLAY_ADMIN_KEY.length >= 16);
    const hasWallet = Boolean(resolvedAdminOwnerWallet);
    const rawMode = String(process.env.ADMIN_AUTH_MODE || '').trim().toLowerCase();
    const force2fa = ['1', 'true', 'yes'].includes(String(process.env.ADMIN_REQUIRE_2FA || '').trim().toLowerCase());

    if (force2fa || rawMode === '2fa') {
        if (hasWallet && hasKey) return '2fa';
        return 'disabled';
    }
    if (rawMode === 'wallet') return hasWallet ? 'wallet' : 'disabled';
    if (rawMode === 'key') return hasKey ? 'key' : 'disabled';
    if (rawMode === 'either') {
        if (hasWallet && hasKey) return 'either';
        if (hasWallet) return 'wallet';
        if (hasKey) return 'key';
        return 'disabled';
    }
    if (hasWallet && hasKey) return 'either';
    if (hasWallet) return 'wallet';
    if (hasKey) return 'key';
    return 'disabled';
}

function getHttpClientIp(req) {
    const forwarded = process.env.TRUST_PROXY
        ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
        : '';
    return forwarded || req.socket.remoteAddress || 'unknown';
}

function hashUserAgent(req) {
    return crypto.createHash('sha256').update(String(req.headers['user-agent'] || '')).digest('hex').slice(0, 24);
}

function checkAdminIpRateAndLockout(ip) {
    const now = Date.now();
    let rec = adminIpLimiter.get(ip);
    if (!rec) {
        rec = { reqCount: 0, reqWindowStart: now, failures: 0, firstFailAt: 0, lockedUntil: 0 };
        adminIpLimiter.set(ip, rec);
    }

    if (rec.lockedUntil && now < rec.lockedUntil) {
        return {
            allowed: false,
            status: 429,
            retryAfterSec: Math.max(1, Math.ceil((rec.lockedUntil - now) / 1000)),
            reason: 'Too many failed admin authentication attempts. IP temporarily locked.'
        };
    }
    if (rec.lockedUntil && now >= rec.lockedUntil) {
        rec.lockedUntil = 0;
        rec.failures = 0;
        rec.firstFailAt = 0;
    }

    if (now - rec.reqWindowStart > ADMIN_RATE_WINDOW_MS) {
        rec.reqWindowStart = now;
        rec.reqCount = 0;
    }
    rec.reqCount++;
    if (rec.reqCount > ADMIN_RATE_MAX_REQ) {
        const retryAfterSec = Math.max(1, Math.ceil((rec.reqWindowStart + ADMIN_RATE_WINDOW_MS - now) / 1000));
        return {
            allowed: false,
            status: 429,
            retryAfterSec,
            reason: 'Admin API rate limit exceeded. Slow down.'
        };
    }

    return { allowed: true };
}

function recordAdminAuthFailure(ip, context = 'auth') {
    const now = Date.now();
    let rec = adminIpLimiter.get(ip);
    if (!rec) {
        rec = { reqCount: 1, reqWindowStart: now, failures: 0, firstFailAt: now, lockedUntil: 0 };
        adminIpLimiter.set(ip, rec);
    }
    if (!rec.firstFailAt || now - rec.firstFailAt > ADMIN_FAIL_WINDOW_MS) {
        rec.firstFailAt = now;
        rec.failures = 1;
    } else {
        rec.failures++;
    }

    if (rec.failures >= ADMIN_MAX_FAILURES) {
        rec.lockedUntil = now + ADMIN_LOCKOUT_MS;
        console.warn(`[SECURITY] Admin auth IP LOCKOUT triggered for ${ip} (${rec.failures} failed attempts in ${context}). Locked for 15m.`);
        return { locked: true, retryAfterSec: Math.ceil(ADMIN_LOCKOUT_MS / 1000) };
    }
    console.warn(`[SECURITY] Failed admin ${context} attempt ${rec.failures}/${ADMIN_MAX_FAILURES} from ${ip}`);
    return { locked: false, attemptsRemaining: ADMIN_MAX_FAILURES - rec.failures };
}

function clearAdminAuthFailures(ip) {
    const rec = adminIpLimiter.get(ip);
    if (rec) {
        rec.failures = 0;
        rec.firstFailAt = 0;
        rec.lockedUntil = 0;
    }
}

function isConstantTimeKeyMatch(providedRaw) {
    if (!FAIRPLAY_ADMIN_KEY || FAIRPLAY_ADMIN_KEY.length < 16) return false;
    const provided = String(providedRaw || '').trim();
    if (!provided) return false;
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(FAIRPLAY_ADMIN_KEY, 'utf8');
    if (a.length !== b.length) return false;
    try { return crypto.timingSafeEqual(a, b); } catch (_) { return false; }
}

function verifyAdminBearerSession(req, ip) {
    const authHeader = String(req.headers['authorization'] || '').trim();
    if (!authHeader.startsWith('Bearer ')) return null;
    const token = authHeader.slice(7).trim();
    if (!token || token.length < 32) return null;
    const sess = adminSessions.get(token);
    if (!sess) return null;
    if (Date.now() > sess.expiresAt) {
        adminSessions.delete(token);
        return null;
    }
    if (sess.ip !== ip || sess.uaHash !== hashUserAgent(req)) {
        return null;
    }
    return { token, session: sess };
}

function buildAdminSiweMessage({ host, address, nonce, issuedAt, expiresAt }) {
    return [
        `${host} wants you to sign in with your LitChess Deployer Wallet:`,
        ethers.getAddress(address),
        '',
        'Authenticate to LitChess Fair-Play Admin Console (no gas fee, no on-chain tx).',
        '',
        `Chain ID: ${activeChainId}`,
        `Nonce: ${nonce}`,
        `Issued At: ${issuedAt}`,
        `Expiration Time: ${expiresAt}`
    ].join('\n');
}

function hydrateRoomFromPersistedHold(hold) {
    if (!hold || !hold.matchId) return null;
    const liveRoom = rooms.get(hold.matchId);
    if (liveRoom) return liveRoom;

    const tcCfg = getTimeControlConfig(hold.timeControlName || 'blitz');
    const hydrated = createRoomInstance(hold.matchId, {
        isPaidMode: true,
        isFreeMode: false,
        fundedFromVault: Boolean(hold.fundedFromVault),
        onChainVerified: true,
        whiteWallet: hold.whiteWallet || null,
        blackWallet: hold.blackWallet || null,
        whiteUsername: hold.whiteUsername || 'White',
        blackUsername: hold.blackUsername || 'Black',
        wagerEth: Number(hold.wagerEth || 0),
        wagerWhiteWei: hold.wagerWhiteWei ? BigInt(hold.wagerWhiteWei) : 0n,
        wagerBlackWei: hold.wagerBlackWei ? BigInt(hold.wagerBlackWei) : 0n,
        cubeMultiplier: Number(hold.cubeMultiplier || 1),
        timeControlName: tcCfg.name,
        initialFen: hold.initialFen || null,
        gameEnded: true,
        txPending: true
    });
    if (hold.pgn) {
        try {
            if (typeof hydrated.chess.loadPgn === 'function') hydrated.chess.loadPgn(hold.pgn);
            else if (typeof hydrated.chess.load_pgn === 'function') hydrated.chess.load_pgn(hold.pgn);
        } catch (_) {}
    }
    return hydrated;
}

function rehydrateFairPlayHoldsOnBoot() {
    if (typeof social.getPendingFairPlayHolds !== 'function') return;
    const savedHolds = social.getPendingFairPlayHolds();
    let count = 0;
    for (const h of savedHolds) {
        if (h && h.matchId && h.status === 'pending') {
            pendingFairPlayHolds.set(h.matchId, { ...h, room: null });
            count++;
        }
    }
    if (count > 0) {
        console.log(`[FAIRPLAY] Rehydrated ${count} pending Fair-Play payout hold(s) from persistent storage.`);
    }
}

function authenticateAdminApiRequest(req, ip) {
    const authMode = getEffectiveAdminAuthMode();
    if (authMode === 'disabled') return { ok: false, status: 503, error: 'Admin authentication is not configured.' };

    // 1. Check short-lived Bearer session token (from Owner-Wallet or 2FA login)
    const bearer = verifyAdminBearerSession(req, ip);
    if (bearer) {
        if (authMode === '2fa' && bearer.session.authMethod !== '2fa') {
            return { ok: false, status: 401, error: '2FA session required.' };
        }
        if (authMode === 'wallet' && bearer.session.authMethod !== 'wallet' && bearer.session.authMethod !== '2fa') {
            return { ok: false, status: 401, error: 'Owner-wallet session required.' };
        }
        return { ok: true, authMethod: bearer.session.authMethod, wallet: bearer.session.wallet };
    }

    // 2. Check x-admin-key header ONLY if mode allows key-only auth ('either' or 'key')
    if (authMode === 'either' || authMode === 'key') {
        if (isConstantTimeKeyMatch(req.headers['x-admin-key'])) {
            return { ok: true, authMethod: 'key', wallet: resolvedAdminOwnerWallet || null };
        }
    }

    return { ok: false, status: 401, error: 'Unauthorized' };
}

function readJsonBodyLimited(req, maxBytes = 16384) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > maxBytes) {
                reject(new Error('Body too large'));
                try { req.destroy(); } catch (_) {}
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            try {
                const text = Buffer.concat(chunks).toString('utf8').trim();
                resolve(text ? JSON.parse(text) : {});
            } catch (e) {
                reject(new Error('Invalid JSON'));
            }
        });
        req.on('error', reject);
    });
}

const httpServer = http.createServer(async (req, res) => {
    const cleanUrl = (req.url || '/').split('?')[0];

    const adminNoIndexHeaders = {
        ...SECURITY_HEADERS,
        'X-Robots-Tag': 'noindex, nofollow, noarchive',
        'Cache-Control': 'no-store'
    };

    // ==================== ADMIN AUTH ENDPOINTS (EIP-4361-STYLE WALLET + 2FA + LOCKOUT) ====================
    if (
        cleanUrl === '/api/admin/auth/mode' ||
        cleanUrl === '/api/admin/auth/nonce' ||
        cleanUrl === '/api/admin/auth/verify' ||
        cleanUrl === '/api/admin/auth/logout'
    ) {
        const jsonHeaders = { ...adminNoIndexHeaders, 'Content-Type': 'application/json; charset=utf-8' };
        const ip = getHttpClientIp(req);
        const limitCheck = checkAdminIpRateAndLockout(ip);
        if (!limitCheck.allowed) {
            res.writeHead(limitCheck.status, { ...jsonHeaders, 'Retry-After': String(limitCheck.retryAfterSec) });
            res.end(JSON.stringify({ error: limitCheck.reason, retryAfterSec: limitCheck.retryAfterSec }));
            return;
        }

        const authMode = getEffectiveAdminAuthMode();

        if (cleanUrl === '/api/admin/auth/mode' && req.method === 'GET') {
            res.writeHead(200, jsonHeaders);
            res.end(JSON.stringify({
                authMode,
                walletEnabled: authMode === 'wallet' || authMode === '2fa' || authMode === 'either',
                keyEnabled: authMode === 'key' || authMode === 'either',
                require2fa: authMode === '2fa',
                customPathActive: ADMIN_CUSTOM_PATH_ACTIVE,
                chainId: activeChainId
            }));
            return;
        }

        if (cleanUrl === '/api/admin/auth/logout' && req.method === 'POST') {
            const authHeader = String(req.headers['authorization'] || '').trim();
            if (authHeader.startsWith('Bearer ')) {
                adminSessions.delete(authHeader.slice(7).trim());
            }
            res.writeHead(200, jsonHeaders);
            res.end(JSON.stringify({ ok: true }));
            return;
        }

        if (authMode === 'disabled') {
            res.writeHead(503, jsonHeaders);
            res.end(JSON.stringify({ error: 'Admin authentication is not configured on this server.' }));
            return;
        }

        if (cleanUrl === '/api/admin/auth/nonce' && req.method === 'POST') {
            if (authMode === 'key') {
                res.writeHead(400, jsonHeaders);
                res.end(JSON.stringify({ error: 'Wallet login is disabled in key-only mode.' }));
                return;
            }
            try {
                const body = await readJsonBodyLimited(req, 4096);
                const rawAddr = String(body.address || '').trim();
                if (!ethers.isAddress(rawAddr)) {
                    res.writeHead(400, jsonHeaders);
                    res.end(JSON.stringify({ error: 'Valid EVM wallet address required.' }));
                    return;
                }
                const cleanAddr = rawAddr.toLowerCase();
                const nonce = crypto.randomBytes(16).toString('hex');
                const nowMs = Date.now();
                const expMs = nowMs + ADMIN_NONCE_TTL_MS;
                const host = String(req.headers['host'] || 'litchess').replace(/[^a-zA-Z0-9.:_-]/g, '').slice(0, 120);
                const message = buildAdminSiweMessage({
                    host,
                    address: cleanAddr,
                    nonce,
                    issuedAt: new Date(nowMs).toISOString(),
                    expiresAt: new Date(expMs).toISOString()
                });

                // Bound pending nonces map size
                if (adminPendingNonces.size > 500) {
                    for (const [k, v] of adminPendingNonces.entries()) {
                        if (nowMs > v.expiresAt) adminPendingNonces.delete(k);
                    }
                }
                adminPendingNonces.set(nonce, { nonce, address: cleanAddr, ip, message, expiresAt: expMs });
                res.writeHead(200, jsonHeaders);
                res.end(JSON.stringify({ nonce, message, expiresAt: expMs }));
                return;
            } catch (err) {
                res.writeHead(400, jsonHeaders);
                res.end(JSON.stringify({ error: err.message || 'Bad request' }));
                return;
            }
        }

        if (cleanUrl === '/api/admin/auth/verify' && req.method === 'POST') {
            if (authMode === 'key') {
                res.writeHead(400, jsonHeaders);
                res.end(JSON.stringify({ error: 'Wallet login is disabled in key-only mode.' }));
                return;
            }
            try {
                const body = await readJsonBodyLimited(req, 8192);
                const nonce = String(body.nonce || '').trim();
                const signature = String(body.signature || '').trim();
                const rawAddr = String(body.address || '').trim();
                const pending = adminPendingNonces.get(nonce);
                // Always consume nonce immediately (strict one-time replay protection)
                if (pending) adminPendingNonces.delete(nonce);

                if (
                    !pending ||
                    Date.now() > pending.expiresAt ||
                    pending.ip !== ip ||
                    !ethers.isAddress(rawAddr) ||
                    pending.address !== rawAddr.toLowerCase() ||
                    !signature
                ) {
                    const failRes = recordAdminAuthFailure(ip, 'wallet-nonce');
                    const status = failRes.locked ? 429 : 401;
                    const hdrs = failRes.locked ? { ...jsonHeaders, 'Retry-After': String(failRes.retryAfterSec) } : jsonHeaders;
                    res.writeHead(status, hdrs);
                    res.end(JSON.stringify({ error: failRes.locked ? 'Too many failed attempts. IP temporarily locked.' : 'Invalid or expired authentication challenge.', retryAfterSec: failRes.retryAfterSec || undefined }));
                    return;
                }

                let recovered = null;
                try {
                    recovered = ethers.verifyMessage(pending.message, signature).toLowerCase();
                } catch (_) {
                    recovered = null;
                }

                const ownerMatches = Boolean(resolvedAdminOwnerWallet && recovered && recovered === resolvedAdminOwnerWallet && recovered === pending.address);
                const keyMatches = authMode === '2fa' ? isConstantTimeKeyMatch(body.adminKey) : true;

                if (!ownerMatches || !keyMatches) {
                    const failRes = recordAdminAuthFailure(ip, authMode === '2fa' ? 'wallet-2fa' : 'wallet-verify');
                    const status = failRes.locked ? 429 : 401;
                    const hdrs = failRes.locked ? { ...jsonHeaders, 'Retry-After': String(failRes.retryAfterSec) } : jsonHeaders;
                    res.writeHead(status, hdrs);
                    res.end(JSON.stringify({
                        error: failRes.locked
                            ? 'Too many failed attempts. IP locked for 15 minutes.'
                            : (authMode === '2fa' ? 'Unauthorized: deployer wallet signature and valid admin key are both required.' : 'Unauthorized: connected wallet is not the contract deployer/owner.'),
                        retryAfterSec: failRes.retryAfterSec || undefined
                    }));
                    return;
                }

                clearAdminAuthFailures(ip);
                const token = crypto.randomBytes(32).toString('hex');
                const nowMs = Date.now();
                const expiresAt = nowMs + ADMIN_SESSION_TTL_MS;
                const methodLabel = authMode === '2fa' ? '2fa' : 'wallet';
                adminSessions.set(token, {
                    wallet: resolvedAdminOwnerWallet,
                    ip,
                    uaHash: hashUserAgent(req),
                    authMethod: methodLabel,
                    createdAt: nowMs,
                    expiresAt
                });
                console.log(`[SECURITY] Admin ${methodLabel.toUpperCase()} session granted for owner ${resolvedAdminOwnerWallet.slice(0, 6)}...${resolvedAdminOwnerWallet.slice(-4)} from ${ip}`);

                res.writeHead(200, jsonHeaders);
                res.end(JSON.stringify({
                    ok: true,
                    token,
                    expiresAt,
                    wallet: resolvedAdminOwnerWallet,
                    authMethod: methodLabel
                }));
                return;
            } catch (err) {
                res.writeHead(400, jsonHeaders);
                res.end(JSON.stringify({ error: err.message || 'Bad request' }));
                return;
            }
        }

        res.writeHead(405, jsonHeaders);
        res.end(JSON.stringify({ error: 'Method Not Allowed' }));
        return;
    }

    // Authenticated Oracle Admin Fair-Play Review API (Owner-Wallet Bearer / 2FA / Key + Brute-Force Lockout)
    if (cleanUrl === '/api/admin/fairplay' || cleanUrl === '/api/admin/fairplay/resolve') {
        const jsonHeaders = { ...adminNoIndexHeaders, 'Content-Type': 'application/json; charset=utf-8' };
        const ip = getHttpClientIp(req);
        const limitCheck = checkAdminIpRateAndLockout(ip);
        if (!limitCheck.allowed) {
            res.writeHead(limitCheck.status, { ...jsonHeaders, 'Retry-After': String(limitCheck.retryAfterSec) });
            res.end(JSON.stringify({ error: limitCheck.reason, retryAfterSec: limitCheck.retryAfterSec }));
            return;
        }

        const authCheck = authenticateAdminApiRequest(req, ip);
        if (!authCheck.ok) {
            if (authCheck.status === 401) {
                const failRes = recordAdminAuthFailure(ip, 'api');
                if (failRes.locked) {
                    res.writeHead(429, { ...jsonHeaders, 'Retry-After': String(failRes.retryAfterSec) });
                    res.end(JSON.stringify({ error: 'Too many failed attempts. IP locked for 15 minutes.', retryAfterSec: failRes.retryAfterSec }));
                    return;
                }
            }
            res.writeHead(authCheck.status, jsonHeaders);
            res.end(JSON.stringify({ error: authCheck.error }));
            return;
        }
        clearAdminAuthFailures(ip);

        if (cleanUrl === '/api/admin/fairplay' && req.method === 'GET') {
            const urlObj = new URL(req.url || '/', 'http://localhost');
            const walletQuery = (urlObj.searchParams.get('wallet') || '').trim();
            if (walletQuery) {
                const lookup = social.lookupFairPlayWallet(walletQuery);
                res.writeHead(200, jsonHeaders);
                res.end(JSON.stringify({ ok: true, query: walletQuery, lookup }));
                return;
            }

            const holds = [];
            pendingFairPlayHolds.forEach((h) => {
                holds.push({
                    matchId: h.matchId,
                    winnerColor: h.winnerColor,
                    winnerWallet: h.winnerWallet,
                    cleanOpponentWallet: h.cleanOpponentWallet,
                    whiteWallet: h.whiteWallet || null,
                    blackWallet: h.blackWallet || null,
                    whiteUsername: h.whiteUsername || (h.whiteWallet ? social.getDisplayName(h.whiteWallet) : 'White'),
                    blackUsername: h.blackUsername || (h.blackWallet ? social.getDisplayName(h.blackWallet) : 'Black'),
                    wagerEth: h.wagerEth || 0,
                    timeControlName: h.timeControlName || 'blitz',
                    fundedFromVault: Boolean(h.fundedFromVault),
                    cubeMultiplier: Number(h.cubeMultiplier || 1),
                    reason: h.reason || 'completed',
                    pgn: h.pgn || '',
                    initialFen: h.initialFen || null,
                    moveCount: Number(h.moveCount || 0),
                    createdAt: h.createdAt,
                    auditReport: h.auditReport || null,
                    rehydratedFromDisk: !h.room && !rooms.has(h.matchId)
                });
            });
            holds.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

            const reviewQueue = social.getFairPlayReviewQueue();
            if (reviewQueue && reviewQueue.stats) {
                reviewQueue.stats.pendingHoldsCount = holds.length;
            }

            res.writeHead(200, jsonHeaders);
            res.end(JSON.stringify({
                oracleWallet: serverWallet.address,
                ownerWallet: resolvedAdminOwnerWallet,
                contractAddress: CONTRACT_ADDRESS,
                chainId: activeChainId,
                isV2Contract,
                authMode: getEffectiveAdminAuthMode(),
                authMethod: authCheck.authMethod,
                customPathActive: ADMIN_CUSTOM_PATH_ACTIVE,
                pendingHolds: holds,
                ...reviewQueue
            }));
            return;
        }

        if (cleanUrl === '/api/admin/fairplay/resolve' && req.method === 'POST') {
            try {
                const body = await readJsonBodyLimited(req);
                const action = String(body.action || '');
                const note = String(body.note || '').slice(0, 240);
                const notifyReporterOnDismiss = Boolean(body.notifyReporter);

                const notifyUserStatusTransition = (wallet, prevStatus, nextStatus, reasonText) => {
                    if (!wallet || typeof social.pushModerationNotice !== 'function') return;
                    const cleanReason = String(reasonText || '').trim();
                    if (nextStatus === 'banned' && prevStatus !== 'banned') {
                        social.pushModerationNotice(wallet, {
                            category: 'restriction',
                            severity: 'danger',
                            title: '🚫 Account Restricted — Fair-Play / Moderation Policy',
                            body: cleanReason
                                ? `Your wallet has been restricted from matchmaking and staked play. Reason: ${cleanReason}. If you believe this was a mistake, you may submit a formal appeal below.`
                                : 'Your wallet has been restricted from matchmaking and staked play due to a Fair-Play or Community Policy violation. If you believe this was a mistake, you may submit a formal appeal below.',
                            canAppeal: true
                        });
                    } else if (nextStatus === 'flagged' && prevStatus !== 'flagged' && prevStatus !== 'banned') {
                        social.pushModerationNotice(wallet, {
                            category: 'restriction',
                            severity: 'warn',
                            title: '⚠️ Account Placed Under Fair-Play Review',
                            body: cleanReason
                                ? `Your account has been placed under moderation review (${cleanReason}). Staked payouts may undergo manual verification. You can submit an explanation via Appeal below.`
                                : 'Your account has been placed under moderation review. Staked payouts may undergo manual verification. You can submit an explanation via Appeal below.',
                            canAppeal: true
                        });
                    } else if (nextStatus === 'clean' && (prevStatus === 'banned' || prevStatus === 'flagged')) {
                        social.pushModerationNotice(wallet, {
                            category: 'restored',
                            severity: 'success',
                            title: '✅ Account Restored to Clean Standing',
                            body: cleanReason
                                ? `LitChess Moderation has restored your account to full standing. Note: ${cleanReason}`
                                : 'LitChess Moderation has restored your account to full standing. You may resume normal play.',
                            canAppeal: false
                        });
                    }
                    if (typeof social.pushSyncToWallet === 'function') {
                        social.pushSyncToWallet(wallet);
                    }
                };

                if (action === 'resolve_appeal') {
                    const appealId = String(body.appealId || '').trim();
                    const decision = String(body.decision || '').trim();
                    if (!appealId || !['approved', 'denied'].includes(decision)) {
                        res.writeHead(400, jsonHeaders);
                        res.end(JSON.stringify({ error: 'appealId and decision (approved|denied) are required.' }));
                        return;
                    }
                    const resolvedAppeal = typeof social.resolveModerationAppeal === 'function'
                        ? social.resolveModerationAppeal(appealId, decision, note)
                        : null;
                    if (!resolvedAppeal) {
                        res.writeHead(404, jsonHeaders);
                        res.end(JSON.stringify({ error: 'Appeal not found.' }));
                        return;
                    }
                    if (typeof social.flush === 'function') await social.flush();
                    res.writeHead(200, jsonHeaders);
                    res.end(JSON.stringify({ ok: true, action, appeal: resolvedAppeal }));
                    return;
                }

                if (action === 'send_warning') {
                    const targetWallet = String(body.wallet || '').trim();
                    if (!ethers.isAddress(targetWallet)) {
                        res.writeHead(400, jsonHeaders);
                        res.end(JSON.stringify({ error: 'Valid target wallet is required for send_warning.' }));
                        return;
                    }
                    const warningMsg = note || 'Please follow LitChess Community & Fair-Play Guidelines (no chat abuse, stalling, or external assistance). Further violations may lead to account restriction.';
                    const prevProf = social.getFairPlayProfile(targetWallet);
                    const prevStatus = prevProf ? prevProf.status : 'clean';
                    if (prevStatus === 'clean') {
                        social.setWalletFairPlayStatus(targetWallet, 'watch', `Warning issued: ${warningMsg.slice(0, 180)}`);
                    }

                    let reporterToNotify = null;
                    if (body.reportId && typeof social.resolveAbuseReport === 'function') {
                        const rRes = social.resolveAbuseReport(body.reportId, 'actioned', `Warning issued: ${warningMsg.slice(0, 180)}`);
                        if (rRes && rRes.reporter) reporterToNotify = rRes.reporter;
                    }
                    if (body.matchId) {
                        const flagReporters = typeof social.getOpenFlagReportersForMatch === 'function'
                            ? social.getOpenFlagReportersForMatch(body.matchId)
                            : [];
                        if (flagReporters.length > 0 && !reporterToNotify) reporterToNotify = flagReporters[0];
                        social.resolveFairPlayFlag(body.matchId, 'resolved_violation');
                    }

                    if (typeof social.pushModerationNotice === 'function') {
                        social.pushModerationNotice(targetWallet, {
                            category: 'warning',
                            severity: 'warn',
                            title: '⚠️ Official LitChess Moderation Warning',
                            body: warningMsg,
                            canAppeal: false
                        });
                        if (reporterToNotify && notifyReporterOnDismiss) {
                            social.pushModerationNotice(reporterToNotify, {
                                category: 'reporter_update',
                                severity: 'info',
                                title: '🛡️ Moderation Report Reviewed',
                                body: 'Thank you for submitting a report. Our moderation team reviewed it and took appropriate action under LitChess guidelines.',
                                canAppeal: false
                            });
                        }
                    }
                    if (typeof social.pushSyncToWallet === 'function') {
                        social.pushSyncToWallet(targetWallet);
                        if (reporterToNotify) social.pushSyncToWallet(reporterToNotify);
                    }
                    if (typeof social.flush === 'function') await social.flush();
                    res.writeHead(200, jsonHeaders);
                    res.end(JSON.stringify({ ok: true, action, wallet: targetWallet.toLowerCase() }));
                    return;
                }

                if (action === 'set_wallet_status') {
                    const prevProf = social.getFairPlayProfile(body.wallet);
                    const prevStatus = prevProf ? prevProf.status : 'clean';
                    const updated = social.setWalletFairPlayStatus(body.wallet, body.status, note);
                    if (!updated) {
                        res.writeHead(400, jsonHeaders);
                        res.end(JSON.stringify({ error: 'Invalid wallet or status (clean|watch|flagged|banned).' }));
                        return;
                    }
                    notifyUserStatusTransition(updated.wallet, prevStatus, updated.status, note);
                    if (typeof social.flush === 'function') await social.flush();
                    res.writeHead(200, jsonHeaders);
                    res.end(JSON.stringify({ ok: true, profile: updated }));
                    return;
                }

                if (action === 'dismiss_abuse_report' || action === 'action_abuse_report') {
                    const reportId = String(body.reportId || '').trim();
                    if (!reportId) {
                        res.writeHead(400, jsonHeaders);
                        res.end(JSON.stringify({ error: 'reportId is required.' }));
                        return;
                    }
                    const resolutionState = action === 'dismiss_abuse_report' ? 'dismissed' : 'actioned';
                    const resolvedReport = typeof social.resolveAbuseReport === 'function'
                        ? social.resolveAbuseReport(reportId, resolutionState, note)
                        : null;
                    if (!resolvedReport) {
                        res.writeHead(404, jsonHeaders);
                        res.end(JSON.stringify({ error: 'Abuse report not found.' }));
                        return;
                    }
                    let updatedProfile = null;
                    if (action === 'action_abuse_report') {
                        const targetWallet = resolvedReport.target || body.wallet;
                        const nextStatus = ['watch', 'flagged', 'banned'].includes(body.status) ? body.status : 'banned';
                        if (targetWallet) {
                            const prevProf = social.getFairPlayProfile(targetWallet);
                            const prevStatus = prevProf ? prevProf.status : 'clean';
                            updatedProfile = social.setWalletFairPlayStatus(
                                targetWallet,
                                nextStatus,
                                note || `Actioned abuse report: ${String(resolvedReport.reason || '').slice(0, 140)}`
                            );
                            // Notify reported player (never exposing reporter identity)
                            notifyUserStatusTransition(targetWallet, prevStatus, nextStatus, note || 'Community & conduct policy violation');

                            // Notify reporter anonymously when action is taken (Lichess / Chess.com pattern)
                            if (resolvedReport.reporter && typeof social.pushModerationNotice === 'function') {
                                social.pushModerationNotice(resolvedReport.reporter, {
                                    category: 'reporter_update',
                                    severity: 'success',
                                    title: '🛡️ Moderation Update: Action Taken',
                                    body: nextStatus === 'banned'
                                        ? 'Action was taken and a player you reported has been restricted from LitChess. Thank you for helping keep the community safe and fair.'
                                        : 'Your moderation report was reviewed and the reported account has been placed under moderation review. Thank you for helping keep LitChess safe.',
                                    canAppeal: false
                                });
                            }
                        }
                    } else if (notifyReporterOnDismiss && resolvedReport.reporter && typeof social.pushModerationNotice === 'function') {
                        social.pushModerationNotice(resolvedReport.reporter, {
                            category: 'reporter_update',
                            severity: 'info',
                            title: '🛡️ Moderation Report Reviewed',
                            body: 'Our moderation team has reviewed your recent report. While we cannot share specific account details, we appreciate you helping keep LitChess fair.',
                            canAppeal: false
                        });
                    }
                    if (typeof social.flush === 'function') await social.flush();
                    res.writeHead(200, jsonHeaders);
                    res.end(JSON.stringify({
                        ok: true,
                        action,
                        reportId,
                        report: resolvedReport,
                        profile: updatedProfile
                    }));
                    return;
                }

                const matchId = String(body.matchId || '').trim();
                let hold = pendingFairPlayHolds.get(matchId) ||
                    [...pendingFairPlayHolds.values()].find(h => h.matchId.toLowerCase() === matchId.toLowerCase());

                if (!hold && matchId && typeof social.getFairPlayHold === 'function') {
                    const persisted = social.getFairPlayHold(matchId);
                    if (persisted && persisted.status === 'pending') {
                        hold = { ...persisted, room: null };
                    }
                }

                if (!hold) {
                    if (matchId && (action === 'dismiss_flag' || action === 'confirm_violation')) {
                        const reporters = typeof social.getOpenFlagReportersForMatch === 'function'
                            ? social.getOpenFlagReportersForMatch(matchId)
                            : [];
                        social.resolveFairPlayFlag(matchId, action === 'dismiss_flag' ? 'resolved_clean' : 'resolved_violation');

                        if (action === 'confirm_violation' && body.wallet) {
                            const nextStatus = ['watch', 'flagged', 'banned'].includes(body.status) ? body.status : 'banned';
                            const prevProf = social.getFairPlayProfile(body.wallet);
                            const prevStatus = prevProf ? prevProf.status : 'clean';
                            social.setWalletFairPlayStatus(body.wallet, nextStatus, note || 'Confirmed fair-play violation');
                            notifyUserStatusTransition(body.wallet, prevStatus, nextStatus, note || 'Confirmed Fair-Play violation');

                            if (typeof social.pushModerationNotice === 'function') {
                                for (const repW of reporters) {
                                    if (repW === String(body.wallet).toLowerCase()) continue;
                                    social.pushModerationNotice(repW, {
                                        category: 'reporter_update',
                                        severity: 'success',
                                        title: '🛡️ Fair-Play Update: Action Taken',
                                        body: nextStatus === 'banned'
                                            ? 'Someone you flagged for Fair-Play review has been banned from LitChess. Thank you for protecting fair play!'
                                            : 'A match you flagged has been reviewed and the account has been placed under Fair-Play review. Thank you!',
                                        matchId,
                                        canAppeal: false
                                    });
                                }
                            }
                        } else if (action === 'dismiss_flag' && notifyReporterOnDismiss && typeof social.pushModerationNotice === 'function') {
                            for (const repW of reporters) {
                                social.pushModerationNotice(repW, {
                                    category: 'reporter_update',
                                    severity: 'info',
                                    title: '🛡️ Fair-Play Flag Reviewed',
                                    body: 'Our Fair-Play team reviewed the match you flagged and found insufficient evidence of external assistance at this time. Thank you for reporting.',
                                    matchId,
                                    canAppeal: false
                                });
                            }
                        }

                        if (typeof social.flush === 'function') await social.flush();
                        res.writeHead(200, jsonHeaders);
                        res.end(JSON.stringify({ ok: true, matchId, action }));
                        return;
                    }
                    res.writeHead(404, jsonHeaders);
                    res.end(JSON.stringify({ error: 'No pending Fair-Play hold found for matchId.' }));
                    return;
                }

                const resolvedRoom = hold.room || hydrateRoomFromPersistedHold(hold);
                const hydratedAfterRestart = !hold.room && !rooms.has(hold.matchId);
                pendingFairPlayHolds.delete(hold.matchId);

                if (action === 'approve_payout') {
                    social.resolveFairPlayFlag(hold.matchId, 'resolved_clean');
                    social.markFairPlayHoldResolved(hold.matchId, 'approve_payout', note);
                    if (typeof social.pushModerationNotice === 'function') {
                        if (hold.winnerWallet && hold.winnerWallet !== ethers.ZeroAddress) {
                            social.pushModerationNotice(hold.winnerWallet, {
                                category: 'payout_ruling',
                                severity: 'success',
                                title: '✅ Fair-Play Review Cleared — Payout Released',
                                body: `Your held ${hold.wagerEth || 0} zkLTC match passed Fair-Play review. Your escrowed winnings have been released on-chain.`,
                                matchId: hold.matchId
                            });
                        }
                        if (hold.cleanOpponentWallet && hold.cleanOpponentWallet !== ethers.ZeroAddress) {
                            social.pushModerationNotice(hold.cleanOpponentWallet, {
                                category: 'payout_ruling',
                                severity: 'info',
                                title: '🛡️ Fair-Play Hold Concluded',
                                body: `A held ${hold.wagerEth || 0} zkLTC match completed Fair-Play review and was cleared with no violation found. Escrow has been settled.`,
                                matchId: hold.matchId
                            });
                        }
                    }
                    if (typeof social.flush === 'function') await social.flush();
                    relayer.enqueueResolve(hold.matchId, hold.winnerWallet, resolvedRoom, hold.winnerColor, hold.reason);
                    broadcastToRoom(hold.matchId, { type: 'FAIRPLAY_HOLD_RESOLVED', resolution: 'approved', matchId: hold.matchId });
                } else if (action === 'refund_both') {
                    social.resolveFairPlayFlag(hold.matchId, 'resolved_violation');
                    if (body.banSuspect && hold.winnerWallet) {
                        const prevProf = social.getFairPlayProfile(hold.winnerWallet);
                        const prevStatus = prevProf ? prevProf.status : 'clean';
                        social.setWalletFairPlayStatus(hold.winnerWallet, 'banned', note || 'Fair-play hold refunded');
                        notifyUserStatusTransition(hold.winnerWallet, prevStatus, 'banned', note || 'Fair-Play violation detected during payout audit');
                    }
                    social.markFairPlayHoldResolved(hold.matchId, 'refund_both', note);
                    if (typeof social.pushModerationNotice === 'function') {
                        if (hold.cleanOpponentWallet && hold.cleanOpponentWallet !== ethers.ZeroAddress) {
                            social.pushModerationNotice(hold.cleanOpponentWallet, {
                                category: 'payout_ruling',
                                severity: 'success',
                                title: '↩️ Fair-Play Ruling — Full Stake Refunded',
                                body: `Your held ${hold.wagerEth || 0} zkLTC match was aborted after Fair-Play review. Your full stake has been refunded on-chain.`,
                                matchId: hold.matchId
                            });
                        }
                        if (!body.banSuspect && hold.winnerWallet && hold.winnerWallet !== ethers.ZeroAddress) {
                            social.pushModerationNotice(hold.winnerWallet, {
                                category: 'payout_ruling',
                                severity: 'info',
                                title: '↩️ Fair-Play Ruling — Match Aborted & Refunded',
                                body: `Your held ${hold.wagerEth || 0} zkLTC match was aborted following Fair-Play review. Both players' stakes were refunded on-chain.`,
                                matchId: hold.matchId
                            });
                        }
                    }
                    if (typeof social.flush === 'function') await social.flush();
                    relayer.enqueueAbort(hold.matchId, resolvedRoom);
                    broadcastToRoom(hold.matchId, { type: 'FAIRPLAY_HOLD_RESOLVED', resolution: 'refunded', matchId: hold.matchId });
                } else if (action === 'award_opponent') {
                    social.resolveFairPlayFlag(hold.matchId, 'resolved_violation');
                    if (hold.winnerWallet) {
                        const prevProf = social.getFairPlayProfile(hold.winnerWallet);
                        const prevStatus = prevProf ? prevProf.status : 'clean';
                        social.setWalletFairPlayStatus(hold.winnerWallet, 'banned', note || 'Fair-play violation forfeiture');
                        notifyUserStatusTransition(hold.winnerWallet, prevStatus, 'banned', note || 'Fair-Play violation confirmed — match forfeited');
                    }
                    social.markFairPlayHoldResolved(hold.matchId, 'award_opponent', note);
                    if (typeof social.pushModerationNotice === 'function' && hold.cleanOpponentWallet && hold.cleanOpponentWallet !== ethers.ZeroAddress) {
                        social.pushModerationNotice(hold.cleanOpponentWallet, {
                            category: 'payout_ruling',
                            severity: 'success',
                            title: '⚖️ Fair-Play Ruling — Escrowed Pot Awarded to You',
                            body: `Our Fair-Play audit confirmed a violation in your held ${hold.wagerEth || 0} zkLTC match. The offending wallet was banned and the full staked pot has been awarded to you on-chain.`,
                            matchId: hold.matchId
                        });
                    }
                    if (typeof social.flush === 'function') await social.flush();
                    const oppColor = hold.winnerColor === 'w' ? 'b' : 'w';
                    relayer.enqueueResolve(hold.matchId, hold.cleanOpponentWallet, resolvedRoom, oppColor, 'fairplay_forfeit');
                    broadcastToRoom(hold.matchId, { type: 'FAIRPLAY_HOLD_RESOLVED', resolution: 'forfeited_to_opponent', matchId: hold.matchId });
                } else {
                    pendingFairPlayHolds.set(hold.matchId, hold);
                    res.writeHead(400, jsonHeaders);
                    res.end(JSON.stringify({ error: 'Unknown action. Use approve_payout | refund_both | award_opponent | set_wallet_status | send_warning | resolve_appeal.' }));
                    return;
                }

                res.writeHead(200, jsonHeaders);
                res.end(JSON.stringify({ ok: true, matchId: hold.matchId, action, hydratedAfterRestart }));
                return;
            } catch (err) {
                res.writeHead(400, jsonHeaders);
                res.end(JSON.stringify({ error: err.message || 'Bad request' }));
                return;
            }
        }

        res.writeHead(405, jsonHeaders);
        res.end(JSON.stringify({ error: 'Method Not Allowed' }));
        return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Method Not Allowed');
        return;
    }

    if (cleanUrl === '/health') {
        res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('ok');
        return;
    }

    // Dedicated Fair-Play Admin Dashboard route (custom secret ADMIN_PATH or /admin fallback)
    if (cleanUrl === ADMIN_ROUTE_PATH || cleanUrl === ADMIN_ROUTE_PATH + '/') {
        const publicAdminPath = path.join(PUBLIC_ROOT, 'admin.html');
        const rootAdminPath = path.resolve(__dirname, 'admin.html');
        const targetAdminPath = fs.existsSync(publicAdminPath)
            ? publicAdminPath
            : (fs.existsSync(rootAdminPath) ? rootAdminPath : null);
        if (!targetAdminPath) {
            res.writeHead(404, { ...adminNoIndexHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Admin dashboard file (public/admin.html) not found.');
            return;
        }
        fs.readFile(targetAdminPath, (err, content) => {
            if (err) {
                res.writeHead(500, { ...adminNoIndexHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('Failed to load admin dashboard.');
                return;
            }
            res.writeHead(200, {
                ...adminNoIndexHeaders,
                'Content-Type': 'text/html; charset=utf-8'
            });
            if (req.method === 'HEAD') res.end();
            else res.end(content);
        });
        return;
    }

    // Public read-only contract configuration sync for frontend
    if (cleanUrl === '/api/config') {
        res.writeHead(200, {
            ...SECURITY_HEADERS,
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-cache'
        });
        res.end(JSON.stringify({
            contractAddress: CONTRACT_ADDRESS,
            usernameRegistryAddress: USERNAME_REGISTRY_ADDRESS,
            chainId: activeChainId,
            isV2Contract
        }));
        return;
    }

    const filePath = resolveSafeStaticFile(req.url);
    if (!filePath) {
        res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('403 Forbidden');
        return;
    }

    fs.readFile(filePath, (err, content) => {
        if (err) {
            res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('404 Not Found');
            return;
        }
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, {
            ...SECURITY_HEADERS,
            'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
            'Cache-Control': 'no-cache'
        });
        if (req.method === 'HEAD') res.end();
        else res.end(content);
    });
});

// Keep headersTimeout & keepAliveTimeout without setting a short requestTimeout
// (short requestTimeout can sever long-lived WebSocket upgrades on Node 18-22)
httpServer.headersTimeout = 15000;
httpServer.keepAliveTimeout = 65000;

const server = new WebSocket.Server({
    server: httpServer,
    maxPayload: 64 * 1024,
    verifyClient: (info) => {
        if (ALLOWED_ORIGINS.length === 0) return true;
        const incoming = normalizeOrigin(info.origin || '');
        const ok = incoming && allowedOriginsSet.has(incoming);
        if (!ok) {
            console.warn(`[SECURITY] Blocked WS handshake from Origin="${info.origin || ''}" (allowed: ${ALLOWED_ORIGINS.join(', ')})`);
        }
        return ok;
    }
});

function checkRateLimit(ws) {
    const now = Date.now();
    const key = ws._rateLimitKey;
    if (!key) return true;
    const entry = clientMessageCounts.get(key);
    if (!entry || now - entry.start > 1000) {
        clientMessageCounts.set(key, { count: 1, start: now });
        return true;
    }
    entry.count++;
    return entry.count <= 40;
}

function sendSafe(ws, payload) {
    if (ws && ws.readyState === WebSocket.OPEN) {
        try {
            ws.send(typeof payload === 'string' ? payload : JSON.stringify(payload));
        } catch (_) {}
    }
}

function broadcastToRoom(matchId, payload, excludeWs = null) {
    const room = rooms.get(matchId);
    if (!room) return;
    const serialized = JSON.stringify(payload);
    room.clients.forEach((client) => {
        if (client !== excludeWs && client.readyState === WebSocket.OPEN) {
            sendSafe(client, serialized);
        }
    });
}

function broadcastToSpectators(matchId, payload, excludeWs = null) {
    const room = rooms.get(matchId);
    if (!room) return;
    const serialized = JSON.stringify(payload);
    room.clients.forEach((client) => {
        if (
            client !== excludeWs &&
            client.readyState === WebSocket.OPEN &&
            room.spectators.has(client.sessionId)
        ) {
            sendSafe(client, serialized);
        }
    });
}

function sendToAuthedWallet(wallet, payload) {
    const clean = String(wallet || '').toLowerCase();
    if (!clean) return;
    const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
    server.clients.forEach((client) => {
        if (client.readyState === WebSocket.OPEN && client.socialWallet === clean) {
            sendSafe(client, serialized);
        }
    });
}

function broadcastAllClients(payload) {
    const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
    server.clients.forEach((client) => {
        if (client.readyState === WebSocket.OPEN) {
            sendSafe(client, serialized);
        }
    });
}

let cachedGladiatorBps = 300;
let cachedSpectatorFeeBps = 200;

async function fetchPredictionPoolSnapshot(matchId) {
    if (!isV2Contract || !matchId) return null;
    try {
        const cleanId = ensureBytes32(matchId);
        const p = await withTimeout(escrowContract.predictionPools(cleanId), 8000, 'predictionPools()');
        const totalWhiteWei = BigInt(p.totalWhite || 0);
        const totalBlackWei = BigInt(p.totalBlack || 0);
        const totalDrawWei = BigInt(p.totalDraw || 0);
        const totalPoolWei = totalWhiteWei + totalBlackWei + totalDrawWei;
        const gladiatorCutWei = (totalPoolWei * BigInt(cachedGladiatorBps)) / 10000n;
        const snap = {
            matchId,
            totalWhiteEth: Number(ethers.formatEther(totalWhiteWei)),
            totalBlackEth: Number(ethers.formatEther(totalBlackWei)),
            totalDrawEth: Number(ethers.formatEther(totalDrawWei)),
            totalPoolEth: Number(ethers.formatEther(totalPoolWei)),
            gladiatorCutEth: Number(ethers.formatEther(gladiatorCutWei)),
            gladiatorCutBps: cachedGladiatorBps,
            spectatorFeeBps: cachedSpectatorFeeBps,
            locked: Boolean(p.locked),
            settled: Boolean(p.settled),
            winningOutcome: Number(p.winningOutcome || 0)
        };
        const room = rooms.get(matchId);
        if (room) {
            room.lastPoolSnapshot = snap;
            room.lastPoolTotalEth = snap.totalPoolEth;
        }
        return snap;
    } catch (_) {
        return null;
    }
}

async function broadcastPredictionPoolUpdate(matchId) {
    const snap = await fetchPredictionPoolSnapshot(matchId);
    if (!snap) return null;
    broadcastToRoom(matchId, {
        type: 'PREDICTION_POOL_UPDATE',
        matchId,
        pool: snap
    });
    return snap;
}

function serializePublicBounties() {
    const nowSec = Math.floor(Date.now() / 1000);
    const activeList = [];
    const claimedList = [];

    for (const b of positionBounties) {
        if (b.claimed) {
            claimedList.push({
                ...b,
                creatorName: b.creatorName || social.getDisplayName(b.creator),
                winnerName: b.winnerName || (b.winner ? social.getDisplayName(b.winner) : null),
                creatorPresence: social.computePresence(b.creator)
            });
            continue;
        }
        if (!b.active || b.cancelled) continue;
        if (b.deadline && Number(b.deadline) <= nowSec) continue;
        activeList.push({
            ...b,
            creatorName: b.creatorName || social.getDisplayName(b.creator),
            creatorPresence: social.computePresence(b.creator)
        });
    }

    activeList.sort((a, b) => {
        const aOnline = a.creatorPresence && a.creatorPresence.status === 'online' ? 0 : 1;
        const bOnline = b.creatorPresence && b.creatorPresence.status === 'online' ? 0 : 1;
        return aOnline - bOnline || Number(b.rewardEth || 0) - Number(a.rewardEth || 0);
    });

    return {
        active: activeList.slice(0, 40),
        claimed: claimedList.slice(0, 12)
    };
}

function broadcastBountiesList() {
    broadcastAllClients({
        type: 'BOUNTIES_LIST',
        bounties: serializePublicBounties()
    });
}

// =====================================================================
// AUTHORITATIVE MILLISECOND CLOCK ENGINE
// =====================================================================
function getLiveClocksMs(room, now = Date.now()) {
    let whiteMs = room.whiteTimeMs ?? ((room.whiteTime ?? 180) * 1000);
    let blackMs = room.blackTimeMs ?? ((room.blackTime ?? 180) * 1000);

    const clocksActive = !room.gameEnded &&
        !chessIsGameOver(room.chess) &&
        room.chess.history().length >= 2 &&
        typeof room.turnStartedAt === 'number';

    if (clocksActive) {
        const elapsed = Math.max(0, now - room.turnStartedAt);
        if (room.chess.turn() === 'w') {
            whiteMs = Math.max(0, whiteMs - elapsed);
        } else {
            blackMs = Math.max(0, blackMs - elapsed);
        }
    }

    return { whiteMs, blackMs, clocksActive };
}

function msToSeconds(ms) {
    return Math.max(0, Number((ms / 1000).toFixed(1)));
}

function getRoomPlayerNames(room) {
    let whiteUser = room.whiteUsername || 'White';
    let blackUser = room.blackUsername || 'Black';
    for (const [, p] of room.players) {
        if (p.color === 'w' && p.username && !GENERIC_NAMES.has(p.username.toLowerCase())) {
            whiteUser = p.username;
        }
        if (p.color === 'b' && p.username && !GENERIC_NAMES.has(p.username.toLowerCase())) {
            blackUser = p.username;
        }
    }
    return { whiteUser, blackUser };
}

function buildGameStateSnapshot(room) {
    const now = Date.now();
    const { whiteMs, blackMs, clocksActive } = getLiveClocksMs(room, now);
    const { whiteUser, blackUser } = getRoomPlayerNames(room);
    const verboseHistory = room.chess.history({ verbose: true });

    return {
        type: 'GAME_STATE',
        fen: room.chess.fen(),
        moves: verboseHistory.map(m => ({ from: m.from, to: m.to, promotion: m.promotion || 'q', san: m.san })),
        turn: room.chess.turn(),
        whiteTime: msToSeconds(whiteMs),
        blackTime: msToSeconds(blackMs),
        clocksActive,
        inc: room.inc || 0,
        serverNow: now,
        whiteWallet: room.whiteWallet,
        blackWallet: room.blackWallet,
        whiteUsername: whiteUser,
        blackUsername: blackUser,
        whiteRatings: room.whiteWallet ? getRatingsObject(room.whiteWallet) : { bullet: 2000, blitz: 2000, rapid: 2000 },
        blackRatings: room.blackWallet ? getRatingsObject(room.blackWallet) : { bullet: 2000, blitz: 2000, rapid: 2000 },
        isPaidMode: room.isPaidMode,
        fundedFromVault: !!room.fundedFromVault,
        cubeMultiplier: room.cubeMultiplier || 1,
        cubeOwner: room.cubeOwner || null,
        wagerWhiteEth: room.wagerWhiteWei ? Number(ethers.formatEther(room.wagerWhiteWei)) : (room.wagerEth || 0),
        wagerBlackEth: room.wagerBlackWei ? Number(ethers.formatEther(room.wagerBlackWei)) : (room.wagerEth || 0),
        timeControlName: room.timeControlName,
        initialFen: room.initialFen || null,
        bountyId: room.bountyId || null,
        bountyTitle: room.bountyTitle || null,
        bountyRewardEth: room.bountyRewardEth || 0,
        bountyCreator: room.bountyCreator || null,
        bountyChallenger: room.bountyChallenger || null,
        predictionPool: room.lastPoolSnapshot || null,
        gameEnded: room.gameEnded,
        spectatorCount: Math.max(0, room.clients.size - room.players.size)
    };
}

function syncRoomPlayerIdentities(room) {
    if (!room) return;
    for (const [, p] of room.players) {
        const oppEntry = [...room.players.entries()].find(([, other]) => other !== p);
        if (oppEntry) {
            const [oppSid, opp] = oppEntry;
            if (opp && opp.username) {
                sendSafe(p.ws, {
                    type: 'USER_INFO',
                    fromClientId: oppSid,
                    username: opp.username,
                    wallet: opp.wallet || null,
                    color: opp.color,
                    ratings: opp.wallet ? getRatingsObject(opp.wallet) : { bullet: 2000, blitz: 2000, rapid: 2000 }
                });
            }
        }
    }
}

// =====================================================================
// 3B. ROOM FACTORY & SOCIAL SERVER ENGINE HOOKUP
// =====================================================================
function createRoomInstance(matchId, overrides = {}) {
    const initialSec = overrides.whiteTime ?? 180;
    const initialInc = overrides.inc ?? 0;
    const chessInstance = new Chess();
    if (overrides.initialFen) {
        try { chessInstance.load(overrides.initialFen); } catch (_) {}
    }
    return {
        matchId,
        clients: new Set(),
        players: new Map(),
        spectators: new Set(),
        chess: chessInstance,
        initialFen: overrides.initialFen || null,
        bountyId: overrides.bountyId || null,
        bountyTitle: overrides.bountyTitle || null,
        bountyCreator: overrides.bountyCreator || null,
        bountyChallenger: overrides.bountyChallenger || null,
        bountyRewardEth: overrides.bountyRewardEth || 0,
        lastPoolSnapshot: null,
        lastPoolTotalEth: 0,
        moveTelemetry: [],
        lastMoveRecordedAt: null,
        fairPlayReport: null,
        fairPlayTelemetry: {
            w: { tabBlurs: 0, totalBlurMs: 0, midGameFenCopies: 0, pendingBlurCount: 0, pendingBlurMs: 0, pendingFenCopy: false, lastEventAt: 0 },
            b: { tabBlurs: 0, totalBlurMs: 0, midGameFenCopies: 0, pendingBlurCount: 0, pendingBlurMs: 0, pendingFenCopy: false, lastEventAt: 0 }
        },
        idleTime: 0,
        txPending: false,
        isPaidMode: false,
        isFreeMode: false,
        fundedFromVault: false,
        onChainVerified: false,
        challengePendingOpponent: false,
        whiteWallet: null,
        blackWallet: null,
        whiteGuestId: null,
        blackGuestId: null,
        whiteUsername: null,
        blackUsername: null,
        wagerEth: 0,
        wagerWhiteWei: 0n,
        wagerBlackWei: 0n,
        cubeMultiplier: 1,
        cubeOwner: null, // null | 'w' | 'b'
        cubeOffer: null,
        pendingCubeEscalation: null,
        pendingSettlement: null,
        predictionPoolLocked: false,
        whiteTime: initialSec,
        blackTime: initialSec,
        whiteTimeMs: initialSec * 1000,
        blackTimeMs: initialSec * 1000,
        inc: initialInc,
        incMs: initialInc * 1000,
        turnStartedAt: null,
        lastSyncBroadcastAt: 0,
        openingTimerStart: null,
        nonces: new Map(),
        drawOfferFrom: null,
        takebackOffer: null,
        moveIncHistory: [],
        requestedTimeControlName: null,
        timeControlName: 'blitz',
        gameEnded: false,
        createdAt: Date.now(),
        ...overrides
    };
}

const social = createSocialServer({
    rooms,
    playerRatings,
    usernameToAddress,
    ensurePlayerRecord,
    getRatingsObject,
    fetchUsername,
    sendSafe,
    RESTRICTED_WORDS,
    storage: externalStorage,
    registerMatchTcHint,
    verifyDelegatedOrDirectSignature,
    createDirectFreeRoom: ({ whiteWallet, blackWallet, timeControl }) => {
        evictCompletedRoomsIfNeeded();
        const tcCfg = getTimeControlConfig(timeControl);
        const matchId = "0x" + crypto.randomBytes(32).toString('hex');
        const room = createRoomInstance(matchId, {
            isPaidMode: false,
            isFreeMode: true,
            whiteTime: tcCfg.time,
            blackTime: tcCfg.time,
            whiteTimeMs: tcCfg.time * 1000,
            blackTimeMs: tcCfg.time * 1000,
            inc: tcCfg.inc,
            incMs: tcCfg.inc * 1000,
            timeControlName: tcCfg.name,
            whiteWallet: whiteWallet || null,
            blackWallet: blackWallet || null,
            openingTimerStart: null
        });
        rooms.set(matchId, room);
        return matchId;
    }
});

// =====================================================================
// 4. ELO RATING & MATCH STATISTICS ENGINE
// =====================================================================
async function updateRatingsAfterGame(whiteWallet, blackWallet, winnerWallet, room) {
    totalGamesPlayedCount++;
    if (!whiteWallet || !blackWallet) {
        await saveRatings();
        return null;
    }
    const cleanWhite = whiteWallet.toLowerCase();
    const cleanBlack = blackWallet.toLowerCase();
    if (cleanWhite === cleanBlack) {
        await saveRatings();
        return null;
    }
    const format = ratingBucketForFormat(room.timeControlName);

    const recW = ensurePlayerRecord(cleanWhite);
    const recB = ensurePlayerRecord(cleanBlack);

    const R_white = getRating(cleanWhite, format);
    const R_black = getRating(cleanBlack, format);
    const K = 24;
    let scoreWhite = 0.5;
    let scoreBlack = 0.5;

    recW.gamesPlayed = (recW.gamesPlayed || 0) + 1;
    recB.gamesPlayed = (recB.gamesPlayed || 0) + 1;

    if (!winnerWallet || winnerWallet === ethers.ZeroAddress) {
        scoreWhite = 0.5;
        scoreBlack = 0.5;
        recW.draws = (recW.draws || 0) + 1;
        recB.draws = (recB.draws || 0) + 1;
    } else if (winnerWallet.toLowerCase() === cleanWhite) {
        scoreWhite = 1;
        scoreBlack = 0;
        recW.wins = (recW.wins || 0) + 1;
        recB.losses = (recB.losses || 0) + 1;
    } else {
        scoreWhite = 0;
        scoreBlack = 1;
        recW.losses = (recW.losses || 0) + 1;
        recB.wins = (recB.wins || 0) + 1;
    }

    const expectedWhite = 1 / (1 + Math.pow(10, (R_black - R_white) / 400));
    const expectedBlack = 1 - expectedWhite;
    const newWhite = Math.round(R_white + K * (scoreWhite - expectedWhite));
    const newBlack = Math.round(R_black + K * (scoreBlack - expectedBlack));

    setRating(cleanWhite, format, newWhite);
    setRating(cleanBlack, format, newBlack);
    await saveRatings();

    if (room && room.players && typeof room.players.entries === 'function') {
        for (const [, player] of room.players) {
            if (player.wallet) {
                sendSafe(player.ws, {
                    type: 'RATINGS_UPDATED',
                    ratings: getRatingsObject(player.wallet)
                });
            }
        }
    }

    return { oldWhite: R_white, newWhite, oldBlack: R_black, newBlack };
}

function recordRoomOutcomeToSocial(room, matchId, winnerColor, winnerWallet, reason, ratingDelta = null) {
    try {
        const snap = buildGameStateSnapshot(room);
        const totalPotEth = (snap.wagerWhiteEth || 0) + (snap.wagerBlackEth || 0);
        social.recordMatchCompleted({
            matchId,
            whiteWallet: room.whiteWallet,
            blackWallet: room.blackWallet,
            whiteUsername: snap.whiteUsername,
            blackUsername: snap.blackUsername,
            winnerWallet,
            winnerColor,
            reason,
            timeControl: ratingBucketForFormat(room.timeControlName),
            isPaid: room.isPaidMode,
            wagerEth: totalPotEth > 0 ? Number((totalPotEth / 2).toFixed(6)) : (room.wagerEth || 0),
            pgn: typeof room.chess.pgn === 'function' ? room.chess.pgn() : '',
            moveCount: room.chess.history().length,
            oldWhiteRating: ratingDelta ? ratingDelta.oldWhite : null,
            newWhiteRating: ratingDelta ? ratingDelta.newWhite : null,
            oldBlackRating: ratingDelta ? ratingDelta.oldBlack : null,
            newBlackRating: ratingDelta ? ratingDelta.newBlack : null
        });
    } catch (e) {
        console.warn('[SOCIAL] Failed to record match history:', e.message);
    }
}

// =====================================================================
// 5. DEADLOCK-PROOF TRANSACTION RELAYER (V1 + V2 VAULT, CUBE & EIP-712)
// =====================================================================
class TransactionRelayer {
    constructor(wallet) {
        this.wallet = wallet;
        this.queue = [];
        this.isProcessing = false;
        this.localNonce = null;
    }

    enqueueStartVaultMatch(agreement) {
        this.queue.push({ action: 'START_VAULT_MATCH', agreement });
        this.processQueue();
    }

    enqueueEscalateCube(matchId, room, escalation) {
        this.queue.push({ action: 'ESCALATE_CUBE', matchId, room, escalation });
        this.processQueue();
    }

    enqueueSignedResolve(matchId, winnerWallet, room, winnerColor, reason, settlement) {
        this.queue.push({ action: 'SIGNED_RESOLVE', matchId, winnerWallet, room, winnerColor, reason, settlement });
        this.processQueue();
    }

    enqueueResolve(matchId, winnerWallet, room, winnerColor = null, reason = 'completed') {
        this.queue.push({ action: 'RESOLVE', matchId, winnerWallet, room, winnerColor, reason });
        this.processQueue();
    }

    enqueueAbort(matchId, room) {
        this.queue.push({ action: 'ABORT', matchId, room });
        this.processQueue();
    }

    enqueueTourneyResolve(tourneyId, winnerWallet, tourney) {
        this.queue.push({ action: 'TOURNEY_RESOLVE', matchId: ethers.id(tourneyId), winnerWallet, tourney });
        this.processQueue();
    }

    enqueueLockPredictionPool(matchId) {
        this.queue.push({ action: 'LOCK_POOL', matchId });
        this.processQueue();
    }

    enqueueClaimBounty(bountyId, winnerWallet, room, matchId) {
        this.queue.push({ action: 'CLAIM_BOUNTY', bountyId, winnerWallet, room, matchId });
        this.processQueue();
    }

    async processQueue() {
        if (this.isProcessing || this.queue.length === 0) return;
        this.isProcessing = true;

        try {
            const job = this.queue.shift();
            const { action, matchId, bountyId, winnerWallet, room, tourney, winnerColor, reason, agreement, escalation, settlement } = job;
            const cleanMatchId = ensureBytes32(bountyId || matchId || (agreement && agreement.matchId));
            const maxRetries = (action === 'LOCK_POOL' || action === 'START_VAULT_MATCH' || action === 'ESCALATE_CUBE') ? 2 : 3;
            let attempt = 0;

            while (attempt < maxRetries) {
                try {
                    if (['RESOLVE', 'SIGNED_RESOLVE', 'ABORT'].includes(action)) {
                        try {
                            const mData = await readMatchOnChain(cleanMatchId);
                            if (mData.status === 2 || mData.status === 3) {
                                console.log(`[RELAYER] Match ${cleanMatchId} already settled/aborted on-chain (status=${mData.status}).`);
                                if (action === 'ABORT') broadcastToRoom(matchId, { type: 'MATCH_ABORTED' });
                                break;
                            }
                        } catch (_) {}
                    }

                    if (this.localNonce === null) {
                        this.localNonce = await withTimeout(
                            this.wallet.provider.getTransactionCount(this.wallet.address, 'pending'),
                            12000,
                            'getTransactionCount'
                        );
                    }

                    let tx;
                    if (action === 'START_VAULT_MATCH') {
                        console.log(`[RELAYER] Submitting startVaultMatch ${cleanMatchId} (nonce ${this.localNonce})`);
                        tx = await withTimeout(
                            escrowContract.startVaultMatch(
                                {
                                    matchId: cleanMatchId,
                                    playerWhite: ethers.getAddress(agreement.playerWhite),
                                    playerBlack: ethers.getAddress(agreement.playerBlack),
                                    wagerWhite: agreement.wagerWhiteWei,
                                    wagerBlack: agreement.wagerBlackWei,
                                    tc: agreement.tcIdx,
                                    deadline: agreement.deadline
                                },
                                agreement.sigWhite,
                                agreement.sigBlack,
                                { nonce: this.localNonce, gasLimit: 420000 }
                            ),
                            22000,
                            'startVaultMatch'
                        );
                    } else if (action === 'ESCALATE_CUBE') {
                        console.log(`[RELAYER] Submitting escalateDoublingCube ${cleanMatchId} -> ${escalation.newMultiplier}x (nonce ${this.localNonce})`);
                        tx = await withTimeout(
                            escrowContract.escalateDoublingCube(
                                {
                                    matchId: cleanMatchId,
                                    newMultiplier: escalation.newMultiplier,
                                    additionalWhite: escalation.additionalWhiteWei,
                                    additionalBlack: escalation.additionalBlackWei,
                                    deadline: escalation.deadline
                                },
                                escalation.sigWhite,
                                escalation.sigBlack,
                                { nonce: this.localNonce, gasLimit: 320000 }
                            ),
                            22000,
                            'escalateDoublingCube'
                        );
                    } else if (action === 'SIGNED_RESOLVE') {
                        const targetWinner = winnerWallet || ethers.ZeroAddress;
                        console.log(`[RELAYER] Submitting ZERO-TRUST resolveMatchBySignedState ${cleanMatchId} -> ${targetWinner} (nonce ${this.localNonce})`);
                        tx = await withTimeout(
                            escrowContract.resolveMatchBySignedState(
                                {
                                    matchId: cleanMatchId,
                                    winner: targetWinner,
                                    moveCount: settlement.moveCount,
                                    fenHash: settlement.fenHash,
                                    cubeMultiplier: settlement.cubeMultiplier
                                },
                                settlement.sigWhite,
                                settlement.sigBlack,
                                { nonce: this.localNonce, gasLimit: 360000 }
                            ),
                            22000,
                            'resolveMatchBySignedState'
                        );
                    } else if (action === 'ABORT') {
                        console.log(`[RELAYER] Submitting serverAbortMatch for ${cleanMatchId} (nonce ${this.localNonce})`);
                        tx = await withTimeout(
                            escrowContract.serverAbortMatch(cleanMatchId, {
                                nonce: this.localNonce,
                                gasLimit: 250000
                            }),
                            20000,
                            'serverAbortMatch'
                        );
                    } else if (action === 'TOURNEY_RESOLVE') {
                        console.log(`[RELAYER] Submitting resolveTournament for ${cleanMatchId} -> Winner: ${winnerWallet} (nonce ${this.localNonce})`);
                        tx = await withTimeout(
                            escrowContract.resolveTournament(cleanMatchId, winnerWallet, {
                                nonce: this.localNonce,
                                gasLimit: 300000
                            }),
                            20000,
                            'resolveTournament'
                        );
                    } else if (action === 'LOCK_POOL') {
                        tx = await withTimeout(
                            escrowContract.lockPredictionPool(cleanMatchId, {
                                nonce: this.localNonce,
                                gasLimit: 120000
                            }),
                            15000,
                            'lockPredictionPool'
                        );
                    } else if (action === 'CLAIM_BOUNTY') {
                        console.log(`[RELAYER] Submitting claimPositionBounty ${cleanMatchId} -> Winner: ${winnerWallet} (nonce ${this.localNonce})`);
                        tx = await withTimeout(
                            escrowContract.claimPositionBounty(cleanMatchId, ethers.getAddress(winnerWallet), {
                                nonce: this.localNonce,
                                gasLimit: 260000
                            }),
                            20000,
                            'claimPositionBounty'
                        );
                    } else {
                        const targetWinner = winnerWallet || ethers.ZeroAddress;
                        console.log(`[RELAYER] Submitting oracle resolveMatch for ${cleanMatchId} -> Winner: ${targetWinner} (nonce ${this.localNonce})`);
                        tx = await withTimeout(
                            escrowContract.resolveMatch(cleanMatchId, targetWinner, {
                                nonce: this.localNonce,
                                gasLimit: 300000
                            }),
                            20000,
                            'resolveMatch'
                        );
                    }

                    if (['RESOLVE', 'SIGNED_RESOLVE', 'ABORT', 'ESCALATE_CUBE', 'CLAIM_BOUNTY'].includes(action)) {
                        broadcastToRoom(matchId, {
                            type: 'TX_SUBMITTED',
                            action,
                            zeroTrust: action === 'SIGNED_RESOLVE',
                            txHash: tx.hash
                        });
                    }

                    const receipt = await withTimeout(tx.wait(), 45000, 'tx.wait');
                    this.localNonce++;
                    console.log(`[RELAYER] Confirmed (${action}): ${receipt.hash}`);

                    if (action === 'START_VAULT_MATCH') {
                        onVaultMatchConfirmedOnChain(agreement, receipt.hash);
                    } else if (action === 'ESCALATE_CUBE') {
                        onDoublingCubeConfirmedOnChain(matchId, room, escalation, receipt.hash);
                    } else if (action === 'LOCK_POOL') {
                        broadcastPredictionPoolUpdate(matchId);
                    } else if (action === 'CLAIM_BOUNTY') {
                        const cleanBId = ensureBytes32(bountyId).toLowerCase();
                        const bRec = positionBounties.find(x => String(x.bountyId).toLowerCase() === cleanBId);
                        const winnerName = social.getDisplayName(winnerWallet);
                        if (bRec) {
                            bRec.active = false;
                            bRec.claimed = true;
                            bRec.winner = winnerWallet.toLowerCase();
                            bRec.winnerName = winnerName;
                            bRec.claimedAt = Date.now();
                            bRec.claimTxHash = receipt.hash;
                            saveBounties();
                        }
                        broadcastToRoom(matchId, {
                            type: 'BOUNTY_CLAIMED',
                            bountyId: cleanBId,
                            bountyTitle: (bRec && bRec.title) || (room && room.bountyTitle) || 'Position Bounty',
                            rewardEth: (bRec && bRec.rewardEth) || (room && room.bountyRewardEth) || 0,
                            winnerWallet: winnerWallet.toLowerCase(),
                            winnerName,
                            txHash: receipt.hash
                        });
                        broadcastToRoom(matchId, {
                            type: 'TX_SETTLED',
                            txHash: receipt.hash,
                            winnerWallet: winnerWallet.toLowerCase()
                        });
                        social.emitActivityEvent(
                            winnerWallet,
                            'bounty',
                            `claimed the ${(bRec && bRec.rewardEth) || 0} zkLTC Position Bounty "${(bRec && bRec.title) || 'Custom FEN'}"! 🎯`,
                            { matchId }
                        );
                        broadcastBountiesList();
                    } else if (action === 'ABORT') {
                        broadcastToRoom(matchId, { type: 'MATCH_ABORTED', txHash: receipt.hash });
                        broadcastPredictionPoolUpdate(matchId);
                    } else if (action === 'TOURNEY_RESOLVE' && tourney) {
                        tourney.players.forEach(p => {
                            sendSafe(p.ws, { type: 'TX_SETTLED', txHash: receipt.hash, winnerWallet });
                        });
                    } else if (action === 'RESOLVE' || action === 'SIGNED_RESOLVE') {
                        broadcastToRoom(matchId, {
                            type: 'TX_SETTLED',
                            zeroTrust: action === 'SIGNED_RESOLVE',
                            txHash: receipt.hash,
                            winnerWallet: winnerWallet || ethers.ZeroAddress
                        });
                        broadcastPredictionPoolUpdate(matchId);
                        if (room && room.isPaidMode && room.whiteWallet && room.blackWallet) {
                            const delta = await updateRatingsAfterGame(room.whiteWallet, room.blackWallet, winnerWallet || ethers.ZeroAddress, room);
                            recordRoomOutcomeToSocial(room, matchId, winnerColor, winnerWallet || ethers.ZeroAddress, reason, delta);
                        }
                    }
                    break;
                } catch (err) {
                    attempt++;
                    this.localNonce = null;
                    console.error(`[RELAYER] Attempt ${attempt}/${maxRetries} failed for ${action} (${cleanMatchId}):`, err.shortMessage || err.message);

                    // If co-signed settlement fails on-chain (e.g. session expired mid-game), fall back seamlessly to oracle resolveMatch
                    if (action === 'SIGNED_RESOLVE' && attempt >= maxRetries) {
                        console.warn(`[RELAYER] Falling back from SIGNED_RESOLVE to oracle resolveMatch for ${cleanMatchId}`);
                        this.enqueueResolve(matchId, winnerWallet, room, winnerColor, reason);
                        break;
                    }

                    if (attempt >= maxRetries) {
                        if (action === 'START_VAULT_MATCH') {
                            sendSafe(agreement.whiteWs, { type: 'ERROR', reason: 'Vault match lock failed on-chain. Re-queue or check vault cap/balance.' });
                            sendSafe(agreement.blackWs, { type: 'ERROR', reason: 'Vault match lock failed on-chain. Re-queue or check vault cap/balance.' });
                        } else if (action === 'ESCALATE_CUBE' && room) {
                            room.pendingCubeEscalation = null;
                            broadcastToRoom(matchId, { type: 'CUBE_CANCELLED', reason: 'On-chain vault cube lock failed (check vault balances/caps).' });
                        } else if (room) {
                            room.txPending = false;
                            broadcastToRoom(matchId, {
                                type: 'ERROR',
                                reason: `On-chain ${action.toLowerCase()} failed after ${maxRetries} retries.`
                            });
                        }
                    } else {
                        await new Promise(r => setTimeout(r, 2000 * attempt));
                    }
                }
            }
        } finally {
            this.isProcessing = false;
            if (this.queue.length > 0) {
                setImmediate(() => this.processQueue());
            }
        }
    }
}

const relayer = new TransactionRelayer(serverWallet);

// =====================================================================
// 5B. INSTANT SESSION VAULT MATCHMAKING & DOUBLING CUBE COORDINATORS
// =====================================================================
function computeEloCalibratedWagers(baseWei, eloW, eloB, enableOdds, maxWWei, maxBWei) {
    if (!enableOdds) {
        return { wagerWhiteWei: baseWei, wagerBlackWei: baseWei };
    }
    const diff = eloW - eloB;
    if (Math.abs(diff) < 40) {
        return { wagerWhiteWei: baseWei, wagerBlackWei: baseWei };
    }
    // Expected win probability of White -> fair odds ratio = pW / (1 - pW)
    const pW = 1 / (1 + Math.pow(10, -diff / 400));
    const ratio = Math.max(0.25, Math.min(4.0, pW / Math.max(0.05, 1 - pW)));

    let wagerWhiteWei;
    let wagerBlackWei;
    if (ratio >= 1) {
        // White is favorite: Black risks baseWei, White risks baseWei * ratio
        const scaledNum = BigInt(Math.round(ratio * 1000));
        wagerBlackWei = baseWei;
        wagerWhiteWei = (baseWei * scaledNum) / 1000n;
    } else {
        // Black is favorite: White risks baseWei, Black risks baseWei / ratio
        const invNum = BigInt(Math.round((1 / ratio) * 1000));
        wagerWhiteWei = baseWei;
        wagerBlackWei = (baseWei * invNum) / 1000n;
    }

    // Clamp cleanly to both players' available vault balances & per-match caps
    if (wagerWhiteWei > maxWWei || wagerBlackWei > maxBWei) {
        return { wagerWhiteWei: baseWei, wagerBlackWei: baseWei };
    }
    return { wagerWhiteWei, wagerBlackWei };
}

function onVaultMatchConfirmedOnChain(agreement, txHash) {
    evictCompletedRoomsIfNeeded();
    const tcCfg = getTimeControlConfig(agreement.timeControl);
    const matchId = agreement.matchId;

    const room = createRoomInstance(matchId, {
        isPaidMode: true,
        isFreeMode: false,
        fundedFromVault: true,
        onChainVerified: true,
        whiteWallet: agreement.playerWhite.toLowerCase(),
        blackWallet: agreement.playerBlack.toLowerCase(),
        whiteUsername: agreement.whiteUsername,
        blackUsername: agreement.blackUsername,
        wagerWhiteWei: agreement.wagerWhiteWei,
        wagerBlackWei: agreement.wagerBlackWei,
        wagerEth: Number(ethers.formatEther(agreement.wagerWhiteWei)),
        cubeMultiplier: 1,
        cubeOwner: null,
        timeControlName: tcCfg.name,
        whiteTime: tcCfg.time,
        blackTime: tcCfg.time,
        whiteTimeMs: tcCfg.time * 1000,
        blackTimeMs: tcCfg.time * 1000,
        inc: tcCfg.inc,
        incMs: tcCfg.inc * 1000,
        openingTimerStart: Date.now()
    });

    rooms.set(matchId, room);

    const baseMsg = {
        type: 'VAULT_MATCH_STARTED',
        matchId,
        txHash,
        timeControl: tcCfg.name,
        wagerWhiteEth: Number(ethers.formatEther(agreement.wagerWhiteWei)),
        wagerBlackEth: Number(ethers.formatEther(agreement.wagerBlackWei)),
        cubeMultiplier: 1
    };

    sendSafe(agreement.whiteWs, {
        ...baseMsg,
        color: 'w',
        opponentWallet: agreement.playerBlack.toLowerCase(),
        opponentName: agreement.blackUsername
    });
    sendSafe(agreement.blackWs, {
        ...baseMsg,
        color: 'b',
        opponentWallet: agreement.playerWhite.toLowerCase(),
        opponentName: agreement.whiteUsername
    });

    social.notifyPresenceChange(agreement.playerWhite);
    social.notifyPresenceChange(agreement.playerBlack);
}

function onDoublingCubeConfirmedOnChain(matchId, room, escalation, txHash) {
    if (!room || room.gameEnded) return;
    room.cubeMultiplier = escalation.newMultiplier;
    room.cubeOwner = escalation.acceptorColor;
    room.wagerWhiteWei = (room.wagerWhiteWei || 0n) + escalation.additionalWhiteWei;
    room.wagerBlackWei = (room.wagerBlackWei || 0n) + escalation.additionalBlackWei;
    room.wagerEth = Number(ethers.formatEther(room.wagerWhiteWei));
    room.pendingCubeEscalation = null;

    broadcastToRoom(matchId, {
        type: 'CUBE_ESCALATED',
        cubeMultiplier: room.cubeMultiplier,
        cubeOwner: room.cubeOwner,
        wagerWhiteEth: Number(ethers.formatEther(room.wagerWhiteWei)),
        wagerBlackEth: Number(ethers.formatEther(room.wagerBlackWei)),
        txHash
    });
}

// =====================================================================
// 6. ON-CHAIN ROOM VERIFIER & 250ms AUTHORITATIVE CLOCK WATCHDOG
// =====================================================================
async function verifyPaidRoomOnChain(room, matchId, maxAttempts = 5) {
    if (!room || room.onChainVerified) return true;
    if (room._verifyingOnChain) return false;
    room._verifyingOnChain = true;

    const cleanMatchId = ensureBytes32(matchId);
    try {
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            try {
                const matchData = await readMatchOnChain(cleanMatchId);
                const whiteWallet = matchData.playerWhite;
                const blackWallet = matchData.playerBlack;
                const chainTcIdx = matchData.timeControl;
                let tcConfig = getTimeControlFromIndex(chainTcIdx);

                const hintedTc = paidMatchTcHints.get(cleanMatchId.toLowerCase()) || room.requestedTimeControlName || room.timeControlName;
                if (chainTcIdx === 1 && (hintedTc === 'blitz3_2' || hintedTc === 'blitz5')) {
                    tcConfig = getTimeControlConfig(hintedTc);
                }

                if (matchData.wagerAmount) {
                    room.wagerEth = Number(ethers.formatEther(matchData.wagerAmount));
                }
                room.wagerWhiteWei = BigInt(matchData.wagerWhite || matchData.wagerAmount || 0);
                room.wagerBlackWei = BigInt(matchData.wagerBlack || matchData.wagerAmount || 0);
                room.fundedFromVault = !!matchData.fundedFromVault;
                room.cubeMultiplier = Number(matchData.cubeMultiplier || 1);

                if (room.chess.history().length === 0) {
                    room.whiteTime = tcConfig.time;
                    room.blackTime = tcConfig.time;
                    room.whiteTimeMs = tcConfig.time * 1000;
                    room.blackTimeMs = tcConfig.time * 1000;
                }
                room.inc = tcConfig.inc;
                room.incMs = tcConfig.inc * 1000;
                room.timeControlName = tcConfig.name;
                room.isPaidMode = true;

                if (
                    whiteWallet &&
                    blackWallet &&
                    whiteWallet !== ethers.ZeroAddress &&
                    blackWallet !== ethers.ZeroAddress
                ) {
                    room.whiteWallet = whiteWallet;
                    room.blackWallet = blackWallet;
                    room.challengePendingOpponent = false;
                    room.onChainVerified = true;

                    if (room.chess.history().length < 2 && !room.openingTimerStart) {
                        room.openingTimerStart = Date.now();
                    }

                    console.log(`[ORACLE] Room verified on-chain – White: ${room.whiteWallet} | Black: ${room.blackWallet} | Vault: ${room.fundedFromVault}`);

                    for (const [, p] of room.players) {
                        if (p.authenticated && (p.wallet === whiteWallet || p.wallet === blackWallet)) {
                            p.color = (p.wallet === whiteWallet) ? 'w' : 'b';
                            p.fixedColor = true;
                            if (p.color === 'w') room.whiteUsername = p.username;
                            else room.blackUsername = p.username;
                            sendSafe(p.ws, {
                                type: 'WALLET_REGISTERED',
                                color: p.color,
                                username: p.username
                            });
                        }
                    }
                    broadcastToRoom(matchId, buildGameStateSnapshot(room));
                    syncRoomPlayerIdentities(room);
                    social.notifyPresenceChange(whiteWallet);
                    social.notifyPresenceChange(blackWallet);
                    room._verifyingOnChain = false;
                    return true;
                }

                if (whiteWallet && whiteWallet !== ethers.ZeroAddress && blackWallet === ethers.ZeroAddress) {
                    room.whiteWallet = whiteWallet;
                    room.challengePendingOpponent = true;
                    room._verifyingOnChain = false;
                    return true;
                }
            } catch (e) {
                console.warn(`[ORACLE] On-chain read attempt ${attempt}/${maxAttempts} warning:`, e.message);
            }
            if (attempt < maxAttempts) {
                await new Promise(r => setTimeout(r, 1500));
            }
        }
    } finally {
        room._verifyingOnChain = false;
    }
    return false;
}

// =====================================================================
// 6B. MULTI-LAYERED FAIR-PLAY & ANTI-CHEAT AUDIT ENGINE (WORKER THREAD)
// =====================================================================
const FAIRPLAY_WORKER_SOURCE = `
const { parentPort, workerData } = require('worker_threads');
const { Chess } = require('chess.js');

const PIECE_VALUES = { p: 100, n: 320, b: 335, r: 500, q: 900, k: 20000 };
const PST = {
    p: [0,0,0,0,0,0,0,0, 50,55,55,60,60,55,55,50, 14,14,24,32,32,24,14,14, 5,5,12,26,26,12,5,5, 0,0,0,22,22,0,0,0, 5,-5,-10,0,0,-10,-5,5, 5,10,10,-20,-20,10,10,5, 0,0,0,0,0,0,0,0],
    n: [-50,-40,-30,-30,-30,-30,-40,-50, -40,-20,0,0,0,0,-20,-40, -30,0,12,16,16,12,0,-30, -30,5,16,22,22,16,5,-30, -30,0,16,22,22,16,0,-30, -30,5,12,16,16,12,5,-30, -40,-20,0,5,5,0,-20,-40, -50,-40,-30,-30,-30,-30,-40,-50],
    b: [-20,-10,-10,-10,-10,-10,-10,-20, -10,0,0,0,0,0,0,-10, -10,0,8,12,12,8,0,-10, -10,6,6,12,12,6,6,-10, -10,0,12,12,12,12,0,-10, -10,10,10,10,10,10,10,-10, -10,6,0,0,0,0,6,-10, -20,-10,-10,-10,-10,-10,-10,-20],
    r: [0,0,0,0,0,0,0,0, 8,14,14,14,14,14,14,8, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, 0,0,0,6,6,0,0,0],
    q: [-20,-10,-10,-5,-5,-10,-10,-20, -10,0,0,0,0,0,0,-10, -10,0,5,5,5,5,0,-10, -5,0,5,5,5,5,0,-5, 0,0,5,5,5,5,0,-5, -10,5,5,5,5,5,0,-10, -10,0,5,0,0,0,0,-10, -20,-10,-10,-5,-5,-10,-10,-20],
    k: [-30,-40,-40,-50,-50,-40,-40,-30, -30,-40,-40,-50,-50,-40,-40,-30, -30,-40,-40,-50,-50,-40,-40,-30, -30,-40,-40,-50,-50,-40,-40,-30, -20,-30,-30,-40,-40,-30,-30,-20, -10,-20,-20,-20,-20,-20,-20,-10, 20,20,0,0,0,0,20,20, 20,30,10,0,0,10,30,20]
};

function isOver(c) { return typeof c.isGameOver === 'function' ? c.isGameOver() : c.game_over(); }
function isMate(c) { return typeof c.isCheckmate === 'function' ? c.isCheckmate() : c.in_checkmate(); }
function isDraw(c) {
    if (typeof c.isDraw === 'function') return c.isDraw();
    return c.in_draw() || c.in_stalemate() || c.in_threefold_repetition() || c.insufficient_material();
}

function evalWhite(c) {
    if (isMate(c)) return c.turn() === 'w' ? -10000 : 10000;
    if (isDraw(c)) return 0;
    const b = c.board();
    let score = 0;
    let wb = 0, bb = 0;
    for (let r = 0; r < 8; r++) {
        for (let col = 0; col < 8; col++) {
            const p = b[r][col];
            if (!p) continue;
            if (p.type === 'b') p.color === 'w' ? wb++ : bb++;
            const idx = p.color === 'w' ? (r * 8 + col) : ((7 - r) * 8 + col);
            const val = (PIECE_VALUES[p.type] || 0) + ((PST[p.type] && PST[p.type][idx]) || 0);
            score += p.color === 'w' ? val : -val;
        }
    }
    if (wb >= 2) score += 30;
    if (bb >= 2) score -= 30;
    return score;
}

function order(moves) {
    return moves.sort((a, b) => {
        const sa = (a.captured ? (PIECE_VALUES[a.captured] * 10 - PIECE_VALUES[a.piece]) : 0) + (a.promotion ? 850 : 0);
        const sb = (b.captured ? (PIECE_VALUES[b.captured] * 10 - PIECE_VALUES[b.piece]) : 0) + (b.promotion ? 850 : 0);
        return sb - sa;
    });
}

let deadline = 0;
let nodes = 0;
function timeUp() {
    nodes++;
    return (nodes & 255) === 0 && Date.now() >= deadline;
}

function quiesce(c, alpha, beta, maxW, qd) {
    const sp = evalWhite(c);
    if (qd <= 0 || isOver(c) || timeUp()) return sp;
    if (maxW) {
        if (sp >= beta) return beta;
        if (sp > alpha) alpha = sp;
    } else {
        if (sp <= alpha) return alpha;
        if (sp < beta) beta = sp;
    }
    const caps = order(c.moves({ verbose: true }).filter(m => m.captured || m.promotion));
    for (let i = 0; i < caps.length; i++) {
        c.move(caps[i]);
        const s = quiesce(c, alpha, beta, !maxW, qd - 1);
        c.undo();
        if (maxW) {
            if (s >= beta) return beta;
            if (s > alpha) alpha = s;
        } else {
            if (s <= alpha) return alpha;
            if (s < beta) beta = s;
        }
    }
    return maxW ? alpha : beta;
}

function ab(c, depth, alpha, beta, maxW) {
    if (isOver(c) || timeUp()) return evalWhite(c);
    if (depth <= 0) return quiesce(c, alpha, beta, maxW, 2);
    const moves = order(c.moves({ verbose: true }));
    if (maxW) {
        let best = -Infinity;
        for (let i = 0; i < moves.length; i++) {
            c.move(moves[i]);
            const v = ab(c, depth - 1, alpha, beta, false);
            c.undo();
            if (v > best) best = v;
            if (v > alpha) alpha = v;
            if (beta <= alpha) break;
        }
        return best;
    } else {
        let best = Infinity;
        for (let i = 0; i < moves.length; i++) {
            c.move(moves[i]);
            const v = ab(c, depth - 1, alpha, beta, true);
            c.undo();
            if (v < best) best = v;
            if (v < beta) beta = v;
            if (beta <= alpha) break;
        }
        return best;
    }
}

function cpToWinPct(cp) {
    const clamped = Math.max(-1000, Math.min(1000, cp));
    return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * clamped)) - 1);
}

function moveAccuracyFromDrop(winDrop) {
    const d = Math.max(0, winDrop);
    const acc = 103.1668 * Math.exp(-0.04354 * d) - 3.1669;
    return Math.max(0, Math.min(100, acc));
}

function scorePositionMoves(fen, playedFrom, playedTo, playedPromo) {
    const c = new Chess();
    if (c.load(fen) === false) return null;
    const isWhite = c.turn() === 'w';
    const legal = order(c.moves({ verbose: true }));
    if (legal.length <= 2) return null;

    const scored = [];
    for (let i = 0; i < legal.length; i++) {
        const m = legal[i];
        c.move(m);
        const valWhite = ab(c, 1, -Infinity, Infinity, !isWhite);
        c.undo();
        const valMover = isWhite ? valWhite : -valWhite;
        scored.push({ from: m.from, to: m.to, promotion: m.promotion || 'q', score: valMover });
        if (Date.now() >= deadline) break;
    }
    if (scored.length === 0) return null;
    scored.sort((a, b) => b.score - a.score);

    const bestScore = scored[0].score;
    const secondScore = scored.length > 1 ? scored[1].score : bestScore;
    const playedIdx = scored.findIndex(x => x.from === playedFrom && x.to === playedTo && (!playedPromo || !x.promotion || x.promotion === playedPromo));
    const playedScore = playedIdx !== -1 ? scored[playedIdx].score : (bestScore - 150);

    return {
        bestScore,
        secondScore,
        playedScore,
        rank: playedIdx !== -1 ? (playedIdx + 1) : scored.length,
        legalCount: legal.length
    };
}

function summarizeSide(color, moves, rawTele, elo, hasCustomFen) {
    const sideMoves = moves.filter(m => m.color === color);
    const minPlyToCount = hasCustomFen ? 2 : 8;
    let decisionsCounted = 0;
    let totalCpl = 0;
    let accScores = [];
    let top1Hits = 0;
    let top2Hits = 0;
    let fastComplexHits = 0;
    let fastComplexTotal = 0;
    let blurMoves = 0;
    let blurTop1Hits = 0;
    const nonForcedThinks = [];

    for (const m of sideMoves) {
        if (!m.isPremove && m.legalMoveCount > 2 && m.ply >= 4 && typeof m.thinkMs === 'number' && m.thinkMs >= 150) {
            nonForcedThinks.push(m.thinkMs);
        }
        if (m.ply < minPlyToCount || m.legalMoveCount <= 2) continue;
        if (Date.now() >= deadline) break;

        const evalRes = scorePositionMoves(m.fenBefore, m.from, m.to, m.promotion);
        if (!evalRes) continue;
        // Skip completely decided positions (|eval| > 480cp) per Regan/Lichess methodology
        if (Math.abs(evalRes.bestScore) > 480) continue;

        decisionsCounted++;
        const cpl = Math.max(0, Math.min(1000, evalRes.bestScore - evalRes.playedScore));
        totalCpl += cpl;

        const winBefore = cpToWinPct(evalRes.bestScore);
        const winAfter = cpToWinPct(evalRes.playedScore);
        accScores.push(moveAccuracyFromDrop(winBefore - winAfter));

        const isTop1 = evalRes.rank === 1 || cpl <= 10;
        const isTop2 = evalRes.rank <= 2 || cpl <= 25;
        if (isTop1) top1Hits++;
        if (isTop2) top2Hits++;

        if (!m.isPremove && evalRes.legalCount >= 28 && m.thinkMs > 0 && m.thinkMs <= 950) {
            fastComplexTotal++;
            if (isTop1) fastComplexHits++;
        }

        if (m.tabBlurBeforeMoveMs >= 1200 && m.tabBlurBeforeMoveMs <= 30000) {
            blurMoves++;
            if (isTop1) blurTop1Hits++;
        }
    }

    const acpl = decisionsCounted > 0 ? Number((totalCpl / decisionsCounted).toFixed(1)) : null;
    const accuracy = accScores.length > 0
        ? Number((accScores.reduce((a, b) => a + b, 0) / accScores.length).toFixed(1))
        : null;
    const top1Rate = decisionsCounted > 0 ? Number(((top1Hits / decisionsCounted) * 100).toFixed(1)) : null;
    const top2Rate = decisionsCounted > 0 ? Number(((top2Hits / decisionsCounted) * 100).toFixed(1)) : null;

    // Timing flatness (Coefficient of Variation = stdDev / mean)
    let meanThinkMs = null;
    let timingCv = null;
    if (nonForcedThinks.length >= 6) {
        meanThinkMs = nonForcedThinks.reduce((a, b) => a + b, 0) / nonForcedThinks.length;
        const variance = nonForcedThinks.reduce((a, t) => a + Math.pow(t - meanThinkMs, 2), 0) / nonForcedThinks.length;
        const stdDev = Math.sqrt(variance);
        timingCv = meanThinkMs > 0 ? Number((stdDev / meanThinkMs).toFixed(2)) : null;
    }

    const tabBlurs = Number((rawTele && rawTele.tabBlurs) || 0);
    const midGameFenCopies = Number((rawTele && rawTele.midGameFenCopies) || 0);
    const blurTop1Pct = blurMoves >= 3 ? Number(((blurTop1Hits / blurMoves) * 100).toFixed(1)) : null;

    // Multi-signal risk synthesis (0 - 100)
    let riskScore = 0;
    const reasons = [];

    if (decisionsCounted >= 8 && accuracy !== null && acpl !== null) {
        const expectedAcc = Math.min(93, Math.max(66, 62 + ((elo - 1200) / 1000) * 24));
        const accExcess = accuracy - expectedAcc;
        if (accuracy >= 95 && acpl <= 15) {
            riskScore += 38;
            reasons.push(\`Extreme accuracy (\${accuracy}%, ACPL \${acpl}) over \${decisionsCounted} decisions\`);
        } else if (accExcess >= 11 && acpl <= 26) {
            riskScore += 24;
            reasons.push(\`Accuracy (\${accuracy}%) well above Elo expectation (\${elo})\`);
        }
        if (top1Rate >= 78 && decisionsCounted >= 10) {
            riskScore += 16;
            reasons.push(\`High top-1 engine agreement (\${top1Rate}%)\`);
        }
    }

    if (timingCv !== null && nonForcedThinks.length >= 9 && meanThinkMs >= 1600 && timingCv <= 0.28) {
        riskScore += 20;
        reasons.push(\`Robotic move timing uniformity (CV=\${timingCv}, avg \${(meanThinkMs / 1000).toFixed(1)}s)\`);
    }

    if (fastComplexHits >= 4 && fastComplexTotal >= 4) {
        riskScore += 16;
        reasons.push(\`\${fastComplexHits} instant (<1s) best moves in high-branching positions\`);
    }

    if (blurMoves >= 4 && blurTop1Pct !== null && blurTop1Pct >= 65) {
        riskScore += 26;
        reasons.push(\`Tab-switch before \${blurMoves} moves with \${blurTop1Pct}% top-1 match rate\`);
    } else if (tabBlurs >= 6 && sideMoves.length >= 10 && (tabBlurs / sideMoves.length) >= 0.4) {
        riskScore += 14;
        reasons.push(\`Frequent mid-game tab switching (\${tabBlurs} blurs)\`);
    }

    if (midGameFenCopies >= 1) {
        riskScore += Math.min(30, midGameFenCopies * 18);
        reasons.push(\`Mid-game FEN/PGN copied \${midGameFenCopies}x during live play\`);
    }

    riskScore = Math.max(0, Math.min(100, Math.round(riskScore)));
    const verdict = riskScore >= 72 ? 'high_risk' : (riskScore >= 45 ? 'elevated' : 'clean');

    return {
        decisionsCounted,
        accuracy,
        acpl,
        top1Rate,
        top2Rate,
        meanThinkMs: meanThinkMs !== null ? Math.round(meanThinkMs) : null,
        timingCv,
        tabBlurs,
        blurMoves,
        blurTop1Pct,
        midGameFenCopies,
        fastComplexHits,
        riskScore,
        verdict,
        reasons
    };
}

try {
    deadline = Date.now() + (workerData.budgetMs || 1800);
    const white = summarizeSide('w', workerData.moves || [], workerData.telemetry?.w, workerData.whiteElo || 2000, !!workerData.initialFen);
    const black = summarizeSide('b', workerData.moves || [], workerData.telemetry?.b, workerData.blackElo || 2000, !!workerData.initialFen);
    const maxRisk = Math.max(white.riskScore || 0, black.riskScore || 0);
    parentPort.postMessage({
        ok: true,
        white,
        black,
        verdict: maxRisk >= 72 ? 'high_risk' : (maxRisk >= 45 ? 'elevated' : 'clean')
    });
} catch (err) {
    parentPort.postMessage({ ok: false, error: err.message });
}
`;

const fairPlayAuditQueue = [];
let fairPlayWorkerBusy = false;

function enqueueFairPlayWorkerAudit(payload) {
    return new Promise((resolve) => {
        if (fairPlayAuditQueue.length >= 40) {
            resolve(null);
            return;
        }
        fairPlayAuditQueue.push({ payload, resolve });
        drainFairPlayAuditQueue();
    });
}

function drainFairPlayAuditQueue() {
    if (fairPlayWorkerBusy || fairPlayAuditQueue.length === 0) return;
    fairPlayWorkerBusy = true;
    const job = fairPlayAuditQueue.shift();

    let settled = false;
    const finish = (result) => {
        if (settled) return;
        settled = true;
        fairPlayWorkerBusy = false;
        job.resolve(result);
        if (fairPlayAuditQueue.length > 0) setImmediate(drainFairPlayAuditQueue);
    };

    try {
        const worker = new Worker(FAIRPLAY_WORKER_SOURCE, {
            eval: true,
            workerData: job.payload
        });
        const hardTimeout = setTimeout(() => {
            try { worker.terminate(); } catch (_) {}
            finish(null);
        }, (job.payload.budgetMs || 1800) + 1200);

        worker.on('message', (msg) => {
            clearTimeout(hardTimeout);
            try { worker.terminate(); } catch (_) {}
            finish(msg && msg.ok ? msg : null);
        });
        worker.on('error', () => {
            clearTimeout(hardTimeout);
            finish(null);
        });
        worker.on('exit', () => {
            clearTimeout(hardTimeout);
            finish(null);
        });
    } catch (err) {
        console.warn('[FAIRPLAY] Worker launch warning:', err.message);
        finish(null);
    }
}

function computePreSettlementBehavioralRisk(room, color) {
    if (!room || !color || !room.fairPlayTelemetry || !room.fairPlayTelemetry[color]) return 0;
    const tele = room.fairPlayTelemetry[color];
    const sideMoves = (room.moveTelemetry || []).filter(m => m.color === color);
    let score = 0;

    if (tele.midGameFenCopies >= 1) score += Math.min(45, tele.midGameFenCopies * 25);
    if (sideMoves.length >= 8 && tele.tabBlurs >= 5 && (tele.tabBlurs / sideMoves.length) >= 0.45) {
        score += 30;
    }

    const nonForced = sideMoves.filter(m => !m.isPremove && m.legalMoveCount > 2 && m.ply >= 4 && m.thinkMs >= 150).map(m => m.thinkMs);
    if (nonForced.length >= 10) {
        const mean = nonForced.reduce((a, b) => a + b, 0) / nonForced.length;
        const std = Math.sqrt(nonForced.reduce((a, t) => a + Math.pow(t - mean, 2), 0) / nonForced.length);
        if (mean >= 1800 && (std / mean) <= 0.25) score += 25;
    }

    return Math.min(100, score);
}

async function runPostGameFairPlayAudit(room, matchId, winnerColor, reason, holdForReview = false) {
    if (!room || !room.moveTelemetry || room.moveTelemetry.length < 8) return null;
    const fmt = ratingBucketForFormat(room.timeControlName);
    const whiteElo = room.whiteWallet ? getRating(room.whiteWallet, fmt) : 2000;
    const blackElo = room.blackWallet ? getRating(room.blackWallet, fmt) : 2000;

    const audit = await enqueueFairPlayWorkerAudit({
        matchId,
        moves: room.moveTelemetry,
        telemetry: room.fairPlayTelemetry,
        whiteElo,
        blackElo,
        initialFen: room.initialFen || null,
        budgetMs: 1800
    });
    if (!audit) return null;

    const { whiteUser, blackUser } = getRoomPlayerNames(room);
    const report = {
        matchId,
        whiteWallet: room.whiteWallet || null,
        blackWallet: room.blackWallet || null,
        whiteName: whiteUser || 'White',
        blackName: blackUser || 'Black',
        winnerColor: winnerColor || null,
        reason: reason || 'completed',
        isPaidMode: !!room.isPaidMode,
        wagerEth: room.wagerEth || 0,
        timeControl: room.timeControlName || 'blitz',
        pgn: typeof room.chess.pgn === 'function' ? room.chess.pgn() : '',
        initialFen: room.initialFen || null,
        moveCount: room.moveTelemetry.length,
        white: audit.white,
        black: audit.black,
        verdict: audit.verdict,
        heldForReview: !!holdForReview
    };

    room.fairPlayReport = report;
    social.recordFairPlayAudit(report);

    broadcastToRoom(matchId, {
        type: 'FAIRPLAY_REPORT',
        matchId,
        verdict: report.verdict,
        heldForReview: report.heldForReview,
        white: {
            accuracy: report.white.accuracy,
            acpl: report.white.acpl,
            top1Rate: report.white.top1Rate,
            decisionsCounted: report.white.decisionsCounted,
            verdict: report.white.verdict
        },
        black: {
            accuracy: report.black.accuracy,
            acpl: report.black.acpl,
            top1Rate: report.black.top1Rate,
            decisionsCounted: report.black.decisionsCounted,
            verdict: report.black.verdict
        }
    });

    return report;
}

function submitPaidMatchSettlementNow(room, matchId, winnerColor, winnerWallet, reason) {
    if (!room || room._settlementSubmitted) return;
    room._settlementSubmitted = true;
    room.txPending = true;

    if (isV2Contract && room.whiteWallet && room.blackWallet) {
        const cleanMatchId = ensureBytes32(matchId);
        const moveCount = room.chess.history().length;
        const fenHash = ethers.id(room.chess.fen());
        const cubeMultiplier = room.cubeMultiplier || 1;
        const checksumWinner = ethers.getAddress(winnerWallet);

        const settlement = {
            matchId: cleanMatchId,
            winnerWallet: checksumWinner,
            winnerColor,
            reason,
            moveCount,
            fenHash,
            cubeMultiplier,
            sigWhite: null,
            sigBlack: null,
            submitted: false,
            fallbackTimer: null
        };
        room.pendingSettlement = settlement;

        broadcastToRoom(matchId, {
            type: 'SETTLEMENT_SIGN_REQUEST',
            matchId,
            domain: getEip712Domain(),
            types: STATE_SETTLEMENT_TYPES,
            value: {
                matchId: cleanMatchId,
                winner: checksumWinner,
                moveCount,
                fenHash,
                cubeMultiplier
            }
        });

        settlement.fallbackTimer = setTimeout(() => {
            if (!settlement.submitted) {
                settlement.submitted = true;
                console.log(`[ZERO-TRUST] Co-sign timeout for ${cleanMatchId} — falling back to oracle resolveMatch.`);
                relayer.enqueueResolve(matchId, winnerWallet, room, winnerColor, reason);
            }
        }, COSIGN_SETTLEMENT_TIMEOUT_MS);
    } else {
        relayer.enqueueResolve(matchId, winnerWallet, room, winnerColor, reason);
    }
}

function abortRoomAndRefund(room, matchId, reason = 'opening_timeout') {
    if (!room || room.gameEnded) return;
    room.gameEnded = true;
    room.turnStartedAt = null;
    room.takebackOffer = null;
    room.cubeOffer = null;
    console.log(`[ORACLE] Aborting match ${matchId} (reason: ${reason}, isPaidMode: ${room.isPaidMode})`);

    if (room.isPaidMode && !room.txPending) {
        room.txPending = true;
        relayer.enqueueAbort(matchId, room);
    } else {
        broadcastToRoom(matchId, { type: 'MATCH_ABORTED' });
    }

    if (room.whiteWallet) social.notifyPresenceChange(room.whiteWallet);
    if (room.blackWallet) social.notifyPresenceChange(room.blackWallet);
}

function finalizeGameEnd(room, matchId, winnerColor, reason) {
    if (!room || room.gameEnded) return;
    room.gameEnded = true;
    room.turnStartedAt = null;
    room.takebackOffer = null;
    room.cubeOffer = null;

    let winnerWallet = ethers.ZeroAddress;
    if (winnerColor === 'w') winnerWallet = room.whiteWallet || ethers.ZeroAddress;
    else if (winnerColor === 'b') winnerWallet = room.blackWallet || ethers.ZeroAddress;

    if (room.isPaidMode) {
        const winnerBehavRisk = winnerColor ? computePreSettlementBehavioralRisk(room, winnerColor) : 0;
        const winnerAlreadyFlagged = winnerWallet && winnerWallet !== ethers.ZeroAddress && social.isWalletFairPlayFlagged(winnerWallet);
        const needsPreSettlementAudit = Boolean(
            winnerColor &&
            room.moveTelemetry &&
            room.moveTelemetry.length >= 12 &&
            (winnerBehavRisk >= 65 || winnerAlreadyFlagged)
        );

        if (needsPreSettlementAudit) {
            room.txPending = true;
            broadcastToRoom(matchId, {
                type: 'FAIRPLAY_AUDIT_PENDING',
                matchId,
                message: '🛡️ Running automated Fair-Play verification before settling payout...'
            });
            runPostGameFairPlayAudit(room, matchId, winnerColor, reason, false).then((report) => {
                const winAudit = report ? (winnerColor === 'w' ? report.white : report.black) : null;
                const confirmedSevere = Boolean(
                    winAudit && (
                        winAudit.riskScore >= 74 ||
                        (winnerAlreadyFlagged && winAudit.riskScore >= 55) ||
                        (winAudit.decisionsCounted >= 10 && winAudit.accuracy >= 95 && winAudit.acpl <= 16)
                    )
                );

                if (confirmedSevere) {
                    report.heldForReview = true;
                    social.recordFairPlayAudit(report);
                    const cleanOpponentWallet = (winnerColor === 'w' ? room.blackWallet : room.whiteWallet) || ethers.ZeroAddress;
                    const { whiteUser, blackUser } = getRoomPlayerNames(room);
                    const persistedHold = {
                        matchId,
                        winnerColor,
                        winnerWallet,
                        cleanOpponentWallet,
                        whiteWallet: room.whiteWallet || null,
                        blackWallet: room.blackWallet || null,
                        whiteUsername: whiteUser || 'White',
                        blackUsername: blackUser || 'Black',
                        wagerEth: room.wagerEth || 0,
                        wagerWhiteWei: room.wagerWhiteWei ? room.wagerWhiteWei.toString() : '0',
                        wagerBlackWei: room.wagerBlackWei ? room.wagerBlackWei.toString() : '0',
                        fundedFromVault: Boolean(room.fundedFromVault),
                        cubeMultiplier: Number(room.cubeMultiplier || 1),
                        timeControlName: room.timeControlName || 'blitz',
                        reason,
                        pgn: typeof room.chess.pgn === 'function' ? room.chess.pgn() : '',
                        initialFen: room.initialFen || null,
                        moveCount: room.chess.history().length,
                        createdAt: Date.now(),
                        auditReport: report,
                        status: 'pending'
                    };
                    pendingFairPlayHolds.set(matchId, { ...persistedHold, room });
                    if (typeof social.upsertFairPlayHold === 'function') {
                        social.upsertFairPlayHold(persistedHold);
                        if (typeof social.flush === 'function') {
                            social.flush().catch(() => {});
                        }
                    }
                    console.warn(`[FAIRPLAY] HELD & PERSISTED paid match ${matchId} for admin review (winner=${winnerWallet}, risk=${winAudit.riskScore}, reasons=${(winAudit.reasons || []).join('; ')})`);
                    broadcastToRoom(matchId, {
                        type: 'FAIRPLAY_HOLD_ACTIVE',
                        matchId,
                        message: '🛡️ Payout paused for Fair-Play Review due to anomalous telemetry. Funds remain safely locked in escrow pending verification.'
                    });
                } else {
                    submitPaidMatchSettlementNow(room, matchId, winnerColor, winnerWallet, reason);
                }
            }).catch(() => {
                submitPaidMatchSettlementNow(room, matchId, winnerColor, winnerWallet, reason);
            });
        } else {
            submitPaidMatchSettlementNow(room, matchId, winnerColor, winnerWallet, reason);
            runPostGameFairPlayAudit(room, matchId, winnerColor, reason, false).catch(() => {});
        }
    } else {
        if (room.bountyId && isV2Contract) {
            const cleanBId = ensureBytes32(room.bountyId).toLowerCase();
            const bRec = positionBounties.find(x => String(x.bountyId).toLowerCase() === cleanBId);
            if (
                winnerWallet &&
                winnerWallet !== ethers.ZeroAddress &&
                room.bountyChallenger &&
                winnerWallet.toLowerCase() === room.bountyChallenger.toLowerCase()
            ) {
                if (!bRec || (bRec.active && !bRec.claimed)) {
                    room.txPending = true;
                    relayer.enqueueClaimBounty(cleanBId, winnerWallet, room, matchId);
                }
            } else {
                broadcastToRoom(matchId, {
                    type: 'BOUNTY_DEFENDED',
                    bountyId: cleanBId,
                    bountyTitle: room.bountyTitle || 'Position Bounty',
                    rewardEth: room.bountyRewardEth || 0
                });
            }
        }
        updateRatingsAfterGame(room.whiteWallet, room.blackWallet, winnerWallet, room).then((delta) => {
            recordRoomOutcomeToSocial(room, matchId, winnerColor, winnerWallet, reason, delta);
        });
        runPostGameFairPlayAudit(room, matchId, winnerColor, reason, false).catch(() => {});
    }

    if (room.tourneyId && tournaments.has(room.tourneyId)) {
        recordTournamentResult(room.tourneyId, room.whiteWallet, room.blackWallet, winnerColor);
    }

    broadcastToRoom(matchId, {
        type: 'GAME_ENDED',
        winnerColor: winnerColor || null,
        reason: reason || 'completed',
        fen: room.chess.fen()
    });
}

function triggerFlagTimeout(room, matchId, flaggedColor) {
    if (!room || room.gameEnded) return;

    if (flaggedColor === 'w') {
        room.whiteTimeMs = 0;
        room.whiteTime = 0;
    } else {
        room.blackTimeMs = 0;
        room.blackTime = 0;
    }
    room.turnStartedAt = null;

    const opponentColor = flaggedColor === 'w' ? 'b' : 'w';
    const opponentCanMate = hasSufficientMatingMaterial(room.chess, opponentColor);
    const winnerColor = opponentCanMate ? opponentColor : null;
    const reason = opponentCanMate ? 'timeout' : 'timeout_vs_insufficient_material';

    broadcastToRoom(matchId, {
        type: 'TIME_OUT',
        winnerColor,
        flaggedColor,
        whiteTime: msToSeconds(room.whiteTimeMs),
        blackTime: msToSeconds(room.blackTimeMs)
    });
    finalizeGameEnd(room, matchId, winnerColor, reason);
}

// Fast 250ms clock & opening-timeout watchdog
setInterval(() => {
    const now = Date.now();
    rooms.forEach((room, matchId) => {
        if (room.gameEnded) return;

        if (room.chess.history().length < 2) {
            if (room.openingTimerStart) {
                const bothJoinedWs = room.players.size >= 2;
                const limitSeconds = bothJoinedWs ? OPENING_ABORT_SECONDS : UNJOINED_PAID_ABORT_SECONDS;
                const ageSeconds = (now - room.openingTimerStart) / 1000;
                if (ageSeconds >= limitSeconds && !room.txPending) {
                    abortRoomAndRefund(room, matchId, bothJoinedWs ? 'opening_move_timeout' : 'opponent_never_joined');
                }
            }
            return;
        }

        if (chessIsGameOver(room.chess)) return;

        if (!room.turnStartedAt) {
            room.turnStartedAt = now;
        }

        const { whiteMs, blackMs, clocksActive } = getLiveClocksMs(room, now);

        if (room.chess.turn() === 'w' && whiteMs <= 0) {
            triggerFlagTimeout(room, matchId, 'w');
            return;
        }
        if (room.chess.turn() === 'b' && blackMs <= 0) {
            triggerFlagTimeout(room, matchId, 'b');
            return;
        }

        const lowTime = whiteMs < 10000 || blackMs < 10000;
        const syncInterval = lowTime ? 250 : 1000;
        if (now - (room.lastSyncBroadcastAt || 0) >= syncInterval) {
            room.lastSyncBroadcastAt = now;
            broadcastToRoom(matchId, {
                type: 'CLOCK_SYNC',
                whiteTime: msToSeconds(whiteMs),
                blackTime: msToSeconds(blackMs),
                turn: room.chess.turn(),
                clocksActive,
                inc: room.inc || 0,
                serverNow: now
            });
        }
    });
}, 250);

function noop() {}
function heartbeat() {
    this.isAlive = true;
    if (this._pingSentAt) {
        const measured = Date.now() - this._pingSentAt;
        if (measured >= 0 && measured < 5000) {
            this.rttMs = this.rttMs ? Math.round((this.rttMs * 0.6) + (measured * 0.4)) : measured;
        }
        this._pingSentAt = null;
    }
}

const heartbeatInterval = setInterval(() => {
    const now = Date.now();
    server.clients.forEach((ws) => {
        if (ws.isAlive === false) return ws.terminate();
        ws.isAlive = false;
        ws._pingSentAt = now;
        ws.ping(noop);
    });

    for (const tc of Object.keys(freeQueues)) {
        freeQueues[tc] = freeQueues[tc].filter(entry => entry.ws && entry.ws.readyState === WebSocket.OPEN);
    }
    for (const tc of Object.keys(vaultQueues)) {
        vaultQueues[tc] = vaultQueues[tc].filter(entry => entry.ws && entry.ws.readyState === WebSocket.OPEN);
    }

    // Purge expired admin sessions, nonces & stale rate-limit records
    for (const [tok, sess] of adminSessions.entries()) {
        if (now > sess.expiresAt) adminSessions.delete(tok);
    }
    for (const [n, p] of adminPendingNonces.entries()) {
        if (now > p.expiresAt) adminPendingNonces.delete(n);
    }
    for (const [ipKey, rec] of adminIpLimiter.entries()) {
        const lockedActive = rec.lockedUntil && now < rec.lockedUntil;
        const recentReq = now - rec.reqWindowStart < ADMIN_RATE_WINDOW_MS * 2;
        const recentFail = rec.firstFailAt && (now - rec.firstFailAt < ADMIN_FAIL_WINDOW_MS);
        if (!lockedActive && !recentReq && !recentFail) adminIpLimiter.delete(ipKey);
    }

    // Expire stale pending vault agreements (> 20s)
    for (const [mId, ag] of pendingVaultAgreements.entries()) {
        if (now - ag.createdAt > 20000) {
            pendingVaultAgreements.delete(mId);
            sendSafe(ag.whiteWs, { type: 'ERROR', reason: 'Vault match signing timed out. Re-queue to try again.' });
            sendSafe(ag.blackWs, { type: 'ERROR', reason: 'Vault match signing timed out. Re-queue to try again.' });
        }
    }

    rooms.forEach((room, matchId) => {
        let activeClients = 0;
        room.clients.forEach(c => { if (c.readyState === WebSocket.OPEN) activeClients++; });
        if (activeClients === 0) {
            room.idleTime = (room.idleTime || 0) + 1;
            const maxIdle = room.gameEnded ? 2 : (room.isPaidMode ? 120 : 30);
            if (room.idleTime >= maxIdle) {
                rooms.delete(matchId);
                console.log(`[GC] Purged idle room: ${matchId}`);
            }
        } else {
            room.idleTime = 0;
        }
    });

    tournaments.forEach((t, tourneyId) => {
        let activePlayers = 0;
        t.players.forEach(p => { if (p.ws && p.ws.readyState === WebSocket.OPEN) activePlayers++; });
        if (activePlayers === 0 && Date.now() - t.createdAt > 3600000) {
            tournaments.delete(tourneyId);
        }
    });
}, 20000);

// =====================================================================
// 7. TOURNAMENT ARENA COORDINATOR
// =====================================================================
function getTourneySummaryList() {
    const list = [];
    tournaments.forEach((t) => {
        const standings = [];
        t.players.forEach((p, wallet) => {
            standings.push({
                wallet,
                username: p.username,
                points: p.points,
                wins: p.wins,
                games: p.games
            });
        });
        standings.sort((a, b) => b.points - a.points || b.wins - a.wins);
        list.push({
            id: t.id,
            name: t.name,
            entryFee: t.entryFee,
            timeControl: t.timeControl,
            isPaid: t.isPaid,
            status: t.status,
            playerCount: t.players.size,
            standings: standings.slice(0, 10)
        });
    });
    return list;
}

function recordTournamentResult(tourneyId, whiteWallet, blackWallet, winnerColor) {
    const t = tournaments.get(tourneyId);
    if (!t || t.status !== 'active') return;
    const pW = whiteWallet ? t.players.get(whiteWallet.toLowerCase()) : null;
    const pB = blackWallet ? t.players.get(blackWallet.toLowerCase()) : null;
    if (pW) {
        pW.games++;
        pW.inMatch = false;
        if (winnerColor === 'w') { pW.points += 3; pW.wins++; }
        else if (!winnerColor) { pW.points += 1; }
    }
    if (pB) {
        pB.games++;
        pB.inMatch = false;
        if (winnerColor === 'b') { pB.points += 3; pB.wins++; }
        else if (!winnerColor) { pB.points += 1; }
    }

    let championWallet = null;
    t.players.forEach((p, wallet) => {
        if (p.points >= 9 && !championWallet) {
            championWallet = wallet;
        }
    });

    if (championWallet) {
        t.status = 'completed';
        if (t.isPaid && ethers.isAddress(championWallet)) {
            relayer.enqueueTourneyResolve(tourneyId, championWallet, t);
        }
        social.emitActivityEvent(championWallet, 'tournament', `won Tournament Arena "${t.name}"! 🏆`);
        broadcastTournamentUpdate(tourneyId);
        return;
    }

    broadcastTournamentUpdate(tourneyId);
    pairAvailableTournamentPlayers(tourneyId);
}

function broadcastTournamentUpdate(tourneyId) {
    const list = getTourneySummaryList();
    const target = list.find(x => x.id === tourneyId);
    if (!target) return;
    const t = tournaments.get(tourneyId);
    t.players.forEach((p) => {
        sendSafe(p.ws, { type: 'TOURNEY_STATE', tournament: target });
    });
}

function pairAvailableTournamentPlayers(tourneyId) {
    const t = tournaments.get(tourneyId);
    if (!t || t.status !== 'active') return;
    const waiting = [];
    t.players.forEach((p, wallet) => {
        if (!p.inMatch && p.ws && p.ws.readyState === WebSocket.OPEN) {
            waiting.push({ wallet, ...p });
        }
    });

    while (waiting.length >= 2) {
        const p1 = waiting.shift();
        const p2 = waiting.shift();
        const p1Rec = t.players.get(p1.wallet);
        const p2Rec = t.players.get(p2.wallet);
        if (p1Rec) p1Rec.inMatch = true;
        if (p2Rec) p2Rec.inMatch = true;

        const tcCfg = getTimeControlConfig(t.timeControl);
        const matchId = "0x" + crypto.randomBytes(32).toString('hex');
        const room = createRoomInstance(matchId, {
            isPaidMode: false,
            isFreeMode: true,
            timeControlName: tcCfg.name,
            whiteTime: tcCfg.time,
            blackTime: tcCfg.time,
            whiteTimeMs: tcCfg.time * 1000,
            blackTimeMs: tcCfg.time * 1000,
            inc: tcCfg.inc,
            incMs: tcCfg.inc * 1000,
            whiteUsername: p1.username,
            blackUsername: p2.username,
            tourneyId,
            openingTimerStart: Date.now()
        });

        room.clients.add(p1.ws);
        room.clients.add(p2.ws);
        room.players.set(p1.ws.sessionId, { ws: p1.ws, color: 'w', wallet: p1.wallet, guestId: p1.guestId || null, authenticated: true, fixedColor: true, username: p1.username });
        room.players.set(p2.ws.sessionId, { ws: p2.ws, color: 'b', wallet: p2.wallet, guestId: p2.guestId || null, authenticated: true, fixedColor: true, username: p2.username });
        room.whiteWallet = ethers.isAddress(p1.wallet) ? p1.wallet : null;
        room.blackWallet = ethers.isAddress(p2.wallet) ? p2.wallet : null;
        rooms.set(matchId, room);

        sendSafe(p1.ws, { type: 'FREE_MATCH_FOUND', matchId, color: 'w', tourneyId, sessionId: p1.ws.sessionId, timeControl: tcCfg.name, myName: p1.username, opponentName: p2.username });
        sendSafe(p2.ws, { type: 'FREE_MATCH_FOUND', matchId, color: 'b', tourneyId, sessionId: p2.ws.sessionId, timeControl: tcCfg.name, myName: p2.username, opponentName: p1.username });
        if (room.whiteWallet) social.notifyPresenceChange(room.whiteWallet);
        if (room.blackWallet) social.notifyPresenceChange(room.blackWallet);
    }
}

// =====================================================================
// 8. WEBSOCKET CONNECTION & MESSAGE ROUTER
// =====================================================================
server.on('connection', (ws, req) => {
    const ip = (process.env.TRUST_PROXY ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() : '') || req.socket.remoteAddress;
    const nConn = (connsPerIp.get(ip) || 0) + 1;
    if (nConn > MAX_CONN_PER_IP) {
        console.warn(`[SECURITY] IP ${ip} exceeded MAX_CONN_PER_IP (${MAX_CONN_PER_IP}). Ensure TRUST_PROXY=1 on Render.`);
        ws.close(1013, 'Too many connections from this IP');
        return;
    }
    connsPerIp.set(ip, nConn);

    ws.sessionId = crypto.randomBytes(16).toString('hex');
    ws._rateLimitKey = ws.sessionId;
    ws._requestHost = String(req.headers.host || '').trim().toLowerCase();
    ws.isAlive = true;
    ws.rttMs = DEFAULT_LAG_COMP_MS * 2;
    ws._pingSentAt = Date.now();
    ws.on('pong', heartbeat);
    try { ws.ping(noop); } catch (_) {}

    let currentMatchId = null;

    social.onConnect(ws);

    sendSafe(ws, {
        type: 'LOBBY_TELEMETRY',
        totalGames: totalGamesPlayedCount,
        activeGames: rooms.size,
        playersOnline: server.clients.size,
        isV2Contract,
        tournaments: getTourneySummaryList()
    });

    ws.on('message', async (data) => {
        try {
            if (!checkRateLimit(ws)) {
                sendSafe(ws, { type: 'ERROR', reason: 'Too many messages. Slow down.' });
                return;
            }
            const raw = data.toString().trim();
            if (!raw || raw === 'undefined') return;
            const message = JSON.parse(raw);
            const { type } = message;

            if (type === 'SOLO_RESULT') return;

            if (await social.handleMessage(ws, message)) return;

            // ---------- TELEMETRY ----------
            if (type === 'GET_LOBBY_TELEMETRY') {
                const liveMatches = [];
                rooms.forEach((r, id) => {
                    if (!r.gameEnded) {
                        const snap = buildGameStateSnapshot(r);
                        liveMatches.push({
                            matchId: id,
                            white: snap.whiteUsername,
                            black: snap.blackUsername,
                            timeControl: r.timeControlName,
                            isPaid: r.isPaidMode,
                            cubeMultiplier: r.cubeMultiplier || 1,
                            poolTotalEth: r.lastPoolTotalEth || 0,
                            bountyRewardEth: r.bountyRewardEth || 0,
                            bountyTitle: r.bountyTitle || null,
                            moveCount: r.chess.history().length
                        });
                    }
                });
                const bSummary = serializePublicBounties();
                sendSafe(ws, {
                    type: 'LOBBY_TELEMETRY',
                    totalGames: totalGamesPlayedCount,
                    activeGames: rooms.size,
                    playersOnline: server.clients.size,
                    isV2Contract,
                    activeBountiesCount: bSummary.active.length,
                    liveMatches: liveMatches.slice(0, 15),
                    tournaments: getTourneySummaryList()
                });
                return;
            }

            // ---------- SPECTATOR PREDICTION POOLS (V2 — 3% GLADIATOR CUT) ----------
            if (type === 'GET_PREDICTION_POOL' || type === 'SPECTATOR_BET_PLACED') {
                const targetMatchId = message.matchId || currentMatchId;
                if (!targetMatchId || !isV2Contract) return;
                if (type === 'SPECTATOR_BET_PLACED') {
                    await broadcastPredictionPoolUpdate(targetMatchId);
                } else {
                    const snap = await fetchPredictionPoolSnapshot(targetMatchId);
                    if (snap) {
                        sendSafe(ws, { type: 'PREDICTION_POOL_UPDATE', matchId: targetMatchId, pool: snap });
                    }
                }
                return;
            }

            // ---------- CUSTOM-FEN OPEN POSITION BOUNTIES (V2) ----------
            if (type === 'GET_BOUNTIES') {
                sendSafe(ws, { type: 'BOUNTIES_LIST', bounties: serializePublicBounties() });
                return;
            }

            if (type === 'BOUNTY_REGISTER') {
                if (!isV2Contract) {
                    sendSafe(ws, { type: 'ERROR', reason: 'Position Bounties require LitChessEscrowV2.' });
                    return;
                }
                const wallet = ws.socialWallet ? ws.socialWallet.toLowerCase() : null;
                if (!wallet || !ethers.isAddress(wallet)) {
                    sendSafe(ws, { type: 'ERROR', reason: 'Authenticate your wallet before registering a bounty.' });
                    return;
                }
                const cleanBountyId = String(message.bountyId || '').trim().toLowerCase();
                if (!/^0x[0-9a-f]{64}$/.test(cleanBountyId)) {
                    sendSafe(ws, { type: 'ERROR', reason: 'Invalid bounty ID.' });
                    return;
                }
                const fenCheck = validatePlayableFen(message.fen);
                if (!fenCheck) {
                    sendSafe(ws, { type: 'ERROR', reason: 'Invalid or already-finished FEN position.' });
                    return;
                }
                const title = String(message.title || 'Custom Position Challenge').trim().slice(0, 70);
                if (RESTRICTED_WORDS.some(w => title.toLowerCase().includes(w))) {
                    sendSafe(ws, { type: 'ERROR', reason: 'Bounty title blocked by moderation.' });
                    return;
                }
                const creatorColor = message.creatorColor === 'b' ? 'b' : 'w';
                const expectedFenHash = ethers.id(fenCheck.fen).toLowerCase();

                let chainBounty = null;
                for (let attempt = 1; attempt <= 4; attempt++) {
                    try {
                        const b = await withTimeout(escrowContract.bounties(cleanBountyId), 8000, 'bounties()');
                        if (b && b.active && !b.claimed && String(b.creator || '').toLowerCase() === wallet) {
                            chainBounty = b;
                            break;
                        }
                    } catch (_) {}
                    if (attempt < 4) await new Promise(r => setTimeout(r, 1200));
                }

                if (!chainBounty) {
                    sendSafe(ws, { type: 'ERROR', reason: 'On-chain bounty not yet confirmed or unauthorized.' });
                    return;
                }
                if (String(chainBounty.fenHash || '').toLowerCase() !== expectedFenHash) {
                    sendSafe(ws, { type: 'ERROR', reason: 'FEN hash does not match on-chain bounty commitment.' });
                    return;
                }

                const tcCfg = getTimeControlFromIndex(Number(chainBounty.timeControl || 1));
                const rewardEth = Number(ethers.formatEther(chainBounty.rewardAmount || 0));
                const creatorName = await fetchUsername(wallet);

                positionBounties = positionBounties.filter(x => String(x.bountyId).toLowerCase() !== cleanBountyId);
                positionBounties.unshift({
                    bountyId: cleanBountyId,
                    creator: wallet,
                    creatorName,
                    title,
                    fen: fenCheck.fen,
                    turn: fenCheck.turn,
                    fenHash: expectedFenHash,
                    creatorColor,
                    rewardEth,
                    minElo: Number(chainBounty.minElo || 0),
                    timeControl: tcCfg.name,
                    deadline: Number(chainBounty.deadline || 0),
                    active: true,
                    claimed: false,
                    winner: null,
                    winnerName: null,
                    createdAt: Date.now()
                });
                if (positionBounties.length > 250) positionBounties.length = 250;
                await saveBounties();

                social.emitActivityEvent(wallet, 'bounty', `locked a ${rewardEth} zkLTC Position Bounty: "${title}" 🎯`);
                broadcastBountiesList();
                sendSafe(ws, { type: 'BOUNTY_REGISTERED_OK', bountyId: cleanBountyId });
                return;
            }

            if (type === 'BOUNTY_CANCEL') {
                const wallet = ws.socialWallet ? ws.socialWallet.toLowerCase() : null;
                const cleanBountyId = String(message.bountyId || '').trim().toLowerCase();
                if (!wallet || !/^0x[0-9a-f]{64}$/.test(cleanBountyId)) return;
                const bRec = positionBounties.find(x => String(x.bountyId).toLowerCase() === cleanBountyId);
                if (!bRec || bRec.creator !== wallet) return;

                try {
                    const chainB = await withTimeout(escrowContract.bounties(cleanBountyId), 8000, 'bounties()');
                    if (chainB.active) {
                        sendSafe(ws, { type: 'ERROR', reason: 'Bounty is still active on-chain. Wait for cancel tx confirmation.' });
                        return;
                    }
                } catch (_) {}

                bRec.active = false;
                bRec.cancelled = true;
                await saveBounties();
                broadcastBountiesList();
                return;
            }

            if (type === 'BOUNTY_CHALLENGE_REQUEST') {
                if (!isV2Contract) return;
                const challenger = ws.socialWallet ? ws.socialWallet.toLowerCase() : null;
                if (!challenger || !ethers.isAddress(challenger)) {
                    sendSafe(ws, { type: 'ERROR', reason: 'Connect and verify your wallet to challenge a Position Bounty.' });
                    return;
                }
                if (social.isWalletFairPlayBanned(challenger)) {
                    sendSafe(ws, { type: 'ERROR', reason: '🛡️ This wallet is restricted from Position Bounties due to a Fair-Play violation.' });
                    return;
                }
                const cleanBountyId = String(message.bountyId || '').trim().toLowerCase();
                const bRec = positionBounties.find(x => String(x.bountyId).toLowerCase() === cleanBountyId);
                const nowSec = Math.floor(Date.now() / 1000);
                if (!bRec || !bRec.active || bRec.claimed || (bRec.deadline && bRec.deadline <= nowSec)) {
                    sendSafe(ws, { type: 'ERROR', reason: 'This Position Bounty is no longer active.' });
                    return;
                }
                if (challenger === bRec.creator) {
                    sendSafe(ws, { type: 'ERROR', reason: 'You cannot challenge your own Position Bounty.' });
                    return;
                }

                const tcCfg = getTimeControlConfig(bRec.timeControl);
                const challengerElo = getRating(challenger, tcCfg.ratingBucket);
                if (bRec.minElo > 0 && challengerElo < bRec.minElo) {
                    sendSafe(ws, { type: 'ERROR', reason: `Elo gate: Minimum ${bRec.minElo} ${tcCfg.ratingBucket.toUpperCase()} Elo required (yours: ${challengerElo}).` });
                    return;
                }

                const creatorPresence = social.computePresence(bRec.creator);
                if (creatorPresence.status === 'offline') {
                    sendSafe(ws, { type: 'ERROR', reason: `${bRec.creatorName || 'Bounty creator'} is currently offline. Message or follow them to arrange a duel.` });
                    return;
                }
                if (creatorPresence.status === 'in_match') {
                    sendSafe(ws, { type: 'ERROR', reason: `${bRec.creatorName || 'Bounty creator'} is currently in an active match.` });
                    return;
                }

                // Clear any prior pending duel from same challenger on this bounty
                for (const [did, existing] of pendingBountyDuels.entries()) {
                    if (existing.bountyId === cleanBountyId && existing.challengerWallet === challenger) {
                        if (existing.timeoutHandle) clearTimeout(existing.timeoutHandle);
                        pendingBountyDuels.delete(did);
                    }
                }

                const duelId = crypto.randomBytes(10).toString('hex');
                const challengerName = await fetchUsername(challenger);
                const expiresAt = Date.now() + 60000;
                const duel = {
                    duelId,
                    bountyId: cleanBountyId,
                    bountyTitle: bRec.title,
                    rewardEth: bRec.rewardEth,
                    timeControl: bRec.timeControl,
                    creatorWallet: bRec.creator,
                    creatorName: bRec.creatorName || social.getDisplayName(bRec.creator),
                    challengerWallet: challenger,
                    challengerName,
                    challengerElo,
                    expiresAt,
                    timeoutHandle: setTimeout(() => {
                        const d = pendingBountyDuels.get(duelId);
                        if (!d) return;
                        pendingBountyDuels.delete(duelId);
                        sendToAuthedWallet(d.challengerWallet, { type: 'BOUNTY_DUEL_EXPIRED', duelId });
                        sendToAuthedWallet(d.creatorWallet, { type: 'BOUNTY_DUEL_EXPIRED', duelId });
                    }, 60000)
                };
                pendingBountyDuels.set(duelId, duel);

                sendToAuthedWallet(bRec.creator, {
                    type: 'BOUNTY_DUEL_INCOMING',
                    duelId,
                    bountyId: cleanBountyId,
                    bountyTitle: bRec.title,
                    rewardEth: bRec.rewardEth,
                    timeControl: bRec.timeControl,
                    challengerWallet: challenger,
                    challengerName,
                    challengerElo,
                    expiresAt
                });
                sendSafe(ws, {
                    type: 'BOUNTY_DUEL_SENT',
                    duelId,
                    bountyId: cleanBountyId,
                    bountyTitle: bRec.title,
                    rewardEth: bRec.rewardEth,
                    creatorName: duel.creatorName,
                    expiresAt
                });
                return;
            }

            if (type === 'BOUNTY_DUEL_CANCEL') {
                const wallet = ws.socialWallet ? ws.socialWallet.toLowerCase() : null;
                const duel = pendingBountyDuels.get(message.duelId);
                if (!duel || duel.challengerWallet !== wallet) return;
                if (duel.timeoutHandle) clearTimeout(duel.timeoutHandle);
                pendingBountyDuels.delete(duel.duelId);
                sendToAuthedWallet(duel.creatorWallet, { type: 'BOUNTY_DUEL_EXPIRED', duelId: duel.duelId });
                return;
            }

            if (type === 'BOUNTY_DUEL_RESPOND') {
                const wallet = ws.socialWallet ? ws.socialWallet.toLowerCase() : null;
                const duel = pendingBountyDuels.get(message.duelId);
                if (!duel) {
                    sendSafe(ws, { type: 'ERROR', reason: 'Bounty challenge expired or already closed.' });
                    return;
                }
                if (duel.creatorWallet !== wallet) return;

                if (duel.timeoutHandle) clearTimeout(duel.timeoutHandle);
                pendingBountyDuels.delete(duel.duelId);

                if (!message.accepted) {
                    sendToAuthedWallet(duel.challengerWallet, {
                        type: 'BOUNTY_DUEL_DECLINED',
                        duelId: duel.duelId,
                        creatorName: duel.creatorName
                    });
                    return;
                }

                const bRec = positionBounties.find(x => String(x.bountyId).toLowerCase() === duel.bountyId);
                if (!bRec || !bRec.active || bRec.claimed) {
                    sendSafe(ws, { type: 'ERROR', reason: 'This Position Bounty is no longer active.' });
                    return;
                }

                // Verify still active on-chain before starting match
                try {
                    const chainB = await withTimeout(escrowContract.bounties(bRec.bountyId), 8000, 'bounties()');
                    if (!chainB.active || chainB.claimed) {
                        bRec.active = false;
                        bRec.claimed = Boolean(chainB.claimed);
                        saveBounties();
                        broadcastBountiesList();
                        sendSafe(ws, { type: 'ERROR', reason: 'Position Bounty is no longer active on-chain.' });
                        return;
                    }
                } catch (_) {}

                evictCompletedRoomsIfNeeded();
                const tcCfg = getTimeControlConfig(bRec.timeControl);
                const newMatchId = "0x" + crypto.randomBytes(32).toString('hex');
                const creatorColor = bRec.creatorColor === 'b' ? 'b' : 'w';
                const challengerColor = creatorColor === 'w' ? 'b' : 'w';

                const whiteWallet = creatorColor === 'w' ? bRec.creator : duel.challengerWallet;
                const blackWallet = creatorColor === 'b' ? bRec.creator : duel.challengerWallet;
                const whiteUsername = creatorColor === 'w' ? duel.creatorName : duel.challengerName;
                const blackUsername = creatorColor === 'b' ? duel.creatorName : duel.challengerName;

                const room = createRoomInstance(newMatchId, {
                    isPaidMode: false,
                    isFreeMode: false,
                    initialFen: bRec.fen,
                    bountyId: bRec.bountyId,
                    bountyTitle: bRec.title,
                    bountyCreator: bRec.creator,
                    bountyChallenger: duel.challengerWallet,
                    bountyRewardEth: bRec.rewardEth,
                    whiteTime: tcCfg.time,
                    blackTime: tcCfg.time,
                    whiteTimeMs: tcCfg.time * 1000,
                    blackTimeMs: tcCfg.time * 1000,
                    inc: tcCfg.inc,
                    incMs: tcCfg.inc * 1000,
                    timeControlName: tcCfg.name,
                    whiteWallet,
                    blackWallet,
                    whiteUsername,
                    blackUsername,
                    openingTimerStart: Date.now()
                });
                rooms.set(newMatchId, room);

                const commonPayload = {
                    type: 'BOUNTY_MATCH_STARTED',
                    matchId: newMatchId,
                    bountyId: bRec.bountyId,
                    bountyTitle: bRec.title,
                    bountyRewardEth: bRec.rewardEth,
                    bountyCreator: bRec.creator,
                    bountyChallenger: duel.challengerWallet,
                    initialFen: bRec.fen,
                    timeControl: tcCfg.name
                };

                sendToAuthedWallet(bRec.creator, {
                    ...commonPayload,
                    color: creatorColor,
                    opponentWallet: duel.challengerWallet,
                    opponentName: duel.challengerName
                });
                sendToAuthedWallet(duel.challengerWallet, {
                    ...commonPayload,
                    color: challengerColor,
                    opponentWallet: bRec.creator,
                    opponentName: duel.creatorName
                });

                social.notifyPresenceChange(bRec.creator);
                social.notifyPresenceChange(duel.challengerWallet);
                return;
            }

            // ---------- INSTANT ZERO-POPUP SESSION VAULT MATCHMAKING (V2) ----------
            if (type === 'QUEUE_VAULT_MATCH') {
                if (!isV2Contract) {
                    sendSafe(ws, { type: 'ERROR', reason: 'Session Vault requires LitChessEscrowV2 deployment.' });
                    return;
                }
                const wallet = ws.socialWallet ? ws.socialWallet.toLowerCase() : null;
                if (!wallet || !ethers.isAddress(wallet)) {
                    sendSafe(ws, { type: 'ERROR', reason: 'Authenticate your Web3 wallet session to use Instant Vault Matchmaking.' });
                    return;
                }
                if (social.isWalletFairPlayBanned(wallet)) {
                    sendSafe(ws, { type: 'ERROR', reason: '🛡️ This wallet is restricted from matchmaking due to a Fair-Play violation.' });
                    return;
                }

                const tcCfg = getTimeControlConfig(message.timeControl);
                const timeControl = tcCfg.name;
                const sidePref = Number(message.sidePref ?? 2);
                const asymmetricOdds = !!message.asymmetricOdds;
                let stakeWei;
                try {
                    stakeWei = ethers.parseEther(String(message.stake || '0.01'));
                } catch (_) {
                    sendSafe(ws, { type: 'ERROR', reason: 'Invalid vault wager amount.' });
                    return;
                }
                if (stakeWei <= 0n || stakeWei > ethers.parseEther('5')) {
                    sendSafe(ws, { type: 'ERROR', reason: 'Vault wager must be between 0.001 and 5 zkLTC.' });
                    return;
                }

                // Verify on-chain vault balance & active session key
                let vaultBal = 0n;
                let maxMatchCap = stakeWei;
                try {
                    const [bal, sess] = await Promise.all([
                        withTimeout(escrowContract.vaultBalances(wallet), 8000, 'vaultBalances'),
                        withTimeout(escrowContract.vaultSessions(wallet), 8000, 'vaultSessions')
                    ]);
                    vaultBal = BigInt(bal);
                    const nowSec = Math.floor(Date.now() / 1000);
                    if (vaultBal < stakeWei) {
                        sendSafe(ws, { type: 'ERROR', reason: 'Insufficient Session Vault balance. Deposit zkLTC in the Vault first.' });
                        return;
                    }
                    if (!sess.active || Number(sess.expiresAt) <= nowSec) {
                        sendSafe(ws, { type: 'ERROR', reason: 'Authorize your 24h Vault Session Key inside the Vault modal first.' });
                        return;
                    }
                    const remCap = BigInt(sess.maxSessionSpend) - BigInt(sess.spentAmount);
                    if (BigInt(sess.maxPerMatchStake) < stakeWei || remCap < stakeWei) {
                        sendSafe(ws, { type: 'ERROR', reason: 'Wager exceeds your Vault Session Key limit. Increase caps in Vault modal.' });
                        return;
                    }
                    maxMatchCap = BigInt(sess.maxPerMatchStake) < remCap ? BigInt(sess.maxPerMatchStake) : remCap;
                    if (vaultBal < maxMatchCap) maxMatchCap = vaultBal;
                } catch (err) {
                    sendSafe(ws, { type: 'ERROR', reason: 'Could not verify Session Vault on LitVM.' });
                    return;
                }

                const username = await fetchUsername(wallet);
                for (const tc of Object.keys(vaultQueues)) {
                    vaultQueues[tc] = vaultQueues[tc].filter(e => e.ws !== ws && e.wallet !== wallet);
                }

                const queue = vaultQueues[timeControl];
                if (queue.length >= MAX_QUEUE_PER_TC) {
                    sendSafe(ws, { type: 'ERROR', reason: 'Vault queue full, try again shortly.' });
                    return;
                }

                // Find compatible opponent (exact stake match; if both opted into asymmetricOdds, calibrate stakes!)
                const oppIdx = queue.findIndex(e =>
                    e.ws && e.ws.readyState === WebSocket.OPEN &&
                    e.wallet !== wallet &&
                    e.stakeWei === stakeWei &&
                    e.asymmetricOdds === asymmetricOdds
                );

                if (oppIdx === -1) {
                    queue.push({ ws, wallet, username, timeControl, sidePref, stakeWei, maxMatchCap, asymmetricOdds, queuedAt: Date.now() });
                    sendSafe(ws, { type: 'QUEUED_VAULT_MATCH', timeControl, stake: ethers.formatEther(stakeWei), queueSize: queue.length });
                    return;
                }

                const opp = queue.splice(oppIdx, 1)[0];
                let p1Color = 'w';
                if (opp.sidePref === 0 && sidePref !== 0) p1Color = 'w';
                else if (opp.sidePref === 1 && sidePref !== 1) p1Color = 'b';
                else if (sidePref === 0) p1Color = 'b';
                else if (sidePref === 1) p1Color = 'w';
                else p1Color = Math.random() < 0.5 ? 'w' : 'b';

                const whiteEntry = p1Color === 'w' ? opp : { ws, wallet, username, maxMatchCap };
                const blackEntry = p1Color === 'w' ? { ws, wallet, username, maxMatchCap } : opp;

                const eloW = getRating(whiteEntry.wallet, tcCfg.ratingBucket);
                const eloB = getRating(blackEntry.wallet, tcCfg.ratingBucket);
                const { wagerWhiteWei, wagerBlackWei } = computeEloCalibratedWagers(
                    stakeWei,
                    eloW,
                    eloB,
                    asymmetricOdds,
                    whiteEntry.maxMatchCap,
                    blackEntry.maxMatchCap
                );

                const newMatchId = "0x" + crypto.randomBytes(32).toString('hex');
                const deadline = Math.floor(Date.now() / 1000) + 120;
                const agreement = {
                    matchId: newMatchId,
                    playerWhite: ethers.getAddress(whiteEntry.wallet),
                    playerBlack: ethers.getAddress(blackEntry.wallet),
                    whiteUsername: whiteEntry.username,
                    blackUsername: blackEntry.username,
                    whiteWs: whiteEntry.ws,
                    blackWs: blackEntry.ws,
                    wagerWhiteWei,
                    wagerBlackWei,
                    timeControl,
                    tcIdx: tcCfg.idx,
                    deadline,
                    sigWhite: null,
                    sigBlack: null,
                    submitted: false,
                    createdAt: Date.now()
                };
                pendingVaultAgreements.set(newMatchId, agreement);

                const signReq = {
                    type: 'VAULT_MATCH_SIGN_REQUEST',
                    matchId: newMatchId,
                    domain: getEip712Domain(),
                    types: VAULT_MATCH_TYPES,
                    value: {
                        matchId: newMatchId,
                        playerWhite: agreement.playerWhite,
                        playerBlack: agreement.playerBlack,
                        wagerWhite: wagerWhiteWei.toString(),
                        wagerBlack: wagerBlackWei.toString(),
                        timeControl: tcCfg.idx,
                        deadline
                    }
                };
                sendSafe(agreement.whiteWs, signReq);
                sendSafe(agreement.blackWs, signReq);
                return;
            }

            if (type === 'CANCEL_VAULT_QUEUE') {
                for (const tc of Object.keys(vaultQueues)) {
                    vaultQueues[tc] = vaultQueues[tc].filter(e => e.ws !== ws);
                }
                sendSafe(ws, { type: 'QUEUE_CANCELLED' });
                return;
            }

            if (type === 'VAULT_MATCH_SIG') {
                const ag = pendingVaultAgreements.get(message.matchId);
                if (!ag || ag.submitted || !message.signature) return;
                const wallet = ws.socialWallet ? ws.socialWallet.toLowerCase() : null;
                if (!wallet) return;

                try {
                    const value = {
                        matchId: ag.matchId,
                        playerWhite: ag.playerWhite,
                        playerBlack: ag.playerBlack,
                        wagerWhite: ag.wagerWhiteWei,
                        wagerBlack: ag.wagerBlackWei,
                        timeControl: ag.tcIdx,
                        deadline: ag.deadline
                    };
                    const recovered = ethers.verifyTypedData(getEip712Domain(), VAULT_MATCH_TYPES, value, message.signature).toLowerCase();

                    if (wallet === ag.playerWhite.toLowerCase() && await isAuthorizedVaultSigner(ag.playerWhite, recovered)) {
                        ag.sigWhite = message.signature;
                    } else if (wallet === ag.playerBlack.toLowerCase() && await isAuthorizedVaultSigner(ag.playerBlack, recovered)) {
                        ag.sigBlack = message.signature;
                    } else {
                        sendSafe(ws, { type: 'ERROR', reason: 'Invalid Vault Match EIP-712 signature.' });
                        return;
                    }

                    if (ag.sigWhite && ag.sigBlack && !ag.submitted) {
                        ag.submitted = true;
                        pendingVaultAgreements.delete(ag.matchId);
                        relayer.enqueueStartVaultMatch(ag);
                    }
                } catch (err) {
                    sendSafe(ws, { type: 'ERROR', reason: 'Vault signature verification error.' });
                }
                return;
            }

            // ---------- MID-GAME DOUBLING CUBE PROTOCOL (V2) ----------
            if (type === 'CUBE_OFFER') {
                if (!currentMatchId || !isV2Contract) return;
                const room = rooms.get(currentMatchId);
                if (!room || room.gameEnded || !room.fundedFromVault || chessIsGameOver(room.chess)) return;
                const player = room.players.get(ws.sessionId);
                if (!player || !player.authenticated) return;

                if (room.chess.history().length < 4) {
                    sendSafe(ws, { type: 'ERROR', reason: 'Doubling Cube unlocks after Move 2.' });
                    return;
                }
                if (room.chess.turn() !== player.color) {
                    sendSafe(ws, { type: 'ERROR', reason: 'You may only offer the Doubling Cube on your turn.' });
                    return;
                }
                if (room.cubeOwner && room.cubeOwner !== player.color) {
                    sendSafe(ws, { type: 'ERROR', reason: 'Opponent currently holds exclusive ownership of the Doubling Cube.' });
                    return;
                }
                if ((room.cubeMultiplier || 1) >= 8) {
                    sendSafe(ws, { type: 'ERROR', reason: 'Doubling Cube is already at maximum (8x).' });
                    return;
                }
                if (room.cubeOffer || room.pendingCubeEscalation) {
                    sendSafe(ws, { type: 'ERROR', reason: 'A Doubling Cube proposal is already in progress.' });
                    return;
                }

                const nextMult = (room.cubeMultiplier || 1) * 2;
                const addW = room.wagerWhiteWei;
                const addB = room.wagerBlackWei;

                // Verify both players have enough Session Vault balance for the escalation
                try {
                    const [balW, balB] = await Promise.all([
                        withTimeout(escrowContract.vaultBalances(room.whiteWallet), 8000, 'vaultBalances(W)'),
                        withTimeout(escrowContract.vaultBalances(room.blackWallet), 8000, 'vaultBalances(B)')
                    ]);
                    if (BigInt(balW) < addW || BigInt(balB) < addB) {
                        sendSafe(ws, { type: 'ERROR', reason: 'One or both players have insufficient Vault balance to double.' });
                        return;
                    }
                } catch (_) {
                    sendSafe(ws, { type: 'ERROR', reason: 'Could not verify vault balances for Doubling Cube.' });
                    return;
                }

                room.cubeOffer = {
                    fromSessionId: ws.sessionId,
                    fromColor: player.color,
                    fromName: player.username || 'Opponent',
                    nextMultiplier: nextMult,
                    additionalWhiteWei: addW,
                    additionalBlackWei: addB,
                    createdAt: Date.now()
                };

                broadcastToRoom(currentMatchId, {
                    type: 'CUBE_OFFER',
                    fromClientId: ws.sessionId,
                    fromColor: player.color,
                    fromName: room.cubeOffer.fromName,
                    currentMultiplier: room.cubeMultiplier || 1,
                    nextMultiplier: nextMult,
                    newWhiteEth: Number(ethers.formatEther(addW * 2n)),
                    newBlackEth: Number(ethers.formatEther(addB * 2n))
                }, ws);

                sendSafe(ws, { type: 'CUBE_OFFER_SENT', nextMultiplier: nextMult });
                return;
            }

            if (type === 'CUBE_RESPONSE') {
                if (!currentMatchId || !isV2Contract) return;
                const room = rooms.get(currentMatchId);
                if (!room || room.gameEnded || !room.cubeOffer) return;
                const responder = room.players.get(ws.sessionId);
                if (!responder || !responder.authenticated || responder.color === room.cubeOffer.fromColor) return;

                const offer = room.cubeOffer;
                room.cubeOffer = null;

                if (!message.accepted) {
                    // Dropping the cube immediately concedes at the CURRENT (pre-double) stake
                    broadcastToRoom(currentMatchId, {
                        type: 'CUBE_DROPPED',
                        droppedByColor: responder.color,
                        winnerColor: offer.fromColor
                    });
                    finalizeGameEnd(room, currentMatchId, offer.fromColor, 'cube_drop');
                    return;
                }

                const cleanMatchId = ensureBytes32(currentMatchId);
                const deadline = Math.floor(Date.now() / 1000) + 120;
                const escalation = {
                    matchId: cleanMatchId,
                    newMultiplier: offer.nextMultiplier,
                    additionalWhiteWei: offer.additionalWhiteWei,
                    additionalBlackWei: offer.additionalBlackWei,
                    acceptorColor: responder.color,
                    deadline,
                    sigWhite: null,
                    sigBlack: null,
                    submitted: false
                };
                room.pendingCubeEscalation = escalation;

                broadcastToRoom(currentMatchId, {
                    type: 'CUBE_SIGN_REQUEST',
                    matchId: currentMatchId,
                    domain: getEip712Domain(),
                    types: DOUBLING_CUBE_TYPES,
                    value: {
                        matchId: cleanMatchId,
                        newMultiplier: escalation.newMultiplier,
                        additionalWhite: escalation.additionalWhiteWei.toString(),
                        additionalBlack: escalation.additionalBlackWei.toString(),
                        deadline
                    }
                });
                return;
            }

            if (type === 'CUBE_SIG') {
                if (!currentMatchId || !isV2Contract) return;
                const room = rooms.get(currentMatchId);
                if (!room || room.gameEnded || !room.pendingCubeEscalation || room.pendingCubeEscalation.submitted) return;
                const player = room.players.get(ws.sessionId);
                if (!player || !player.authenticated || !message.signature) return;

                const esc = room.pendingCubeEscalation;
                try {
                    const value = {
                        matchId: esc.matchId,
                        newMultiplier: esc.newMultiplier,
                        additionalWhite: esc.additionalWhiteWei,
                        additionalBlack: esc.additionalBlackWei,
                        deadline: esc.deadline
                    };
                    const recovered = ethers.verifyTypedData(getEip712Domain(), DOUBLING_CUBE_TYPES, value, message.signature).toLowerCase();
                    if (player.color === 'w' && await isAuthorizedVaultSigner(room.whiteWallet, recovered)) {
                        esc.sigWhite = message.signature;
                    } else if (player.color === 'b' && await isAuthorizedVaultSigner(room.blackWallet, recovered)) {
                        esc.sigBlack = message.signature;
                    } else {
                        sendSafe(ws, { type: 'ERROR', reason: 'Invalid Doubling Cube EIP-712 signature.' });
                        return;
                    }

                    if (esc.sigWhite && esc.sigBlack && !esc.submitted) {
                        esc.submitted = true;
                        relayer.enqueueEscalateCube(currentMatchId, room, esc);
                    }
                } catch (_) {
                    sendSafe(ws, { type: 'ERROR', reason: 'Doubling Cube signature verification error.' });
                }
                return;
            }

            // ---------- ZERO-TRUST EIP-712 CO-SIGNED SETTLEMENT ----------
            if (type === 'SETTLEMENT_SIG') {
                if (!currentMatchId || !isV2Contract) return;
                const room = rooms.get(currentMatchId);
                if (!room || !room.pendingSettlement || room.pendingSettlement.submitted) return;
                const player = room.players.get(ws.sessionId);
                if (!player || !player.authenticated || !message.signature) return;

                const st = room.pendingSettlement;
                try {
                    const value = {
                        matchId: st.matchId,
                        winner: st.winnerWallet,
                        moveCount: st.moveCount,
                        fenHash: st.fenHash,
                        cubeMultiplier: st.cubeMultiplier
                    };
                    const recovered = ethers.verifyTypedData(getEip712Domain(), STATE_SETTLEMENT_TYPES, value, message.signature).toLowerCase();

                    if (player.color === 'w' && await isAuthorizedVaultSigner(room.whiteWallet, recovered)) {
                        st.sigWhite = message.signature;
                    } else if (player.color === 'b' && await isAuthorizedVaultSigner(room.blackWallet, recovered)) {
                        st.sigBlack = message.signature;
                    }

                    if (st.sigWhite && st.sigBlack && !st.submitted) {
                        st.submitted = true;
                        if (st.fallbackTimer) clearTimeout(st.fallbackTimer);
                        relayer.enqueueSignedResolve(
                            currentMatchId,
                            st.winnerWallet,
                            room,
                            st.winnerColor,
                            st.reason,
                            st
                        );
                    }
                } catch (_) {}
                return;
            }

            // ---------- LEGACY SINGLE-RESULT SEARCH ----------
            if (type === 'SEARCH_USER') {
                const query = String(message.query || '').trim().toLowerCase();
                if (!query) return;
                let matchedAddr = null;
                if (query.startsWith('0x') && query.length >= 10) {
                    matchedAddr = Object.keys(playerRatings).find(a => a.startsWith(query)) || (query.length === 42 ? query : null);
                } else if (usernameToAddress.has(query)) {
                    matchedAddr = usernameToAddress.get(query);
                } else {
                    for (const [uname, addr] of usernameToAddress.entries()) {
                        if (uname.includes(query)) { matchedAddr = addr; break; }
                    }
                }
                if (!matchedAddr) {
                    sendSafe(ws, { type: 'SEARCH_USER_RESULT', query: message.query, found: false });
                    return;
                }
                const presence = social.computePresence(matchedAddr);
                sendSafe(ws, {
                    type: 'SEARCH_USER_RESULT',
                    query: message.query,
                    found: true,
                    username: await fetchUsername(matchedAddr),
                    wallet: matchedAddr,
                    ratings: getRatingsObject(matchedAddr),
                    isOnline: presence.status !== 'offline',
                    presence,
                    activeMatchId: presence.activeMatchId
                });
                return;
            }

            // ---------- TOURNAMENT ARENA (CRYPTOGRAPHICALLY AUTHENTICATED) ----------
            if (type === 'CREATE_OR_JOIN_TOURNEY') {
                const tourneyId = String(message.tourneyId || 'litforge-main-arena').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 48) || 'litforge-main-arena';
                const requestedWallet = String(message.wallet || '').toLowerCase();
                const authedWallet = ws.socialWallet ? ws.socialWallet.toLowerCase() : null;
                const guestId = normalizeGuestId(message.guestId, ws.sessionId);

                let t = tournaments.get(tourneyId);
                const wantPaid = t ? t.isPaid : !!message.isPaid;

                if (wantPaid) {
                    if (!authedWallet || !ethers.isAddress(authedWallet) || (requestedWallet && requestedWallet !== authedWallet)) {
                        sendSafe(ws, { type: 'ERROR', reason: 'Cryptographic wallet signature required for staked tournaments.' });
                        return;
                    }
                    try {
                        const tourneyBytes32 = ethers.id(tourneyId);
                        const hasPaidEntry = await withTimeout(escrowContract.tournamentParticipants(tourneyBytes32, authedWallet), 10000, 'tournamentParticipants');
                        if (!hasPaidEntry) {
                            sendSafe(ws, { type: 'ERROR', reason: 'On-chain tournament entry deposit not verified.' });
                            return;
                        }
                    } catch (err) {
                        sendSafe(ws, { type: 'ERROR', reason: 'Failed to verify tournament deposit on LitVM.' });
                        return;
                    }
                } else if (requestedWallet && (!authedWallet || requestedWallet !== authedWallet)) {
                    sendSafe(ws, { type: 'ERROR', reason: 'Authenticate your wallet session before joining with a wallet identity.' });
                    return;
                }

                const verifiedWallet = authedWallet || null;
                const participantKey = verifiedWallet || guestId;
                const username = await resolveParticipantName(message.username, verifiedWallet, guestId, ws.sessionId);
                const tcCfg = getTimeControlConfig(message.timeControl);

                if (!t) {
                    t = {
                        id: tourneyId,
                        name: String(message.name || `Arena #${tourneyId.slice(0, 8)}`).slice(0, 36),
                        entryFee: message.entryFee || '0.01',
                        timeControl: tcCfg.name,
                        isPaid: wantPaid,
                        status: 'active',
                        players: new Map(),
                        createdAt: Date.now()
                    };
                    tournaments.set(tourneyId, t);
                }

                if (!t.players.has(participantKey)) {
                    t.players.set(participantKey, { ws, username, guestId, points: 0, wins: 0, games: 0, inMatch: false });
                    if (verifiedWallet) social.emitActivityEvent(verifiedWallet, 'tournament', `entered Tournament Arena "${t.name}"`);
                } else {
                    const existing = t.players.get(participantKey);
                    existing.ws = ws;
                    existing.username = username;
                }

                broadcastTournamentUpdate(tourneyId);
                pairAvailableTournamentPlayers(tourneyId);
                return;
            }

            // ---------- FREE MATCHMAKING ----------
            if (type === 'QUEUE_FREE_MATCH') {
                const tcCfg = getTimeControlConfig(message.timeControl);
                const timeControl = tcCfg.name;
                const sidePref = Number(message.sidePref ?? 2);
                const requestedWallet = (message.wallet && ethers.isAddress(message.wallet))
                    ? String(message.wallet).toLowerCase()
                    : null;
                const wallet = (requestedWallet && ws.socialWallet && ws.socialWallet.toLowerCase() === requestedWallet)
                    ? requestedWallet
                    : null;
                if (wallet && social.isWalletFairPlayBanned(wallet)) {
                    sendSafe(ws, { type: 'ERROR', reason: '🛡️ This wallet is restricted from matchmaking due to a Fair-Play violation.' });
                    return;
                }
                const guestId = normalizeGuestId(message.guestId, ws.sessionId);
                const username = await resolveParticipantName(message.username, wallet, guestId, ws.sessionId);

                for (const tc of Object.keys(freeQueues)) {
                    freeQueues[tc] = freeQueues[tc].filter(e =>
                        e.ws !== ws && (!wallet || e.wallet !== wallet) && (!guestId || e.guestId !== guestId)
                    );
                }

                const queue = freeQueues[timeControl];
                if (queue.length >= MAX_QUEUE_PER_TC) {
                    sendSafe(ws, { type: 'ERROR', reason: 'Queue full, try again later.' });
                    return;
                }

                queue.push({ ws, timeControl, sidePref, wallet, guestId, username, queuedAt: Date.now() });
                sendSafe(ws, { type: 'QUEUED_FREE_MATCH', timeControl, queueSize: queue.length, username });

                if (queue.length >= 2) {
                    const p1 = queue.shift();
                    const p2 = queue.shift();
                    if (!p1.ws || p1.ws.readyState !== WebSocket.OPEN) {
                        if (p2.ws && p2.ws.readyState === WebSocket.OPEN) queue.unshift(p2);
                        return;
                    }
                    if (!p2.ws || p2.ws.readyState !== WebSocket.OPEN) {
                        queue.unshift(p1);
                        return;
                    }

                    const newMatchId = "0x" + crypto.randomBytes(32).toString('hex');
                    let p1Color = 'w';
                    if (p1.sidePref === 0 && p2.sidePref !== 0) p1Color = 'w';
                    else if (p1.sidePref === 1 && p2.sidePref !== 1) p1Color = 'b';
                    else if (p2.sidePref === 0) p1Color = 'b';
                    else if (p2.sidePref === 1) p1Color = 'w';
                    else p1Color = Math.random() < 0.5 ? 'w' : 'b';
                    const p2Color = p1Color === 'w' ? 'b' : 'w';

                    evictCompletedRoomsIfNeeded();
                    const room = createRoomInstance(newMatchId, {
                        isPaidMode: false,
                        isFreeMode: true,
                        whiteTime: tcCfg.time,
                        blackTime: tcCfg.time,
                        whiteTimeMs: tcCfg.time * 1000,
                        blackTimeMs: tcCfg.time * 1000,
                        inc: tcCfg.inc,
                        incMs: tcCfg.inc * 1000,
                        timeControlName: timeControl,
                        whiteWallet: p1Color === 'w' ? p1.wallet : p2.wallet,
                        blackWallet: p1Color === 'w' ? p2.wallet : p1.wallet,
                        whiteGuestId: p1Color === 'w' ? p1.guestId : p2.guestId,
                        blackGuestId: p1Color === 'w' ? p2.guestId : p1.guestId,
                        whiteUsername: p1Color === 'w' ? p1.username : p2.username,
                        blackUsername: p1Color === 'w' ? p2.username : p1.username,
                        openingTimerStart: Date.now()
                    });

                    room.clients.add(p1.ws);
                    room.clients.add(p2.ws);
                    room.players.set(p1.ws.sessionId, { ws: p1.ws, color: p1Color, wallet: p1.wallet, guestId: p1.guestId, authenticated: true, fixedColor: true, username: p1.username });
                    room.players.set(p2.ws.sessionId, { ws: p2.ws, color: p2Color, wallet: p2.wallet, guestId: p2.guestId, authenticated: true, fixedColor: true, username: p2.username });
                    rooms.set(newMatchId, room);

                    sendSafe(p1.ws, { type: 'FREE_MATCH_FOUND', matchId: newMatchId, color: p1Color, sessionId: p1.ws.sessionId, timeControl, myName: p1.username, opponentName: p2.username });
                    sendSafe(p2.ws, { type: 'FREE_MATCH_FOUND', matchId: newMatchId, color: p2Color, sessionId: p2.ws.sessionId, timeControl, myName: p2.username, opponentName: p1.username });

                    if (p1.wallet) social.notifyPresenceChange(p1.wallet);
                    if (p2.wallet) social.notifyPresenceChange(p2.wallet);
                }
                return;
            }

            if (type === 'CANCEL_FREE_QUEUE') {
                for (const tc of Object.keys(freeQueues)) {
                    freeQueues[tc] = freeQueues[tc].filter(entry => entry.ws !== ws);
                }
                sendSafe(ws, { type: 'QUEUE_CANCELLED' });
                return;
            }

            // ---------- JOIN OR SPECTATE A ROOM ----------
            if (type === 'JOIN_ROOM') {
                const {
                    matchId,
                    color,
                    isPaidMode: isPaid,
                    spectate,
                    timeControlVal,
                    timeControlName: reqTcName,
                    username: clientUsername,
                    wallet: rawClientWallet,
                    guestId: rawGuestId
                } = message;
                if (!matchId || typeof matchId !== 'string' || matchId.length > 128) return;
                currentMatchId = matchId;

                const requestedWallet = (rawClientWallet && ethers.isAddress(rawClientWallet))
                    ? String(rawClientWallet).toLowerCase()
                    : null;
                const verifiedFreeWallet = (requestedWallet && ws.socialWallet && ws.socialWallet.toLowerCase() === requestedWallet)
                    ? requestedWallet
                    : null;
                const clientGuestId = normalizeGuestId(rawGuestId, ws.sessionId);

                evictCompletedRoomsIfNeeded();
                if (rooms.size >= MAX_ROOMS && !rooms.has(matchId)) {
                    sendSafe(ws, { type: 'ERROR', reason: 'Server full, please try again later.' });
                    return;
                }

                if (isPaid && reqTcName && tcMap[String(reqTcName).toLowerCase()]) {
                    registerMatchTcHint(matchId, reqTcName);
                }

                let room = rooms.get(matchId);
                if (!room) {
                    const cleanKey = ensureBytes32(matchId).toLowerCase();
                    const effectiveTcName = reqTcName || paidMatchTcHints.get(cleanKey) || null;
                    const tcInfo = effectiveTcName ? getTimeControlConfig(effectiveTcName) : getTimeControlFromIndex(timeControlVal ?? 1);
                    room = createRoomInstance(matchId, {
                        isPaidMode: !!isPaid,
                        isFreeMode: !isPaid,
                        whiteTime: tcInfo.time,
                        blackTime: tcInfo.time,
                        whiteTimeMs: tcInfo.time * 1000,
                        blackTimeMs: tcInfo.time * 1000,
                        inc: tcInfo.inc,
                        incMs: tcInfo.inc * 1000,
                        requestedTimeControlName: effectiveTcName ? tcInfo.name : null,
                        timeControlName: tcInfo.name
                    });
                    rooms.set(matchId, room);
                } else {
                    if (isPaid && !room.isPaidMode) {
                        room.isPaidMode = true;
                        room.isFreeMode = false;
                    }
                    if (room.chess.history().length === 0 && (reqTcName === 'blitz3_2' || reqTcName === 'blitz5')) {
                        const tcInfo = getTimeControlConfig(reqTcName);
                        room.requestedTimeControlName = tcInfo.name;
                        room.timeControlName = tcInfo.name;
                        room.whiteTime = tcInfo.time;
                        room.blackTime = tcInfo.time;
                        room.whiteTimeMs = tcInfo.time * 1000;
                        room.blackTimeMs = tcInfo.time * 1000;
                        room.inc = tcInfo.inc;
                        room.incMs = tcInfo.inc * 1000;
                    }
                }

                room.clients.add(ws);

                if (spectate) {
                    room.spectators.add(ws.sessionId);
                    ws._spectatorName = await resolveParticipantName(clientUsername, verifiedFreeWallet, clientGuestId, ws.sessionId);
                    sendSafe(ws, { type: 'SPECTATOR_MODE', matchId, sessionId: ws.sessionId });
                    sendSafe(ws, buildGameStateSnapshot(room));
                    if (isV2Contract && room.isPaidMode) {
                        fetchPredictionPoolSnapshot(matchId).then((pool) => {
                            if (pool) sendSafe(ws, { type: 'PREDICTION_POOL_UPDATE', matchId, pool });
                        }).catch(() => {});
                    }
                    return;
                }

                const nonce = crypto.randomBytes(16).toString('hex');
                room.nonces.set(ws.sessionId, nonce);

                if (room.isPaidMode) {
                    await verifyPaidRoomOnChain(room, matchId, 4);

                    if (
                        room.onChainVerified &&
                        room.whiteWallet &&
                        room.blackWallet &&
                        requestedWallet &&
                        requestedWallet !== room.whiteWallet &&
                        requestedWallet !== room.blackWallet
                    ) {
                        room.spectators.add(ws.sessionId);
                        ws._spectatorName = await resolveParticipantName(clientUsername, verifiedFreeWallet, clientGuestId, ws.sessionId);
                        sendSafe(ws, { type: 'SPECTATOR_MODE', matchId, sessionId: ws.sessionId });
                        sendSafe(ws, buildGameStateSnapshot(room));
                        return;
                    }

                    let expectedColor = color || 'w';
                    if (requestedWallet && room.whiteWallet) {
                        expectedColor = (requestedWallet === room.whiteWallet) ? 'w' : 'b';
                    }

                    sendSafe(ws, {
                        type: 'ROOM_JOINED',
                        nonce,
                        sessionId: ws.sessionId,
                        color: expectedColor,
                        isPaidMode: true,
                        fundedFromVault: !!room.fundedFromVault,
                        authenticated: false
                    });

                    sendSafe(ws, buildGameStateSnapshot(room));
                    return;
                }

                const resolvedName = await resolveParticipantName(clientUsername, verifiedFreeWallet, clientGuestId, ws.sessionId);
                let existingPlayer = room.players.get(ws.sessionId);

                if (!existingPlayer) {
                    for (const [sid, p] of [...room.players.entries()]) {
                        const sameWallet = verifiedFreeWallet && p.wallet && p.wallet.toLowerCase() === verifiedFreeWallet;
                        const sameGuest = clientGuestId && p.guestId && p.guestId === clientGuestId;
                        if (sameWallet || sameGuest) {
                            if (p.disconnectTimer) { clearTimeout(p.disconnectTimer); p.disconnectTimer = null; }
                            if (p.ws && p.ws !== ws) {
                                room.clients.delete(p.ws);
                                try { p.ws.terminate(); } catch (_) {}
                            }
                            existingPlayer = {
                                ...p,
                                ws,
                                wallet: verifiedFreeWallet || p.wallet,
                                guestId: clientGuestId || p.guestId,
                                username: (p.username && !GENERIC_NAMES.has(p.username.toLowerCase())) ? p.username : resolvedName
                            };
                            room.players.delete(sid);
                            room.players.set(ws.sessionId, existingPlayer);
                            room.spectators.delete(ws.sessionId);
                            if (room.drawOfferFrom === sid) room.drawOfferFrom = ws.sessionId;
                            if (room.takebackOffer && room.takebackOffer.fromSessionId === sid) room.takebackOffer.fromSessionId = ws.sessionId;
                            broadcastToRoom(matchId, { type: 'OPPONENT_RECONNECTED' }, ws);
                            break;
                        }
                    }
                }

                if (!existingPlayer && room.players.size >= 2) {
                    room.spectators.add(ws.sessionId);
                    ws._spectatorName = resolvedName;
                    sendSafe(ws, { type: 'SPECTATOR_MODE', matchId, sessionId: ws.sessionId });
                    sendSafe(ws, buildGameStateSnapshot(room));
                    return;
                }

                if (!existingPlayer) {
                    const takenColors = [...room.players.values()].map(p => p.color);
                    let assignedColor = color;
                    if (verifiedFreeWallet && room.whiteWallet && verifiedFreeWallet === room.whiteWallet) assignedColor = 'w';
                    else if (verifiedFreeWallet && room.blackWallet && verifiedFreeWallet === room.blackWallet) assignedColor = 'b';
                    else if (clientGuestId && room.whiteGuestId && clientGuestId === room.whiteGuestId) assignedColor = 'w';
                    else if (clientGuestId && room.blackGuestId && clientGuestId === room.blackGuestId) assignedColor = 'b';

                    if (!assignedColor || takenColors.includes(assignedColor)) {
                        assignedColor = takenColors.includes('w') ? 'b' : 'w';
                    }
                    room.players.set(ws.sessionId, {
                        ws,
                        color: assignedColor,
                        wallet: verifiedFreeWallet,
                        guestId: clientGuestId,
                        authenticated: true,
                        username: resolvedName,
                        fixedColor: !!color
                    });
                } else {
                    existingPlayer.ws = ws;
                    if (verifiedFreeWallet) existingPlayer.wallet = verifiedFreeWallet;
                    if (clientGuestId) existingPlayer.guestId = clientGuestId;
                    if (!existingPlayer.username || GENERIC_NAMES.has(existingPlayer.username.toLowerCase())) {
                        existingPlayer.username = resolvedName;
                    }
                    if (existingPlayer.disconnectTimer) { clearTimeout(existingPlayer.disconnectTimer); existingPlayer.disconnectTimer = null; }
                }

                const myPlayer = room.players.get(ws.sessionId);
                if (myPlayer.color === 'w') {
                    if (myPlayer.wallet && !room.whiteWallet) room.whiteWallet = myPlayer.wallet;
                    if (myPlayer.guestId && !room.whiteGuestId) room.whiteGuestId = myPlayer.guestId;
                    room.whiteUsername = myPlayer.username;
                } else {
                    if (myPlayer.wallet && !room.blackWallet) room.blackWallet = myPlayer.wallet;
                    if (myPlayer.guestId && !room.blackGuestId) room.blackGuestId = myPlayer.guestId;
                    room.blackUsername = myPlayer.username;
                }

                if (room.players.size === 2 && !room.openingTimerStart) {
                    room.openingTimerStart = Date.now();
                }

                sendSafe(ws, {
                    type: 'ROOM_JOINED',
                    nonce,
                    sessionId: ws.sessionId,
                    color: myPlayer.color,
                    username: myPlayer.username,
                    isPaidMode: false,
                    authenticated: true
                });

                sendSafe(ws, buildGameStateSnapshot(room));

                if (room.players.size === 2) {
                    broadcastToRoom(matchId, { type: 'OPPONENT_JOINED' }, ws);
                    syncRoomPlayerIdentities(room);
                }
                if (myPlayer.wallet) social.notifyPresenceChange(myPlayer.wallet);
                return;
            }

            // ---------- WALLET AUTHENTICATION ----------
            if (type === 'SET_WALLET') {
                if (!currentMatchId || !message.wallet || !message.signature) {
                    sendSafe(ws, { type: 'ERROR', reason: 'Missing authentication parameters.' });
                    return;
                }
                const room = rooms.get(currentMatchId);
                if (!room) return;

                try {
                    const storedNonce = room.nonces.get(ws.sessionId);
                    if (!storedNonce) {
                        sendSafe(ws, { type: 'ERROR', reason: 'No session nonce. Rejoin.' });
                        return;
                    }

                    const cleanWallet = String(message.wallet).toLowerCase();
                    const expectedRoomMsg = `LITCHESS_AUTH_${cleanWallet}_${storedNonce}`;
                    const recovered = verifyDelegatedOrDirectSignature({
                        wallet: cleanWallet,
                        expectedActionMsg: expectedRoomMsg,
                        signature: message.signature,
                        delegateAddress: message.delegateAddress,
                        delegateSignature: message.delegateSignature,
                        delegateExpiresAt: message.delegateExpiresAt,
                        delegateMessage: message.delegateMessage,
                        expectedHost: ws._requestHost || ''
                    });

                    if (recovered !== cleanWallet) {
                        sendSafe(ws, { type: 'ERROR', reason: 'Invalid or expired cryptographic signature.' });
                        return;
                    }

                    room.nonces.set(ws.sessionId, crypto.randomBytes(16).toString('hex'));

                    if (message.isPaidMode || room.isPaidMode) {
                        room.isPaidMode = true;
                        room.isFreeMode = false;
                        await verifyPaidRoomOnChain(room, currentMatchId, 5);

                        if (room.challengePendingOpponent && room.whiteWallet === recovered && !room.blackWallet) {
                            const resolvedCreatorName = await fetchUsername(recovered);
                            room.whiteUsername = resolvedCreatorName;
                            room.players.set(ws.sessionId, {
                                ws,
                                color: 'w',
                                wallet: recovered,
                                authenticated: true,
                                fixedColor: true,
                                username: resolvedCreatorName
                            });
                            sendSafe(ws, {
                                type: 'WALLET_REGISTERED',
                                color: 'w',
                                username: resolvedCreatorName,
                                waitingForOpponent: true
                            });
                            sendSafe(ws, { type: 'RATINGS_UPDATED', ratings: getRatingsObject(recovered) });
                            return;
                        }

                        if (!room.onChainVerified || !room.whiteWallet || !room.blackWallet) {
                            sendSafe(ws, { type: 'ERROR', reason: 'Match not yet verified on-chain. Retrying...' });
                            return;
                        }

                        if (recovered !== room.whiteWallet && recovered !== room.blackWallet) {
                            room.players.delete(ws.sessionId);
                            room.spectators.add(ws.sessionId);
                            ws._spectatorName = await fetchUsername(recovered);
                            sendSafe(ws, { type: 'SPECTATOR_MODE', matchId: currentMatchId, sessionId: ws.sessionId });
                            sendSafe(ws, buildGameStateSnapshot(room));
                            return;
                        }
                    }

                    const authoritativeColor = (room.isPaidMode && room.whiteWallet && room.blackWallet)
                        ? ((recovered === room.whiteWallet) ? 'w' : 'b')
                        : null;

                    let player = room.players.get(ws.sessionId);
                    let wasReconnect = false;

                    for (const [sid, oldPlayer] of [...room.players.entries()]) {
                        if (sid !== ws.sessionId && (oldPlayer.wallet === recovered || (authoritativeColor && oldPlayer.color === authoritativeColor))) {
                            if (oldPlayer.disconnectTimer) { clearTimeout(oldPlayer.disconnectTimer); oldPlayer.disconnectTimer = null; }
                            if (oldPlayer.ws && oldPlayer.ws !== ws) {
                                room.clients.delete(oldPlayer.ws);
                                try { oldPlayer.ws.terminate(); } catch (_) {}
                            }
                            player = { ...oldPlayer, ws, wallet: recovered, authenticated: true };
                            room.players.delete(sid);
                            room.players.set(ws.sessionId, player);
                            room.spectators.delete(ws.sessionId);
                            if (room.drawOfferFrom === sid) room.drawOfferFrom = ws.sessionId;
                            if (room.takebackOffer && room.takebackOffer.fromSessionId === sid) room.takebackOffer.fromSessionId = ws.sessionId;
                            wasReconnect = true;
                        }
                    }

                    const resolvedUsername = await fetchUsername(recovered);

                    if (!player) {
                        let assignedColor = authoritativeColor;
                        if (!assignedColor) {
                            const takenColors = [...room.players.values()].map(p => p.color);
                            assignedColor = takenColors.includes('w') ? 'b' : 'w';
                        }
                        player = {
                            ws,
                            color: assignedColor,
                            wallet: recovered,
                            authenticated: true,
                            fixedColor: !!authoritativeColor,
                            username: resolvedUsername
                        };
                    } else {
                        if (authoritativeColor) {
                            player.color = authoritativeColor;
                            player.fixedColor = true;
                        } else if (!player.fixedColor) {
                            const otherAuth = [...room.players.values()].find(p => p !== player && p.authenticated);
                            if (otherAuth) player.color = otherAuth.color === 'w' ? 'b' : 'w';
                        }
                        player.wallet = recovered;
                        player.authenticated = true;
                        player.username = resolvedUsername;
                    }

                    if (!room.isPaidMode) {
                        if (player.color === 'w') room.whiteWallet = recovered;
                        else room.blackWallet = recovered;
                    }
                    if (player.color === 'w') room.whiteUsername = resolvedUsername;
                    else room.blackUsername = resolvedUsername;

                    room.players.set(ws.sessionId, player);
                    room.spectators.delete(ws.sessionId);

                    if (room.players.size === 2 && !room.openingTimerStart) {
                        room.openingTimerStart = Date.now();
                    }

                    sendSafe(ws, { type: 'WALLET_REGISTERED', color: player.color, username: player.username, fundedFromVault: !!room.fundedFromVault });
                    sendSafe(ws, { type: 'RATINGS_UPDATED', ratings: getRatingsObject(recovered) });
                    broadcastToRoom(currentMatchId, buildGameStateSnapshot(room));

                    if (wasReconnect) broadcastToRoom(currentMatchId, { type: 'OPPONENT_RECONNECTED' }, ws);
                    else if (room.players.size === 2) broadcastToRoom(currentMatchId, { type: 'OPPONENT_JOINED' }, ws);

                    syncRoomPlayerIdentities(room);
                    social.notifyPresenceChange(recovered);
                } catch (e) {
                    console.error('[SET_WALLET] Error:', e.message);
                    sendSafe(ws, { type: 'ERROR', reason: 'Authentication failure.' });
                }
                return;
            }

            // ---------- TIMEOUT CLAIM / CLOCK CHECK ----------
            if (type === 'CLAIM_TIMEOUT' || type === 'CHECK_CLOCK') {
                if (!currentMatchId) return;
                const room = rooms.get(currentMatchId);
                if (!room || room.gameEnded) return;
                if (room.chess.history().length < 2) return;

                const now = Date.now();
                const { whiteMs, blackMs, clocksActive } = getLiveClocksMs(room, now);
                if (room.chess.turn() === 'w' && whiteMs <= 0) { triggerFlagTimeout(room, currentMatchId, 'w'); return; }
                if (room.chess.turn() === 'b' && blackMs <= 0) { triggerFlagTimeout(room, currentMatchId, 'b'); return; }

                sendSafe(ws, {
                    type: 'CLOCK_SYNC',
                    whiteTime: msToSeconds(whiteMs),
                    blackTime: msToSeconds(blackMs),
                    turn: room.chess.turn(),
                    clocksActive,
                    inc: room.inc || 0,
                    serverNow: now
                });
                return;
            }

            // ---------- FAIR-PLAY BEHAVIORAL TELEMETRY ----------
            if (type === 'FAIRPLAY_TELEMETRY') {
                if (!currentMatchId) return;
                const room = rooms.get(currentMatchId);
                if (!room || room.gameEnded || chessIsGameOver(room.chess)) return;
                const player = room.players.get(ws.sessionId);
                if (!player) return;

                const tele = room.fairPlayTelemetry && room.fairPlayTelemetry[player.color];
                if (!tele) return;

                const now = Date.now();
                if (now - (tele.lastEventAt || 0) < 250) return;
                tele.lastEventAt = now;

                const evt = String(message.event || '').toUpperCase();
                if (evt === 'TAB_SWITCH' || evt === 'WINDOW_BLUR') {
                    const dur = Math.max(0, Math.min(120000, Number(message.durationMs || 0)));
                    if (dur >= 800) {
                        tele.tabBlurs = Math.min(200, (tele.tabBlurs || 0) + 1);
                        tele.totalBlurMs = (tele.totalBlurMs || 0) + dur;
                        tele.pendingBlurCount = (tele.pendingBlurCount || 0) + 1;
                        tele.pendingBlurMs = (tele.pendingBlurMs || 0) + dur;
                    }
                } else if (evt === 'FEN_COPY' || evt === 'PGN_COPY') {
                    tele.midGameFenCopies = Math.min(50, (tele.midGameFenCopies || 0) + 1);
                    tele.pendingFenCopy = true;
                }
                return;
            }

            // ---------- OPPONENT MANUAL FAIR-PLAY FLAG / DISPUTE ----------
            if (type === 'FAIRPLAY_FLAG_MATCH') {
                const targetMatchId = String(message.matchId || currentMatchId || '').trim();
                if (!targetMatchId) return;
                const room = rooms.get(targetMatchId);
                const reporterWallet = ws.socialWallet || (room && room.players.get(ws.sessionId)?.wallet) || null;
                let suspectWallet = message.suspectWallet || null;

                if (room && !suspectWallet) {
                    const mePlayer = room.players.get(ws.sessionId);
                    if (mePlayer) {
                        suspectWallet = mePlayer.color === 'w' ? room.blackWallet : room.whiteWallet;
                    }
                }

                const resFlag = social.flagMatchForFairPlay(
                    reporterWallet,
                    targetMatchId,
                    suspectWallet,
                    message.reason || 'Suspected computer assistance'
                );

                if (!resFlag) {
                    sendSafe(ws, { type: 'ERROR', reason: 'Could not submit Fair-Play flag.' });
                    return;
                }

                if (resFlag.duplicate) {
                    sendSafe(ws, { type: 'FAIRPLAY_FLAG_ACK', matchId: targetMatchId, duplicate: true, message: 'You already flagged this match for Fair-Play review.' });
                    return;
                }

                sendSafe(ws, {
                    type: 'FAIRPLAY_FLAG_ACK',
                    matchId: targetMatchId,
                    duplicate: false,
                    message: '🛡️ Match flagged for Fair-Play review. Automated engine & timing forensics have been attached.'
                });

                // Trigger immediate background audit if game ended and hasn't been audited yet
                if (room && room.gameEnded && !room.fairPlayReport && room.moveTelemetry && room.moveTelemetry.length >= 6) {
                    runPostGameFairPlayAudit(room, targetMatchId, null, 'manual_flag', false).catch(() => {});
                }
                return;
            }

            // ---------- CHESS MOVE ----------
            if (type === 'CHESS_MOVE') {
                if (!currentMatchId) return;
                const room = rooms.get(currentMatchId);
                if (!room || room.gameEnded) return;

                if (room.cubeOffer || room.pendingCubeEscalation) {
                    sendSafe(ws, { type: 'MOVE_ERROR', reason: 'Resolve pending Doubling Cube proposal before moving.' });
                    return;
                }

                const player = room.players.get(ws.sessionId);
                if (!player) { sendSafe(ws, { type: 'MOVE_ERROR', reason: 'Player not found' }); return; }
                if (room.isPaidMode && !player.authenticated) { sendSafe(ws, { type: 'MOVE_ERROR', reason: 'Not authenticated' }); return; }
                if (room.chess.turn() !== player.color) { sendSafe(ws, { type: 'MOVE_ERROR', reason: 'Not your turn' }); return; }

                const now = Date.now();
                const plyBeforeMove = room.chess.history().length;

                if (plyBeforeMove >= 2 && room.turnStartedAt) {
                    const oneWayCompMs = Math.min(MAX_LAG_COMP_MS, Math.max(0, Math.round((ws.rttMs || (DEFAULT_LAG_COMP_MS * 2)) / 2)));
                    const rawElapsedMs = Math.max(0, now - room.turnStartedAt);
                    const effectiveElapsedMs = Math.max(0, rawElapsedMs - oneWayCompMs);

                    const currentRemainingMs = player.color === 'w' ? room.whiteTimeMs : room.blackTimeMs;
                    const updatedRemainingMs = currentRemainingMs - effectiveElapsedMs;

                    if (updatedRemainingMs <= 0) {
                        triggerFlagTimeout(room, currentMatchId, player.color);
                        return;
                    }

                    if (player.color === 'w') {
                        room.whiteTimeMs = updatedRemainingMs;
                        room.whiteTime = msToSeconds(room.whiteTimeMs);
                    } else {
                        room.blackTimeMs = updatedRemainingMs;
                        room.blackTime = msToSeconds(room.blackTimeMs);
                    }
                }

                const fenBeforeMove = room.chess.fen();
                const legalMoveCountBefore = room.chess.moves().length;
                const serverThinkMs = room.lastMoveRecordedAt
                    ? Math.max(0, now - room.lastMoveRecordedAt)
                    : (room.turnStartedAt ? Math.max(0, now - room.turnStartedAt) : 0);

                let move = null;
                try {
                    if (typeof message.from !== 'string' || typeof message.to !== 'string') throw new Error('bad input');
                    const promo = ['q', 'r', 'b', 'n'].includes(message.promotion) ? message.promotion : 'q';
                    move = room.chess.move({ from: message.from, to: message.to, promotion: promo });
                } catch (_) {
                    move = null;
                }

                if (!move) {
                    sendSafe(ws, { type: 'MOVE_ERROR', reason: 'Illegal move' });
                    return;
                }

                // Authoritative server-side anti-cheat telemetry record for this ply
                const playerTele = room.fairPlayTelemetry && room.fairPlayTelemetry[player.color];
                room.moveTelemetry.push({
                    ply: plyBeforeMove + 1,
                    color: player.color,
                    from: move.from,
                    to: move.to,
                    promotion: move.promotion || null,
                    san: move.san,
                    fenBefore: fenBeforeMove,
                    legalMoveCount: legalMoveCountBefore,
                    thinkMs: Math.min(600000, serverThinkMs),
                    isPremove: Boolean(message.isPremove),
                    tabBlurBeforeMoveMs: playerTele ? (playerTele.pendingBlurMs || 0) : 0,
                    blurCountBeforeMove: playerTele ? (playerTele.pendingBlurCount || 0) : 0,
                    fenCopiedBeforeMove: playerTele ? Boolean(playerTele.pendingFenCopy) : false,
                    timestamp: now
                });
                if (playerTele) {
                    playerTele.pendingBlurMs = 0;
                    playerTele.pendingBlurCount = 0;
                    playerTele.pendingFenCopy = false;
                }
                room.lastMoveRecordedAt = now;

                room.drawOfferFrom = null;
                if (room.takebackOffer) {
                    room.takebackOffer = null;
                    broadcastToRoom(currentMatchId, { type: 'TAKEBACK_CANCELLED', reason: 'move_played' });
                }
                const plyAfterMove = room.chess.history().length;
                let incAddedThisMove = 0;

                if (plyAfterMove === 1) {
                    room.openingTimerStart = now;
                    room.turnStartedAt = null;
                } else if (plyAfterMove === 2) {
                    room.openingTimerStart = null;
                    room.turnStartedAt = now;
                } else {
                    if (room.incMs > 0) {
                        incAddedThisMove = room.incMs;
                        if (player.color === 'w') {
                            room.whiteTimeMs += room.incMs;
                            room.whiteTime = msToSeconds(room.whiteTimeMs);
                        } else {
                            room.blackTimeMs += room.incMs;
                            room.blackTime = msToSeconds(room.blackTimeMs);
                        }
                    }
                    room.turnStartedAt = now;
                }
                room.moveIncHistory.push({ color: player.color, incAddedMs: incAddedThisMove });

                // Auto-lock V2 spectator prediction pool after Move 10 (ply 20) to block engine frontrunning
                if (isV2Contract && room.isPaidMode && plyAfterMove === 20 && !room.predictionPoolLocked) {
                    room.predictionPoolLocked = true;
                    const cId = ensureBytes32(currentMatchId);
                    escrowContract.predictionPools(cId).then((pool) => {
                        const tot = BigInt(pool.totalWhite || 0) + BigInt(pool.totalBlack || 0) + BigInt(pool.totalDraw || 0);
                        if (tot > 0n && !pool.locked) {
                            relayer.enqueueLockPredictionPool(currentMatchId);
                        }
                    }).catch(() => {});
                }

                room.lastSyncBroadcastAt = now;
                const clocksActive = plyAfterMove >= 2 && !chessIsGameOver(room.chess);
                const wSec = msToSeconds(room.whiteTimeMs);
                const bSec = msToSeconds(room.blackTimeMs);

                broadcastToRoom(currentMatchId, {
                    type: 'OPPONENT_MOVE',
                    fromClientId: ws.sessionId,
                    from: move.from,
                    to: move.to,
                    promotion: move.promotion || 'q',
                    san: move.san,
                    fen: room.chess.fen(),
                    whiteTime: wSec,
                    blackTime: bSec,
                    turn: room.chess.turn(),
                    clocksActive,
                    inc: room.inc || 0,
                    serverNow: now
                }, ws);

                sendSafe(ws, {
                    type: 'CLOCK_SYNC',
                    whiteTime: wSec,
                    blackTime: bSec,
                    turn: room.chess.turn(),
                    clocksActive,
                    inc: room.inc || 0,
                    serverNow: now
                });

                if (chessIsGameOver(room.chess)) {
                    const isMate = chessIsCheckmate(room.chess);
                    const winnerColor = isMate ? (room.chess.turn() === 'w' ? 'b' : 'w') : null;
                    const reason = getChessGameEndReason(room.chess);
                    finalizeGameEnd(room, currentMatchId, winnerColor, reason);
                }
                return;
            }

            // ---------- RESIGN ----------
            if (type === 'RESIGN') {
                if (!currentMatchId) return;
                const room = rooms.get(currentMatchId);
                if (!room || room.gameEnded) return;
                const player = room.players.get(ws.sessionId);
                if (!player || (room.isPaidMode && !player.authenticated)) {
                    sendSafe(ws, { type: 'ERROR', reason: 'Not authenticated.' });
                    return;
                }
                if (room.chess.history().length < 2) {
                    sendSafe(ws, { type: 'ERROR', reason: 'Use Abort before the game has started.' });
                    return;
                }
                const winnerColor = player.color === 'w' ? 'b' : 'w';
                broadcastToRoom(currentMatchId, { type: 'RESIGN', fromClientId: ws.sessionId, winnerColor }, ws);
                finalizeGameEnd(room, currentMatchId, winnerColor, 'resignation');
                return;
            }

            // ---------- ABORT ----------
            if (type === 'ABORT_MATCH') {
                if (!currentMatchId) return;
                const room = rooms.get(currentMatchId);
                if (!room || room.gameEnded) return;
                const player = room.players.get(ws.sessionId);
                if (!player || (room.isPaidMode && !player.authenticated)) {
                    sendSafe(ws, { type: 'ERROR', reason: 'Not authenticated to abort this match.' });
                    return;
                }
                if (room.chess.history().length >= 2) {
                    sendSafe(ws, { type: 'ERROR', reason: 'Cannot abort after game has started.' });
                    return;
                }
                abortRoomAndRefund(room, currentMatchId, 'player_abort');
                return;
            }

            // ---------- DRAW OFFER & RESPONSE ----------
            if (type === 'DRAW_OFFER') {
                if (!currentMatchId) return;
                const room = rooms.get(currentMatchId);
                if (!room || chessIsGameOver(room.chess) || room.gameEnded) return;
                const player = room.players.get(ws.sessionId);
                if (player && (!room.isPaidMode || player.authenticated)) {
                    room.drawOfferFrom = ws.sessionId;
                    broadcastToRoom(currentMatchId, { type: 'DRAW_OFFER', fromClientId: ws.sessionId }, ws);
                }
                return;
            }

            if (type === 'DRAW_RESPONSE') {
                if (!currentMatchId) return;
                const room = rooms.get(currentMatchId);
                if (!room || room.gameEnded) return;
                const responder = room.players.get(ws.sessionId);
                if (responder && (!room.isPaidMode || responder.authenticated) && room.drawOfferFrom && room.drawOfferFrom !== ws.sessionId) {
                    if (message.accepted) {
                        broadcastToRoom(currentMatchId, { type: 'DRAW_RESPONSE', fromClientId: ws.sessionId, accepted: true });
                        finalizeGameEnd(room, currentMatchId, null, 'mutual_agreement');
                    } else {
                        broadcastToRoom(currentMatchId, { type: 'DRAW_RESPONSE', fromClientId: ws.sessionId, accepted: false }, ws);
                    }
                    room.drawOfferFrom = null;
                }
                return;
            }

            // ---------- TAKEBACK ----------
            if (type === 'TAKEBACK_OFFER') {
                if (!currentMatchId) return;
                const room = rooms.get(currentMatchId);
                if (!room || room.gameEnded || chessIsGameOver(room.chess)) return;
                const player = room.players.get(ws.sessionId);
                if (!player || (room.isPaidMode && !player.authenticated)) {
                    sendSafe(ws, { type: 'ERROR', reason: 'Not authenticated.' });
                    return;
                }
                const historyLen = room.chess.history().length;
                const pliesToUndo = (room.chess.turn() !== player.color) ? 1 : 2;
                if (historyLen < pliesToUndo) {
                    sendSafe(ws, { type: 'ERROR', reason: 'No move available to take back.' });
                    return;
                }
                if (room.takebackOffer && room.takebackOffer.fromSessionId === ws.sessionId) {
                    sendSafe(ws, { type: 'ERROR', reason: 'Takeback request already pending.' });
                    return;
                }
                room.takebackOffer = { fromSessionId: ws.sessionId, fromColor: player.color, pliesToUndo, plyCountAtOffer: historyLen };
                broadcastToRoom(currentMatchId, {
                    type: 'TAKEBACK_OFFER',
                    fromClientId: ws.sessionId,
                    fromColor: player.color,
                    fromName: player.username || 'Opponent',
                    pliesToUndo
                }, ws);
                sendSafe(ws, { type: 'TAKEBACK_SENT', pliesToUndo });
                return;
            }

            if (type === 'TAKEBACK_RESPONSE') {
                if (!currentMatchId) return;
                const room = rooms.get(currentMatchId);
                if (!room || room.gameEnded || chessIsGameOver(room.chess)) return;
                const responder = room.players.get(ws.sessionId);
                if (!responder || (room.isPaidMode && !responder.authenticated)) return;

                const offer = room.takebackOffer;
                if (!offer || offer.fromSessionId === ws.sessionId) return;
                room.takebackOffer = null;

                if (!message.accepted) {
                    broadcastToRoom(currentMatchId, { type: 'TAKEBACK_DECLINED', fromClientId: ws.sessionId });
                    return;
                }
                if (room.chess.history().length !== offer.plyCountAtOffer) {
                    broadcastToRoom(currentMatchId, { type: 'TAKEBACK_CANCELLED', reason: 'board_changed' });
                    return;
                }

                const now = Date.now();
                const { whiteMs, blackMs } = getLiveClocksMs(room, now);
                room.whiteTimeMs = whiteMs;
                room.blackTimeMs = blackMs;

                let actuallyUndone = 0;
                for (let i = 0; i < offer.pliesToUndo; i++) {
                    const undone = room.chess.undo();
                    if (!undone) break;
                    actuallyUndone++;
                    if (Array.isArray(room.moveTelemetry)) room.moveTelemetry.pop();
                    const incRec = room.moveIncHistory.pop();
                    if (incRec && incRec.incAddedMs > 0) {
                        if (incRec.color === 'w') room.whiteTimeMs = Math.max(1000, room.whiteTimeMs - incRec.incAddedMs);
                        else room.blackTimeMs = Math.max(1000, room.blackTimeMs - incRec.incAddedMs);
                    }
                }

                room.whiteTime = msToSeconds(room.whiteTimeMs);
                room.blackTime = msToSeconds(room.blackTimeMs);
                room.drawOfferFrom = null;

                const plyAfter = room.chess.history().length;
                if (plyAfter >= 2) { room.turnStartedAt = now; room.openingTimerStart = null; }
                else { room.turnStartedAt = null; room.openingTimerStart = now; }
                room.lastSyncBroadcastAt = now;

                const verboseHistory = room.chess.history({ verbose: true });
                broadcastToRoom(currentMatchId, {
                    type: 'TAKEBACK_ACCEPTED',
                    fen: room.chess.fen(),
                    moves: verboseHistory.map(m => ({ from: m.from, to: m.to, promotion: m.promotion || 'q', san: m.san })),
                    turn: room.chess.turn(),
                    whiteTime: room.whiteTime,
                    blackTime: room.blackTime,
                    clocksActive: plyAfter >= 2,
                    inc: room.inc || 0,
                    serverNow: now,
                    undonePlies: actuallyUndone,
                    requestedByColor: offer.fromColor
                });
                return;
            }

            // ---------- SPECTATOR CHAT ----------
            if (type === 'SPECTATOR_CHAT') {
                if (!currentMatchId) return;
                const room = rooms.get(currentMatchId);
                if (!room || !room.spectators.has(ws.sessionId)) return;

                const cleanText = String(message.text || '').trim();
                if (!cleanText) return;
                if (RESTRICTED_WORDS.some(w => cleanText.toLowerCase().includes(w))) {
                    sendSafe(ws, { type: 'ERROR', reason: 'Message blocked by server moderation.' });
                    return;
                }
                const senderName = ws._spectatorName || String(message.sender || 'Spectator').slice(0, 24);
                broadcastToSpectators(currentMatchId, {
                    type: 'RECEIVE_SPECTATOR_CHAT',
                    fromClientId: ws.sessionId,
                    sender: senderName,
                    text: cleanText.slice(0, 200)
                }, ws);
                return;
            }

            // ---------- CHAT & REMATCH (STRICTLY SANITIZED) ----------
            if (['CHAT_MESSAGE', 'REMATCH_OFFER', 'REMATCH_RESPONSE'].includes(type)) {
                if (!currentMatchId) return;
                const room = rooms.get(currentMatchId);
                if (!room) return;
                const rp = room.players.get(ws.sessionId);
                if (!rp || (room.isPaidMode && !rp.authenticated)) return;

                if (type === 'CHAT_MESSAGE') {
                    const cleanText = String(message.text || '').toLowerCase();
                    if (RESTRICTED_WORDS.some(w => cleanText.includes(w))) {
                        sendSafe(ws, { type: 'ERROR', reason: 'Message blocked by server moderation.' });
                        return;
                    }
                    broadcastToRoom(currentMatchId, {
                        type: 'RECEIVE_CHAT',
                        fromClientId: ws.sessionId,
                        sender: rp.username || 'Player',
                        text: String(message.text || '').slice(0, 200)
                    }, ws);
                } else if (type === 'REMATCH_OFFER') {
                    broadcastToRoom(currentMatchId, { type: 'REMATCH_OFFER', fromClientId: ws.sessionId }, ws);
                } else if (type === 'REMATCH_RESPONSE') {
                    broadcastToRoom(currentMatchId, { type: 'REMATCH_RESPONSE', accepted: !!message.accepted, fromClientId: ws.sessionId }, ws);
                }
                return;
            }
        } catch (err) {
            console.error('[WS ERROR] Failed to process message:', err.message);
        }
    });

    ws.on('close', () => {
        const c = (connsPerIp.get(ip) || 1) - 1;
        if (c <= 0) connsPerIp.delete(ip);
        else connsPerIp.set(ip, c);

        if (ws.sessionId) clientMessageCounts.delete(ws.sessionId);

        social.onDisconnect(ws);

        for (const tc of Object.keys(freeQueues)) {
            freeQueues[tc] = freeQueues[tc].filter(entry => entry.ws !== ws);
        }
        for (const tc of Object.keys(vaultQueues)) {
            vaultQueues[tc] = vaultQueues[tc].filter(entry => entry.ws !== ws);
        }

        if (currentMatchId && rooms.has(currentMatchId)) {
            const room = rooms.get(currentMatchId);
            room.clients.delete(ws);
            room.spectators.delete(ws.sessionId);
            room.nonces.delete(ws.sessionId);

            const player = room.players.get(ws.sessionId);
            if (player && (!room.isPaidMode || player.authenticated) && !room.gameEnded && !room.txPending) {
                broadcastToRoom(currentMatchId, { type: 'OPPONENT_DISCONNECTED' }, ws);

                if (room.chess.history().length < 2) {
                    player.disconnectTimer = setTimeout(() => {
                        const currentRoom = rooms.get(currentMatchId);
                        if (currentRoom && !currentRoom.gameEnded && currentRoom.chess.history().length < 2) {
                            const activePlayer = currentRoom.players.get(ws.sessionId);
                            if (activePlayer && (!activePlayer.ws || activePlayer.ws.readyState !== WebSocket.OPEN)) {
                                abortRoomAndRefund(currentRoom, currentMatchId, 'disconnect_before_start');
                            }
                        }
                    }, 25000);
                } else if (!chessIsGameOver(room.chess)) {
                    player.disconnectTimer = setTimeout(() => {
                        const currentRoom = rooms.get(currentMatchId);
                        if (currentRoom && !currentRoom.gameEnded) {
                            const activePlayer = currentRoom.players.get(ws.sessionId);
                            if (activePlayer && (!activePlayer.ws || activePlayer.ws.readyState !== WebSocket.OPEN)) {
                                const winnerColor = player.color === 'w' ? 'b' : 'w';
                                broadcastToRoom(currentMatchId, { type: 'TIME_OUT', winnerColor, flaggedColor: player.color });
                                finalizeGameEnd(currentRoom, currentMatchId, winnerColor, 'abandonment');
                            }
                        }
                    }, 60000);
                }
            }
        }
    });
});

server.on('close', () => clearInterval(heartbeatInterval));

// =====================================================================
// 9. BOOT SEQUENCE & GRACEFUL SHUTDOWN
// =====================================================================
async function gracefulShutdown(signal) {
    console.log(`[SHUTDOWN] Received ${signal}. Flushing persistent stores...`);
    try {
        await saveRatings();
        await saveBounties();
        if (typeof social.flush === 'function') await social.flush();
    } catch (_) {}
    process.exit(0);
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

(async function bootServer() {
    await initExternalStorage();
    await loadRatings();
    await loadBounties();
    if (typeof social.init === 'function') await social.init();
    else if (typeof social.loadDb === 'function') await social.loadDb();
    rehydrateFairPlayHoldsOnBoot();

    await detectChainAndContractVersion();

    httpServer.listen(PORT, '0.0.0.0', () => {
        console.log(`🚀 LitChess V3 Web App & Zero-Trust Oracle live at: http://localhost:${PORT}`);
        console.log(`🛡️  Admin Console: authMode=${getEffectiveAdminAuthMode()} | customSecretPath=${ADMIN_CUSTOM_PATH_ACTIVE ? 'ENABLED' : 'DEFAULT (/admin)'}`);

        const SELF_URL = process.env.RENDER_EXTERNAL_URL;
        if (SELF_URL) {
            const clientLib = SELF_URL.startsWith('https://') ? https : http;
            console.log(`[KEEPALIVE] Self-ping enabled → ${SELF_URL}/health every 10 min`);
            setInterval(() => {
                clientLib.get(`${SELF_URL}/health`, r => r.resume()).on('error', () => {});
            }, 10 * 60 * 1000);
        }
    });
})();

process.on('unhandledRejection', e => console.error('[UNHANDLED]', e));
