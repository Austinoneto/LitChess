/**
 * ============================================================================
 * LITCHESS SOCIAL, PRESENCE, DMs, CLUBS & DIRECT CHALLENGE ENGINE (HARDENED)
 * File: social-server.js (Imported by server.js)
 * Security & Reliability Upgrades:
 *  - Serialized & debounced atomic persistence queue (prevents concurrent .tmp corruption)
 *  - Expiring 24h delegated session key verification via server.js verifier
 *  - Zero private key handling in DIRECT_CHALLENGE_SEND (accepts challengeSignature only)
 *  - Graceful flush() hook for SIGTERM/SIGINT shutdown
 * ============================================================================
 */

const path = require('path');
const crypto = require('crypto');
const ethers = require('ethers');

let archiveMatchPermanently = async () => null;
try {
    const archiver = require('./perma-archive');
    if (archiver && typeof archiver.archiveMatchPermanently === 'function') {
        archiveMatchPermanently = archiver.archiveMatchPermanently;
    }
} catch (err) {
    console.warn('[ARCHIVE] ./perma-archive.js not found — permanent Arweave archiving skipped.');
}

const SOCIAL_DB_FILE = path.join(__dirname, 'social_db.json');
const DEFAULT_PRIVACY = {
    challenges: 'everyone',
    dms: 'everyone'
};

function createEmptyDb() {
    return {
        users: {},
        friendships: [],
        follows: [],
        directMessages: [],
        matches: [],
        clubs: {},
        activityFeed: [],
        reports: [],
        pendingClaims: [],
        fairPlayProfiles: {},
        fairPlayAudits: [],
        fairPlayFlags: [],
        fairPlayHolds: [],
        moderationNotices: [],
        appeals: []
    };
}

function createSocialServer(deps) {
    const {
        storage,
        rooms,
        playerRatings,
        usernameToAddress,
        ensurePlayerRecord,
        getRatingsObject,
        fetchUsername,
        sendSafe,
        RESTRICTED_WORDS = [],
        createDirectFreeRoom,
        registerMatchTcHint,
        verifyDelegatedOrDirectSignature
    } = deps;

    let db = createEmptyDb();
    const onlineSockets = new Map();
    const directChallenges = new Map();

    // Serialized debounced persistence queue to prevent .tmp race conditions
    let saveQueue = Promise.resolve();
    let saveTimer = null;
    let dirty = false;

    function executeSaveNow() {
        dirty = false;
        saveQueue = saveQueue
            .then(() => storage.saveJSON('social_db', SOCIAL_DB_FILE, db))
            .catch(err => console.error('[SOCIAL] Persist error:', err.message));
        return saveQueue;
    }

    function saveDb() {
        dirty = true;
        if (!saveTimer) {
            saveTimer = setTimeout(() => {
                saveTimer = null;
                if (dirty) executeSaveNow();
            }, 250);
        }
        return saveQueue;
    }

    async function flush() {
        if (saveTimer) {
            clearTimeout(saveTimer);
            saveTimer = null;
        }
        if (dirty) {
            await executeSaveNow();
        } else {
            await saveQueue;
        }
    }

    async function init() {
        try {
            const parsed = await storage.loadJSON('social_db', SOCIAL_DB_FILE, createEmptyDb());
            db = {
                users: (parsed && parsed.users) || {},
                friendships: Array.isArray(parsed?.friendships) ? parsed.friendships : [],
                follows: Array.isArray(parsed?.follows) ? parsed.follows : [],
                directMessages: Array.isArray(parsed?.directMessages) ? parsed.directMessages : [],
                matches: Array.isArray(parsed?.matches) ? parsed.matches : [],
                clubs: (parsed && parsed.clubs) || {},
                activityFeed: Array.isArray(parsed?.activityFeed) ? parsed.activityFeed : [],
                reports: Array.isArray(parsed?.reports) ? parsed.reports : [],
                pendingClaims: Array.isArray(parsed?.pendingClaims) ? parsed.pendingClaims : [],
                fairPlayProfiles: (parsed && parsed.fairPlayProfiles && typeof parsed.fairPlayProfiles === 'object') ? parsed.fairPlayProfiles : {},
                fairPlayAudits: Array.isArray(parsed?.fairPlayAudits) ? parsed.fairPlayAudits : [],
                fairPlayFlags: Array.isArray(parsed?.fairPlayFlags) ? parsed.fairPlayFlags : [],
                fairPlayHolds: Array.isArray(parsed?.fairPlayHolds) ? parsed.fairPlayHolds : [],
                moderationNotices: Array.isArray(parsed?.moderationNotices) ? parsed.moderationNotices : [],
                appeals: Array.isArray(parsed?.appeals) ? parsed.appeals : []
            };
            for (const [w, u] of Object.entries(db.users)) {
                if (u && u.username && !String(u.username).includes('...')) {
                    usernameToAddress.set(String(u.username).toLowerCase(), w.toLowerCase());
                }
            }
            console.log(`[SOCIAL] Loaded social graph (${Object.keys(db.users).length} users, ${db.friendships.length} links, ${Object.keys(db.clubs).length} clubs, ${db.matches.length} matches)`);
        } catch (err) {
            console.error('[SOCIAL] Failed to initialize social DB — starting clean:', err.message);
            db = createEmptyDb();
        }
    }

    function upsertPendingClaim(wallet, claimData) {
        const w = normalizeWallet(wallet);
        if (!w || !claimData || !claimData.matchId) return null;
        const cleanMatchId = String(claimData.matchId).toLowerCase();
        let existing = db.pendingClaims.find(c => c.wallet === w && String(c.matchId).toLowerCase() === cleanMatchId);
        if (existing) {
            if (claimData.amount !== undefined) existing.amount = String(claimData.amount);
            if (claimData.label) existing.label = String(claimData.label).slice(0, 80);
            if (claimData.reason) existing.reason = String(claimData.reason).slice(0, 160);
            if (claimData.status) existing.status = claimData.status;
            existing.updatedAt = Date.now();
        } else {
            existing = {
                id: crypto.randomBytes(8).toString('hex'),
                wallet: w,
                kind: claimData.kind || 'challenge_refund',
                matchId: cleanMatchId,
                amount: String(claimData.amount || '0'),
                label: String(claimData.label || 'Staked Challenge').slice(0, 80),
                reason: String(claimData.reason || 'Refundable staked match').slice(0, 160),
                status: claimData.status || 'claimable',
                createdAt: Date.now(),
                updatedAt: Date.now()
            };
            db.pendingClaims.unshift(existing);
            if (db.pendingClaims.length > 500) db.pendingClaims.length = 500;
        }
        saveDb();
        return existing;
    }

    function removePendingClaim(wallet, matchId) {
        const w = normalizeWallet(wallet);
        if (!w || !matchId) return false;
        const cleanMatchId = String(matchId).toLowerCase();
        const before = db.pendingClaims.length;
        db.pendingClaims = db.pendingClaims.filter(c => !(c.wallet === w && String(c.matchId).toLowerCase() === cleanMatchId));
        if (db.pendingClaims.length !== before) {
            saveDb();
            return true;
        }
        return false;
    }

    function getPendingClaimsForWallet(wallet) {
        const w = normalizeWallet(wallet);
        if (!w) return [];
        const activeOutgoingIds = new Set();
        const now = Date.now();
        for (const ch of directChallenges.values()) {
            if (ch.fromWallet === w && ch.isPaid && ch.matchId && ch.expiresAt > now) {
                activeOutgoingIds.add(String(ch.matchId).toLowerCase());
            }
        }
        return db.pendingClaims
            .filter(c => c.wallet === w)
            .map(c => ({
                ...c,
                status: activeOutgoingIds.has(String(c.matchId).toLowerCase()) ? 'waiting_invite' : 'claimable'
            }));
    }

    // =========================================================================
    // 2. IDENTITY, PRESENCE & RELATIONSHIP HELPERS
    // =========================================================================
    function normalizeWallet(addr) {
        if (!addr || typeof addr !== 'string') return null;
        const clean = addr.trim().toLowerCase();
        if (!/^0x[0-9a-f]{40}$/.test(clean)) return null;
        if (clean === ethers.ZeroAddress.toLowerCase()) return null;
        return clean;
    }

    function ensureSocialUser(wallet, knownUsername = null) {
        const w = normalizeWallet(wallet);
        if (!w) return null;
        if (!db.users[w]) {
            db.users[w] = {
                wallet: w,
                username: null,
                privacy: { ...DEFAULT_PRIVACY },
                notes: {},
                clubId: null,
                totalZkLtcWon: 0,
                currentStreak: 0,
                bestStreak: 0,
                lastSeen: Date.now(),
                createdAt: Date.now()
            };
        }
        const u = db.users[w];
        if (!u.privacy) u.privacy = { ...DEFAULT_PRIVACY };
        if (!u.notes) u.notes = {};
        if (knownUsername && typeof knownUsername === 'string') {
            const trimmed = knownUsername.trim();
            if (trimmed && !trimmed.includes('...') && !trimmed.startsWith('Guest')) {
                u.username = trimmed;
                usernameToAddress.set(trimmed.toLowerCase(), w);
            }
        }
        return u;
    }

    function getDisplayName(wallet) {
        const w = normalizeWallet(wallet);
        if (!w) return 'Guest';
        if (db.users[w] && db.users[w].username) return db.users[w].username;
        if (playerRatings[w] && playerRatings[w].username) return playerRatings[w].username;
        return w.slice(0, 6) + '...' + w.slice(-4);
    }

    function getClubTagForWallet(wallet) {
        const w = normalizeWallet(wallet);
        if (!w || !db.users[w] || !db.users[w].clubId) return null;
        const club = db.clubs[db.users[w].clubId];
        return club ? club.tag : null;
    }

    function sendToWallet(wallet, payload) {
        const w = normalizeWallet(wallet);
        if (!w) return;
        const socks = onlineSockets.get(w);
        if (!socks || socks.size === 0) return;
        const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
        for (const sock of socks) {
            sendSafe(sock, serialized);
        }
    }

    function findActiveMatchForWallet(wallet) {
        const w = normalizeWallet(wallet);
        if (!w) return null;
        for (const [matchId, room] of rooms.entries()) {
            if (room.gameEnded) continue;
            if (room.whiteWallet === w || room.blackWallet === w) {
                return { matchId, timeControl: room.timeControlName || 'blitz', isPaid: !!room.isPaidMode };
            }
            for (const [, p] of room.players) {
                if (p.wallet && p.wallet.toLowerCase() === w) {
                    return { matchId, timeControl: room.timeControlName || 'blitz', isPaid: !!room.isPaidMode };
                }
            }
        }
        return null;
    }

    function computePresence(wallet) {
        const w = normalizeWallet(wallet);
        if (!w) return { status: 'offline', activeMatchId: null, lastSeen: null };

        const activeMatch = findActiveMatchForWallet(w);
        if (activeMatch) {
            return {
                status: 'in_match',
                activeMatchId: activeMatch.matchId,
                timeControl: activeMatch.timeControl,
                isPaid: activeMatch.isPaid,
                lastSeen: Date.now()
            };
        }

        const socks = onlineSockets.get(w);
        if (socks && socks.size > 0) {
            let anyActive = false;
            for (const s of socks) {
                if (s.presenceState !== 'away') {
                    anyActive = true;
                    break;
                }
            }
            return {
                status: anyActive ? 'online' : 'away',
                activeMatchId: null,
                lastSeen: Date.now()
            };
        }

        const u = db.users[w];
        return {
            status: 'offline',
            activeMatchId: null,
            lastSeen: u ? (u.lastSeen || null) : null
        };
    }

    function getAcceptedFriendWallets(wallet) {
        const w = normalizeWallet(wallet);
        if (!w) return [];
        const res = [];
        for (const f of db.friendships) {
            if (f.status !== 'accepted') continue;
            if (f.requester === w) res.push(f.recipient);
            else if (f.recipient === w) res.push(f.requester);
        }
        return res;
    }

    function getFollowerWallets(wallet) {
        const w = normalizeWallet(wallet);
        if (!w) return [];
        return db.follows.filter(f => f.target === w).map(f => f.follower);
    }

    function getFollowingWallets(wallet) {
        const w = normalizeWallet(wallet);
        if (!w) return [];
        return db.follows.filter(f => f.follower === w).map(f => f.target);
    }

    function isBlockedBetween(w1, w2) {
        const a = normalizeWallet(w1);
        const b = normalizeWallet(w2);
        if (!a || !b) return false;
        return db.friendships.some(f =>
            f.status === 'blocked' &&
            ((f.requester === a && f.recipient === b) || (f.requester === b && f.recipient === a))
        );
    }

    function hasBlocked(blocker, target) {
        const a = normalizeWallet(blocker);
        const b = normalizeWallet(target);
        if (!a || !b) return false;
        return db.friendships.some(f => f.status === 'blocked' && f.requester === a && f.recipient === b);
    }

    function getRelationship(viewerWallet, targetWallet) {
        const me = normalizeWallet(viewerWallet);
        const target = normalizeWallet(targetWallet);
        if (!me || !target) return 'none';
        if (me === target) return 'self';

        const blockEdge = db.friendships.find(f =>
            f.status === 'blocked' &&
            ((f.requester === me && f.recipient === target) || (f.requester === target && f.recipient === me))
        );
        if (blockEdge) {
            return blockEdge.requester === me ? 'blocked_by_me' : 'blocked_by_them';
        }

        const edge = db.friendships.find(f =>
            (f.requester === me && f.recipient === target) ||
            (f.requester === target && f.recipient === me)
        );
        if (!edge) return 'none';
        if (edge.status === 'accepted') return 'friends';
        if (edge.status === 'pending') {
            return edge.requester === me ? 'outgoing_request' : 'incoming_request';
        }
        return 'none';
    }

    function notifyPresenceChange(wallet) {
        const w = normalizeWallet(wallet);
        if (!w) return;
        const presence = computePresence(w);
        const username = getDisplayName(w);
        const clubTag = getClubTagForWallet(w);
        const watchers = new Set([...getAcceptedFriendWallets(w), ...getFollowerWallets(w)]);
        const payload = {
            type: 'FRIEND_PRESENCE_UPDATE',
            wallet: w,
            username,
            clubTag,
            presence
        };
        for (const watcher of watchers) {
            sendToWallet(watcher, payload);
        }
    }

    function getThreadId(w1, w2) {
        return [w1.toLowerCase(), w2.toLowerCase()].sort().join('_');
    }

    function getUnreadCountsForWallet(wallet) {
        const w = normalizeWallet(wallet);
        const bySender = {};
        let total = 0;
        if (!w) return { total: 0, bySender };
        for (const msg of db.directMessages) {
            if (msg.recipient === w && !msg.readAt) {
                bySender[msg.sender] = (bySender[msg.sender] || 0) + 1;
                total++;
            }
        }
        return { total, bySender };
    }

    function buildFriendsSyncPayload(wallet) {
        const w = normalizeWallet(wallet);
        const u = ensureSocialUser(w);
        const unread = getUnreadCountsForWallet(w);

        const friends = getAcceptedFriendWallets(w).map(fw => ({
            wallet: fw,
            username: getDisplayName(fw),
            clubTag: getClubTagForWallet(fw),
            ratings: getRatingsObject(fw),
            presence: computePresence(fw),
            unreadDms: unread.bySender[fw] || 0
        }));

        const statusRank = { in_match: 0, online: 1, away: 2, offline: 3 };
        friends.sort((a, b) =>
            (statusRank[a.presence.status] ?? 4) - (statusRank[b.presence.status] ?? 4) ||
            (b.ratings.blitz || 2000) - (a.ratings.blitz || 2000)
        );

        const following = getFollowingWallets(w).map(tw => ({
            wallet: tw,
            username: getDisplayName(tw),
            clubTag: getClubTagForWallet(tw),
            ratings: getRatingsObject(tw),
            presence: computePresence(tw)
        }));
        following.sort((a, b) =>
            (statusRank[a.presence.status] ?? 4) - (statusRank[b.presence.status] ?? 4) ||
            (b.ratings.blitz || 2000) - (a.ratings.blitz || 2000)
        );

        const incomingRequests = db.friendships
            .filter(f => f.status === 'pending' && f.recipient === w)
            .map(f => ({
                id: f.id,
                wallet: f.requester,
                username: getDisplayName(f.requester),
                clubTag: getClubTagForWallet(f.requester),
                ratings: getRatingsObject(f.requester),
                presence: computePresence(f.requester),
                createdAt: f.createdAt
            }));

        const outgoingRequests = db.friendships
            .filter(f => f.status === 'pending' && f.requester === w)
            .map(f => ({
                id: f.id,
                wallet: f.recipient,
                username: getDisplayName(f.recipient),
                clubTag: getClubTagForWallet(f.recipient),
                ratings: getRatingsObject(f.recipient),
                presence: computePresence(f.recipient),
                createdAt: f.createdAt
            }));

        const blocked = db.friendships
            .filter(f => f.status === 'blocked' && f.requester === w)
            .map(f => ({
                wallet: f.recipient,
                username: getDisplayName(f.recipient)
            }));

        const threadPartners = new Map();
        for (const msg of db.directMessages) {
            if (msg.sender === w || msg.recipient === w) {
                const partner = msg.sender === w ? msg.recipient : msg.sender;
                if (!hasBlocked(w, partner)) {
                    const prev = threadPartners.get(partner);
                    if (!prev || msg.createdAt > prev.lastTimestamp) {
                        threadPartners.set(partner, {
                            wallet: partner,
                            username: getDisplayName(partner),
                            clubTag: getClubTagForWallet(partner),
                            lastMessage: msg.body,
                            lastTimestamp: msg.createdAt,
                            unread: unread.bySender[partner] || 0,
                            presence: computePresence(partner)
                        });
                    }
                }
            }
        }
        const dmThreads = [...threadPartners.values()].sort((a, b) => b.lastTimestamp - a.lastTimestamp);

        const incomingChallenges = [];
        const now = Date.now();
        for (const ch of directChallenges.values()) {
            if (ch.toWallet === w && ch.expiresAt > now) {
                incomingChallenges.push({
                    challengeId: ch.challengeId,
                    fromWallet: ch.fromWallet,
                    fromName: ch.fromName,
                    fromRatings: getRatingsObject(ch.fromWallet),
                    timeControl: ch.timeControl,
                    sidePref: ch.sidePref,
                    isPaid: ch.isPaid,
                    stake: ch.stake,
                    matchId: ch.matchId,
                    challengeSignature: ch.challengeSignature || null,
                    expiresAt: ch.expiresAt
                });
            }
        }

        const myClub = u.clubId && db.clubs[u.clubId] ? buildClubSummary(db.clubs[u.clubId], true) : null;
        const modInbox = getModerationInboxForWallet(w);

        return {
            type: 'FRIENDS_SYNC',
            me: {
                wallet: w,
                username: getDisplayName(w),
                privacy: u.privacy || { ...DEFAULT_PRIVACY },
                clubId: u.clubId || null,
                clubTag: myClub ? myClub.tag : null,
                totalZkLtcWon: Number((u.totalZkLtcWon || 0).toFixed(4)),
                currentStreak: u.currentStreak || 0,
                bestStreak: u.bestStreak || 0
            },
            friends,
            following,
            incomingRequests,
            outgoingRequests,
            blocked,
            dmThreads,
            unreadDmTotal: unread.total,
            incomingChallenges,
            pendingClaims: getPendingClaimsForWallet(w),
            myClub,
            activityFeed: getFilteredActivityFeed(w),
            moderationNotices: modInbox.notices,
            unreadModerationTotal: modInbox.unreadCount,
            fairPlayStatus: modInbox.fairPlayStatus,
            myActiveAppeal: modInbox.activeAppeal
        };
    }

    function pushSyncToWallet(wallet) {
        const w = normalizeWallet(wallet);
        if (!w || !onlineSockets.has(w)) return;
        sendToWallet(w, buildFriendsSyncPayload(w));
    }

    // =========================================================================
    // 3. ACTIVITY FEED ENGINE
    // =========================================================================
    function emitActivityEvent(actorWallet, kind, text, extra = {}) {
        const actor = normalizeWallet(actorWallet);
        if (!actor) return;
        const event = {
            id: crypto.randomBytes(8).toString('hex'),
            actor,
            actorName: getDisplayName(actor),
            actorClubTag: getClubTagForWallet(actor),
            kind,
            text,
            matchId: extra.matchId || null,
            clubId: extra.clubId || null,
            createdAt: Date.now()
        };
        db.activityFeed.unshift(event);
        if (db.activityFeed.length > 150) {
            db.activityFeed.length = 150;
        }
        saveDb();

        const audience = new Set([actor, ...getAcceptedFriendWallets(actor), ...getFollowerWallets(actor)]);
        for (const target of audience) {
            sendToWallet(target, { type: 'ACTIVITY_EVENT', event });
        }
    }

    function getFilteredActivityFeed(wallet) {
        const w = normalizeWallet(wallet);
        if (!w) return db.activityFeed.slice(0, 25);
        const socialCircle = new Set([w, ...getAcceptedFriendWallets(w), ...getFollowingWallets(w)]);
        const personal = db.activityFeed.filter(e => socialCircle.has(e.actor));
        if (personal.length < 10) {
            const seen = new Set(personal.map(e => e.id));
            const globalPad = db.activityFeed.filter(e => !seen.has(e.id)).slice(0, 15 - personal.length);
            return [...personal, ...globalPad].sort((a, b) => b.createdAt - a.createdAt).slice(0, 25);
        }
        return personal.slice(0, 25);
    }

    // =========================================================================
    // 4. HEAD-TO-HEAD (H2H), RIVALRIES & MATCH HISTORY RECORDER
    // =========================================================================
    function computeHeadToHead(viewerWallet, targetWallet) {
        const me = normalizeWallet(viewerWallet);
        const them = normalizeWallet(targetWallet);
        if (!me || !them || me === them) return null;

        let myWins = 0;
        let theirWins = 0;
        let draws = 0;
        let lastPlayed = null;
        const recentSeries = [];

        for (const m of db.matches) {
            const isPair = (m.white === me && m.black === them) || (m.white === them && m.black === me);
            if (!isPair) continue;

            if (!lastPlayed || m.timestamp > lastPlayed) lastPlayed = m.timestamp;
            let outcome = 'D';
            if (!m.winner || m.winner === ethers.ZeroAddress) {
                draws++;
            } else if (m.winner === me) {
                myWins++;
                outcome = 'W';
            } else {
                theirWins++;
                outcome = 'L';
            }
            if (recentSeries.length < 5) {
                recentSeries.push({ matchId: m.matchId, outcome, timeControl: m.timeControl, isPaid: m.isPaid });
            }
        }

        const total = myWins + theirWins + draws;
        return {
            total,
            myWins,
            theirWins,
            draws,
            isRival: total >= 3,
            lastPlayed,
            recentSeries
        };
    }

    function recordMatchCompleted(info) {
        const {
            matchId,
            whiteWallet,
            blackWallet,
            whiteUsername,
            blackUsername,
            winnerWallet,
            winnerColor,
            reason,
            timeControl,
            isPaid,
            wagerEth,
            pgn,
            moveCount,
            newWhiteRating,
            newBlackRating,
            oldWhiteRating,
            oldBlackRating
        } = info;

        const wWhite = normalizeWallet(whiteWallet);
        const wBlack = normalizeWallet(blackWallet);
        const wWinner = normalizeWallet(winnerWallet);

        const matchRecord = {
            matchId: String(matchId || crypto.randomBytes(16).toString('hex')),
            white: wWhite,
            black: wBlack,
            whiteName: whiteUsername || (wWhite ? getDisplayName(wWhite) : 'White'),
            blackName: blackUsername || (wBlack ? getDisplayName(wBlack) : 'Black'),
            winner: wWinner || null,
            winnerColor: winnerColor || null,
            reason: reason || 'completed',
            timeControl: timeControl || 'blitz',
            isPaid: !!isPaid,
            wagerEth: Number(wagerEth || 0),
            pgn: String(pgn || ''),
            moveCount: Number(moveCount || 0),
            arweaveTxId: null,
            timestamp: Date.now()
        };

        let storedRecord = db.matches.find(m => m.matchId === matchRecord.matchId);
        if (!storedRecord) {
            db.matches.unshift(matchRecord);
            if (db.matches.length > 2000) db.matches.length = 2000;
            storedRecord = matchRecord;
        }

        if (!storedRecord.arweaveTxId && storedRecord.pgn && storedRecord.moveCount >= 2) {
            Promise.resolve()
                .then(() => archiveMatchPermanently(storedRecord))
                .then((res) => {
                    if (res && res.txId) {
                        storedRecord.arweaveTxId = res.txId;
                        storedRecord.archivedAt = Date.now();
                        saveDb();
                        const archiveEvent = {
                            type: 'MATCH_ARCHIVED',
                            matchId: storedRecord.matchId,
                            arweaveTxId: res.txId,
                            url: res.url
                        };
                        if (wWhite) sendToWallet(wWhite, archiveEvent);
                        if (wBlack) sendToWallet(wBlack, archiveEvent);
                    }
                })
                .catch((err) => {
                    console.warn('[ARCHIVE] Background archive error:', err.message);
                });
        }

        if (wWhite) {
            const uW = ensureSocialUser(wWhite, matchRecord.whiteName);
            if (wWinner === wWhite) {
                uW.currentStreak = (uW.currentStreak || 0) + 1;
                if (uW.currentStreak > (uW.bestStreak || 0)) uW.bestStreak = uW.currentStreak;
                if (isPaid && wagerEth > 0) uW.totalZkLtcWon = Number(((uW.totalZkLtcWon || 0) + Number(wagerEth)).toFixed(6));
            } else {
                uW.currentStreak = 0;
            }
        }
        if (wBlack) {
            const uB = ensureSocialUser(wBlack, matchRecord.blackName);
            if (wWinner === wBlack) {
                uB.currentStreak = (uB.currentStreak || 0) + 1;
                if (uB.currentStreak > (uB.bestStreak || 0)) uB.bestStreak = uB.currentStreak;
                if (isPaid && wagerEth > 0) uB.totalZkLtcWon = Number(((uB.totalZkLtcWon || 0) + Number(wagerEth)).toFixed(6));
            } else {
                uB.currentStreak = 0;
            }
        }

        saveDb();

        if (wWinner && isPaid && wagerEth > 0) {
            const loserName = wWinner === wWhite ? matchRecord.blackName : matchRecord.whiteName;
            emitActivityEvent(
                wWinner,
                'wager_win',
                `won a ${wagerEth} zkLTC ${matchRecord.timeControl} match vs ${loserName}`,
                { matchId: matchRecord.matchId }
            );
        } else if (wWinner && wWhite && wBlack) {
            const loserName = wWinner === wWhite ? matchRecord.blackName : matchRecord.whiteName;
            const uWin = db.users[wWinner];
            if (uWin && uWin.currentStreak >= 3) {
                emitActivityEvent(
                    wWinner,
                    'streak',
                    `is on a 🔥 ${uWin.currentStreak}-game win streak (defeated ${loserName})`,
                    { matchId: matchRecord.matchId }
                );
            }
        }

        const checkMilestone = (wallet, oldR, newR) => {
            if (!wallet || !oldR || !newR || newR <= oldR) return;
            const prevStep = Math.floor(oldR / 50);
            const nextStep = Math.floor(newR / 50);
            if (nextStep > prevStep && newR >= 2050) {
                emitActivityEvent(
                    wallet,
                    'milestone',
                    `reached ${nextStep * 50} ${matchRecord.timeControl.toUpperCase()} ELO!`,
                    { matchId: matchRecord.matchId }
                );
            }
        };
        checkMilestone(wWhite, oldWhiteRating, newWhiteRating);
        checkMilestone(wBlack, oldBlackRating, newBlackRating);

        if (wWhite && wBlack) {
            const h2h = computeHeadToHead(wWhite, wBlack);
            if (h2h && h2h.total === 3) {
                emitActivityEvent(
                    wWhite,
                    'rivalry',
                    `ignited a ⚔️ Rivalry with ${matchRecord.blackName} (${h2h.myWins}-${h2h.theirWins})`,
                    { matchId: matchRecord.matchId }
                );
            }
        }

        if (wWhite) notifyPresenceChange(wWhite);
        if (wBlack) notifyPresenceChange(wBlack);
    }

    // =========================================================================
    // 5. CLUBS / GUILDS ENGINE
    // =========================================================================
    function buildClubSummary(club, includeDetails = false) {
        if (!club) return null;
        const memberRows = (club.members || []).map(mw => {
            const r = getRatingsObject(mw);
            return {
                wallet: mw,
                username: getDisplayName(mw),
                blitz: r.blitz || 2000,
                bullet: r.bullet || 2000,
                rapid: r.rapid || 2000,
                presence: computePresence(mw),
                isOwner: mw === club.owner
            };
        });
        memberRows.sort((a, b) => b.blitz - a.blitz);
        const avgBlitz = memberRows.length > 0
            ? Math.round(memberRows.reduce((acc, m) => acc + m.blitz, 0) / memberRows.length)
            : 2000;

        const base = {
            id: club.id,
            name: club.name,
            tag: club.tag,
            description: club.description || '',
            owner: club.owner,
            ownerName: getDisplayName(club.owner),
            memberCount: memberRows.length,
            avgBlitz,
            tourneyId: `club-${club.id}-arena`,
            createdAt: club.createdAt
        };

        if (includeDetails) {
            base.members = memberRows;
            base.messages = (club.messages || []).slice(-50);
        }
        return base;
    }

    // =========================================================================
    // 6. PROFILE BUILDER
    // =========================================================================
    function buildProfilePayload(viewerWallet, targetWallet) {
        const tw = normalizeWallet(targetWallet);
        if (!tw) return null;
        const u = ensureSocialUser(tw);
        const ratings = getRatingsObject(tw);
        const presence = computePresence(tw);
        const rel = getRelationship(viewerWallet, tw);
        const isFollowing = viewerWallet
            ? db.follows.some(f => f.follower === normalizeWallet(viewerWallet) && f.target === tw)
            : false;

        const recentGames = [];
        const recentForm = [];
        for (const m of db.matches) {
            if (m.white !== tw && m.black !== tw) continue;
            let resultForTarget = 'D';
            if (m.winner && m.winner !== ethers.ZeroAddress) {
                resultForTarget = m.winner === tw ? 'W' : 'L';
            }
            if (recentForm.length < 5) recentForm.push(resultForTarget);
            if (recentGames.length < 10) {
                recentGames.push({
                    matchId: m.matchId,
                    white: m.white,
                    black: m.black,
                    whiteName: m.whiteName,
                    blackName: m.blackName,
                    result: resultForTarget,
                    winnerColor: m.winnerColor,
                    reason: m.reason || 'completed',
                    timeControl: m.timeControl,
                    isPaid: m.isPaid,
                    wagerEth: m.wagerEth,
                    pgn: m.pgn,
                    moveCount: m.moveCount,
                    arweaveTxId: m.arweaveTxId || null,
                    timestamp: m.timestamp
                });
            }
            if (recentGames.length >= 10) break;
        }

        const club = u.clubId && db.clubs[u.clubId] ? db.clubs[u.clubId] : null;
        const viewerUser = viewerWallet ? db.users[normalizeWallet(viewerWallet)] : null;
        const myNote = (viewerUser && viewerUser.notes && viewerUser.notes[tw]) ? viewerUser.notes[tw] : '';

        return {
            type: 'PROFILE_DATA',
            wallet: tw,
            username: getDisplayName(tw),
            ratings,
            presence,
            relationship: rel,
            isFollowing,
            followerCount: getFollowerWallets(tw).length,
            friendCount: getAcceptedFriendWallets(tw).length,
            totalZkLtcWon: Number((u.totalZkLtcWon || 0).toFixed(4)),
            currentStreak: u.currentStreak || 0,
            bestStreak: u.bestStreak || 0,
            recentForm,
            recentGames,
            h2h: computeHeadToHead(viewerWallet, tw),
            club: club ? { id: club.id, name: club.name, tag: club.tag } : null,
            note: myNote,
            privacy: u.privacy || { ...DEFAULT_PRIVACY },
            fairPlay: getPublicFairPlaySummary(tw),
            createdAt: u.createdAt || null
        };
    }

    // =========================================================================
    // 6B. MULTI-GAME FAIR-PLAY & ANTI-CHEAT PERSISTENCE ENGINE
    // =========================================================================
    function ensureFairPlayProfile(wallet) {
        const w = normalizeWallet(wallet);
        if (!w) return null;
        if (!db.fairPlayProfiles[w]) {
            db.fairPlayProfiles[w] = {
                wallet: w,
                gamesAudited: 0,
                decisionsCounted: 0,
                avgAccuracy: 0,
                avgAcpl: 0,
                avgTop1Rate: 0,
                totalTabBlurs: 0,
                totalFenCopies: 0,
                flaggedGamesCount: 0,
                manualReportsAgainst: 0,
                rollingRiskScore: 0,
                status: 'clean', // 'clean' | 'watch' | 'flagged' | 'banned'
                adminNote: '',
                lastUpdated: Date.now()
            };
        }
        return db.fairPlayProfiles[w];
    }

    function getFairPlayProfile(wallet) {
        const w = normalizeWallet(wallet);
        if (!w) return null;
        return db.fairPlayProfiles[w] || null;
    }

    function getPublicFairPlaySummary(wallet) {
        const p = getFairPlayProfile(wallet);
        if (!p) {
            return { status: 'clean', gamesAudited: 0, avgAccuracy: null };
        }
        return {
            status: p.status === 'banned' ? 'banned' : (p.status === 'flagged' ? 'under_review' : 'clean'),
            gamesAudited: p.gamesAudited || 0,
            avgAccuracy: p.gamesAudited >= 3 ? Number((p.avgAccuracy || 0).toFixed(1)) : null
        };
    }

    function isWalletFairPlayBanned(wallet) {
        const p = getFairPlayProfile(wallet);
        return Boolean(p && p.status === 'banned');
    }

    function isWalletFairPlayFlagged(wallet) {
        const p = getFairPlayProfile(wallet);
        return Boolean(p && (p.status === 'flagged' || p.status === 'banned'));
    }

    function updateWalletRollingFairPlay(wallet, sideStats) {
        const p = ensureFairPlayProfile(wallet);
        if (!p || !sideStats) return null;

        const prevGames = p.gamesAudited || 0;
        const prevDecisions = p.decisionsCounted || 0;
        const newDecisions = Math.max(0, Number(sideStats.decisionsCounted || 0));

        if (newDecisions > 0) {
            const totalDec = prevDecisions + newDecisions;
            p.avgAccuracy = Number((((p.avgAccuracy * prevDecisions) + (Number(sideStats.accuracy || 0) * newDecisions)) / totalDec).toFixed(2));
            p.avgAcpl = Number((((p.avgAcpl * prevDecisions) + (Number(sideStats.acpl || 0) * newDecisions)) / totalDec).toFixed(2));
            p.avgTop1Rate = Number((((p.avgTop1Rate * prevDecisions) + (Number(sideStats.top1Rate || 0) * newDecisions)) / totalDec).toFixed(2));
            p.decisionsCounted = totalDec;
        }

        p.gamesAudited = prevGames + 1;
        p.totalTabBlurs = (p.totalTabBlurs || 0) + Number(sideStats.tabBlurs || 0);
        p.totalFenCopies = (p.totalFenCopies || 0) + Number(sideStats.midGameFenCopies || 0);

        const gRisk = Math.max(0, Math.min(100, Number(sideStats.riskScore || 0)));
        if (gRisk >= 60) {
            p.flaggedGamesCount = (p.flaggedGamesCount || 0) + 1;
        }

        // Exponential moving average for rolling risk — prevents single-game false flags
        if (prevGames === 0) {
            p.rollingRiskScore = Math.round(gRisk * 0.65);
        } else {
            p.rollingRiskScore = Math.round((p.rollingRiskScore * 0.68) + (gRisk * 0.32));
        }

        // Multi-game evidence escalation rule (never auto-ban from 1 game; admin reviews 'flagged')
        if (p.status !== 'banned') {
            if (p.gamesAudited >= 3 && p.decisionsCounted >= 35 && (p.rollingRiskScore >= 72 || p.flaggedGamesCount >= 3)) {
                p.status = 'flagged';
            } else if (p.gamesAudited >= 2 && (p.rollingRiskScore >= 52 || p.flaggedGamesCount >= 2)) {
                if (p.status === 'clean') p.status = 'watch';
            }
        }

        p.lastUpdated = Date.now();
        return p;
    }

    function recordFairPlayAudit(auditReport) {
        if (!auditReport || !auditReport.matchId) return null;
        const cleanId = String(auditReport.matchId).toLowerCase();

        if (auditReport.whiteWallet && auditReport.white) {
            updateWalletRollingFairPlay(auditReport.whiteWallet, auditReport.white);
        }
        if (auditReport.blackWallet && auditReport.black) {
            updateWalletRollingFairPlay(auditReport.blackWallet, auditReport.black);
        }

        const entry = {
            ...auditReport,
            matchId: cleanId,
            recordedAt: Date.now()
        };

        const idx = db.fairPlayAudits.findIndex(a => String(a.matchId).toLowerCase() === cleanId);
        if (idx !== -1) db.fairPlayAudits[idx] = entry;
        else db.fairPlayAudits.unshift(entry);
        if (db.fairPlayAudits.length > 300) db.fairPlayAudits.length = 300;

        // Attach summary accuracy to stored match history record if present
        const mRec = db.matches.find(m => String(m.matchId).toLowerCase() === cleanId);
        if (mRec) {
            mRec.whiteAccuracy = auditReport.white ? auditReport.white.accuracy : null;
            mRec.blackAccuracy = auditReport.black ? auditReport.black.accuracy : null;
            mRec.fairPlayVerdict = auditReport.verdict || 'clean';
        }

        saveDb();
        return entry;
    }

    function flagMatchForFairPlay(reporterWallet, matchId, suspectWallet, reason) {
        const cleanReporter = normalizeWallet(reporterWallet) || 'anonymous';
        const cleanSuspect = normalizeWallet(suspectWallet);
        const cleanMatchId = String(matchId || '').toLowerCase();
        if (!cleanMatchId) return null;

        const duplicate = db.fairPlayFlags.find(
            f => f.matchId === cleanMatchId && f.reporter === cleanReporter
        );
        if (duplicate) return { duplicate: true, flag: duplicate };

        const flag = {
            id: crypto.randomBytes(8).toString('hex'),
            matchId: cleanMatchId,
            reporter: cleanReporter,
            suspect: cleanSuspect,
            reason: String(reason || 'Suspected engine assistance').trim().slice(0, 240),
            status: 'open', // 'open' | 'resolved_clean' | 'resolved_violation'
            createdAt: Date.now()
        };
        db.fairPlayFlags.unshift(flag);
        if (db.fairPlayFlags.length > 400) db.fairPlayFlags.length = 400;

        if (cleanSuspect) {
            const p = ensureFairPlayProfile(cleanSuspect);
            p.manualReportsAgainst = (p.manualReportsAgainst || 0) + 1;
            if (p.status === 'clean' && p.manualReportsAgainst >= 3 && p.rollingRiskScore >= 40) {
                p.status = 'watch';
            }
            p.lastUpdated = Date.now();
        }
        saveDb();
        return { duplicate: false, flag };
    }

    function setWalletFairPlayStatus(wallet, status, note = '') {
        const allowed = ['clean', 'watch', 'flagged', 'banned'];
        if (!allowed.includes(status)) return null;
        const p = ensureFairPlayProfile(wallet);
        if (!p) return null;
        p.status = status;
        if (note) p.adminNote = String(note).slice(0, 240);
        if (status === 'clean') {
            p.rollingRiskScore = Math.min(p.rollingRiskScore, 20);
        }
        p.lastUpdated = Date.now();
        saveDb();
        return p;
    }

    function resolveFairPlayFlag(matchId, resolutionStatus) {
        const cleanId = String(matchId || '').toLowerCase();
        let updated = 0;
        for (const f of db.fairPlayFlags) {
            if (f.matchId === cleanId && f.status === 'open') {
                f.status = resolutionStatus;
                f.resolvedAt = Date.now();
                updated++;
            }
        }
        if (updated > 0) saveDb();
        return updated;
    }

    function upsertFairPlayHold(holdData) {
        if (!holdData || !holdData.matchId) return null;
        const cleanId = String(holdData.matchId).toLowerCase();
        const serializable = {
            matchId: String(holdData.matchId),
            matchIdLower: cleanId,
            winnerColor: holdData.winnerColor || null,
            winnerWallet: normalizeWallet(holdData.winnerWallet) || holdData.winnerWallet || null,
            cleanOpponentWallet: normalizeWallet(holdData.cleanOpponentWallet) || holdData.cleanOpponentWallet || null,
            whiteWallet: normalizeWallet(holdData.whiteWallet) || null,
            blackWallet: normalizeWallet(holdData.blackWallet) || null,
            whiteUsername: String(holdData.whiteUsername || 'White').slice(0, 40),
            blackUsername: String(holdData.blackUsername || 'Black').slice(0, 40),
            wagerEth: Number(holdData.wagerEth || 0),
            wagerWhiteWei: holdData.wagerWhiteWei ? String(holdData.wagerWhiteWei) : '0',
            wagerBlackWei: holdData.wagerBlackWei ? String(holdData.wagerBlackWei) : '0',
            fundedFromVault: Boolean(holdData.fundedFromVault),
            cubeMultiplier: Number(holdData.cubeMultiplier || 1),
            timeControlName: String(holdData.timeControlName || 'blitz'),
            reason: String(holdData.reason || 'completed'),
            pgn: String(holdData.pgn || ''),
            initialFen: holdData.initialFen || null,
            moveCount: Number(holdData.moveCount || 0),
            auditReport: holdData.auditReport || null,
            status: holdData.status || 'pending', // 'pending' | 'resolved'
            resolutionAction: holdData.resolutionAction || null,
            adminNote: String(holdData.adminNote || '').slice(0, 240),
            createdAt: Number(holdData.createdAt || Date.now()),
            resolvedAt: holdData.resolvedAt || null
        };

        const idx = db.fairPlayHolds.findIndex(h => String(h.matchId || '').toLowerCase() === cleanId);
        if (idx !== -1) db.fairPlayHolds[idx] = { ...db.fairPlayHolds[idx], ...serializable };
        else db.fairPlayHolds.unshift(serializable);

        if (db.fairPlayHolds.length > 300) db.fairPlayHolds.length = 300;
        saveDb();
        return serializable;
    }

    function getPendingFairPlayHolds() {
        return db.fairPlayHolds.filter(h => h && h.status === 'pending');
    }

    function getFairPlayHold(matchId) {
        if (!matchId) return null;
        const cleanId = String(matchId).toLowerCase();
        return db.fairPlayHolds.find(h => String(h.matchId || '').toLowerCase() === cleanId) || null;
    }

    function markFairPlayHoldResolved(matchId, resolutionAction, adminNote = '') {
        if (!matchId) return null;
        const cleanId = String(matchId).toLowerCase();
        const rec = db.fairPlayHolds.find(h => String(h.matchId || '').toLowerCase() === cleanId);
        if (!rec) return null;
        rec.status = 'resolved';
        rec.resolutionAction = String(resolutionAction || 'resolved');
        if (adminNote) rec.adminNote = String(adminNote).slice(0, 240);
        rec.resolvedAt = Date.now();
        saveDb();
        return rec;
    }

    function enrichAuditForAdmin(a) {
        if (!a) return null;
        const cleanId = String(a.matchId || '').toLowerCase();
        const mRec = db.matches.find(m => String(m.matchId || '').toLowerCase() === cleanId);
        return {
            ...a,
            whiteName: a.whiteName || (mRec && mRec.whiteName) || (a.whiteWallet ? getDisplayName(a.whiteWallet) : 'White'),
            blackName: a.blackName || (mRec && mRec.blackName) || (a.blackWallet ? getDisplayName(a.blackWallet) : 'Black'),
            pgn: a.pgn || (mRec && mRec.pgn) || '',
            initialFen: a.initialFen || null
        };
    }

    function enrichProfileForAdmin(p) {
        if (!p || !p.wallet) return null;
        return {
            ...p,
            username: getDisplayName(p.wallet),
            ratings: getRatingsObject(p.wallet),
            presence: computePresence(p.wallet)
        };
    }

    function enrichAbuseReportForAdmin(r) {
        if (!r) return null;
        const targetProfile = r.target ? getFairPlayProfile(r.target) : null;
        const targetReportCount = r.target
            ? db.reports.filter(x => x && x.target === r.target).length
            : 0;
        return {
            ...r,
            status: r.status || 'open',
            reporterName: r.reporter ? getDisplayName(r.reporter) : 'Anonymous',
            targetName: r.target ? getDisplayName(r.target) : 'Unknown',
            targetStatus: targetProfile ? targetProfile.status : 'clean',
            targetRollingRisk: targetProfile ? (targetProfile.rollingRiskScore || 0) : 0,
            targetRatings: r.target ? getRatingsObject(r.target) : null,
            targetReportCount
        };
    }

    function resolveAbuseReport(reportId, resolutionStatus, adminNote = '') {
        const cleanId = String(reportId || '').trim();
        if (!cleanId) return null;
        const rec = db.reports.find(r => r && String(r.id) === cleanId);
        if (!rec) return null;
        rec.status = resolutionStatus === 'dismissed' ? 'dismissed' : 'actioned';
        rec.resolvedAt = Date.now();
        if (adminNote) rec.adminNote = String(adminNote).slice(0, 240);
        saveDb();
        return enrichAbuseReportForAdmin(rec);
    }

    // =========================================================================
    // 6C. MODERATION NOTICES (REPORTER & REPORTED UPDATES) & APPEALS ENGINE
    // =========================================================================
    function getUnreadModerationCount(wallet) {
        const w = normalizeWallet(wallet);
        if (!w) return 0;
        let count = 0;
        for (const n of db.moderationNotices) {
            if (n && n.wallet === w && !n.readAt) count++;
        }
        return count;
    }

    function pushModerationNotice(wallet, opts = {}) {
        const w = normalizeWallet(wallet);
        if (!w) return null;
        const notice = {
            id: crypto.randomBytes(8).toString('hex'),
            wallet: w,
            category: String(opts.category || 'info').slice(0, 32), // reporter_update | warning | restriction | restored | payout_ruling | appeal_update
            severity: ['info', 'warn', 'danger', 'success'].includes(opts.severity) ? opts.severity : 'info',
            title: String(opts.title || 'LitChess Moderation Update').trim().slice(0, 110),
            body: String(opts.body || '').trim().slice(0, 420),
            matchId: opts.matchId ? String(opts.matchId) : null,
            canAppeal: Boolean(opts.canAppeal),
            readAt: null,
            createdAt: Date.now()
        };
        if (!notice.body) return null;

        db.moderationNotices.unshift(notice);
        if (db.moderationNotices.length > 1200) db.moderationNotices.length = 1200;
        saveDb();

        const p = getFairPlayProfile(w);
        sendToWallet(w, {
            type: 'MODERATION_NOTICE',
            notice,
            unreadModerationTotal: getUnreadModerationCount(w),
            fairPlayStatus: p ? p.status : 'clean'
        });
        return notice;
    }

    function getModerationInboxForWallet(wallet) {
        const w = normalizeWallet(wallet);
        if (!w) {
            return { notices: [], unreadCount: 0, fairPlayStatus: 'clean', activeAppeal: null };
        }
        const notices = db.moderationNotices
            .filter(n => n && n.wallet === w)
            .slice(0, 30);
        const unreadCount = notices.filter(n => !n.readAt).length;
        const p = getFairPlayProfile(w);
        const fairPlayStatus = p ? p.status : 'clean';

        const walletAppeals = db.appeals
            .filter(a => a && a.wallet === w)
            .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        const latestAppeal = walletAppeals[0] || null;
        const activeAppeal = latestAppeal && (
            latestAppeal.status === 'open' ||
            (latestAppeal.resolvedAt && (Date.now() - latestAppeal.resolvedAt) < 14 * 24 * 60 * 60 * 1000)
        ) ? latestAppeal : null;

        return { notices, unreadCount, fairPlayStatus, activeAppeal };
    }

    function markModerationNoticesRead(wallet, noticeId = null) {
        const w = normalizeWallet(wallet);
        if (!w) return 0;
        const now = Date.now();
        let updated = 0;
        for (const n of db.moderationNotices) {
            if (!n || n.wallet !== w || n.readAt) continue;
            if (!noticeId || String(n.id) === String(noticeId)) {
                n.readAt = now;
                updated++;
            }
        }
        if (updated > 0) saveDb();
        return getUnreadModerationCount(w);
    }

    function getOpenFlagReportersForMatch(matchId) {
        const cleanId = String(matchId || '').toLowerCase();
        if (!cleanId) return [];
        const set = new Set();
        for (const f of db.fairPlayFlags) {
            if (f && f.matchId === cleanId && f.status === 'open' && f.reporter && f.reporter !== 'anonymous') {
                const w = normalizeWallet(f.reporter);
                if (w) set.add(w);
            }
        }
        return [...set];
    }

    function getOpenAbuseReportersForTarget(targetWallet) {
        const tw = normalizeWallet(targetWallet);
        if (!tw) return [];
        const set = new Set();
        for (const r of db.reports) {
            if (r && r.target === tw && (!r.status || r.status === 'open') && r.reporter) {
                const w = normalizeWallet(r.reporter);
                if (w && w !== tw) set.add(w);
            }
        }
        return [...set];
    }

    function enrichAppealForAdmin(a) {
        if (!a) return null;
        const p = a.wallet ? getFairPlayProfile(a.wallet) : null;
        const reportCount = a.wallet ? db.reports.filter(r => r && r.target === a.wallet).length : 0;
        return {
            ...a,
            username: a.wallet ? getDisplayName(a.wallet) : 'Unknown',
            currentStatus: p ? p.status : 'clean',
            rollingRiskScore: p ? (p.rollingRiskScore || 0) : 0,
            gamesAudited: p ? (p.gamesAudited || 0) : 0,
            avgAccuracy: p ? (p.avgAccuracy || 0) : 0,
            adminNote: p ? (p.adminNote || '') : '',
            ratings: a.wallet ? getRatingsObject(a.wallet) : null,
            reportCount
        };
    }

    function submitModerationAppeal(wallet, rawMessage) {
        const w = normalizeWallet(wallet);
        if (!w) return { ok: false, error: 'Invalid wallet address.' };
        const p = getFairPlayProfile(w);
        if (!p || (p.status !== 'banned' && p.status !== 'flagged')) {
            return { ok: false, error: 'Appeals are only available for restricted or under-review accounts.' };
        }
        const message = String(rawMessage || '').trim().slice(0, 500);
        if (message.length < 12) {
            return { ok: false, error: 'Please explain your appeal in at least 12 characters.' };
        }

        const existingOpen = db.appeals.find(a => a && a.wallet === w && a.status === 'open');
        if (existingOpen) {
            return { ok: false, error: 'You already have an open appeal under review.' };
        }

        const recentDenied = db.appeals.find(a =>
            a &&
            a.wallet === w &&
            a.status === 'denied' &&
            a.resolvedAt &&
            (Date.now() - a.resolvedAt) < 24 * 60 * 60 * 1000
        );
        if (recentDenied) {
            return { ok: false, error: 'Please wait 24 hours after a denied appeal before submitting another.' };
        }

        const appeal = {
            id: crypto.randomBytes(8).toString('hex'),
            wallet: w,
            statusAtSubmission: p.status,
            message,
            status: 'open', // 'open' | 'approved' | 'denied'
            adminResponse: '',
            createdAt: Date.now(),
            resolvedAt: null
        };
        db.appeals.unshift(appeal);
        if (db.appeals.length > 400) db.appeals.length = 400;
        saveDb();
        return { ok: true, appeal };
    }

    function resolveModerationAppeal(appealId, decision, adminResponse = '') {
        const cleanId = String(appealId || '').trim();
        if (!cleanId) return null;
        if (decision !== 'approved' && decision !== 'denied') return null;
        const rec = db.appeals.find(a => a && String(a.id) === cleanId);
        if (!rec) return null;

        const cleanResp = String(adminResponse || '').trim().slice(0, 260);
        rec.status = decision;
        rec.adminResponse = cleanResp;
        rec.resolvedAt = Date.now();

        if (decision === 'approved') {
            setWalletFairPlayStatus(rec.wallet, 'clean', cleanResp || 'Appeal approved by admin');
            pushModerationNotice(rec.wallet, {
                category: 'appeal_update',
                severity: 'success',
                title: '✅ Appeal Approved — Account Restored',
                body: cleanResp
                    ? `Your appeal was approved and your LitChess account has been restored to clean standing. Note: ${cleanResp}`
                    : 'Your appeal was approved and your LitChess account has been restored to clean standing.',
                canAppeal: false
            });
        } else {
            pushModerationNotice(rec.wallet, {
                category: 'appeal_update',
                severity: 'warn',
                title: '❌ Appeal Reviewed — Restriction Upheld',
                body: cleanResp
                    ? `Our moderation team reviewed your appeal and upheld the current account status. Note: ${cleanResp}`
                    : 'Our moderation team reviewed your appeal and upheld the current account restriction based on match telemetry or moderation records.',
                canAppeal: false
            });
        }

        saveDb();
        pushSyncToWallet(rec.wallet);
        return enrichAppealForAdmin(rec);
    }

    function lookupFairPlayWallet(rawQuery) {
        const q = String(rawQuery || '').trim().toLowerCase();
        if (!q) return null;

        let targetWallet = normalizeWallet(q);
        if (!targetWallet) {
            if (usernameToAddress.has(q)) {
                targetWallet = usernameToAddress.get(q);
            } else {
                for (const [w, u] of Object.entries(db.users)) {
                    if (u && u.username && String(u.username).toLowerCase() === q) {
                        targetWallet = w;
                        break;
                    }
                }
            }
            if (!targetWallet) {
                for (const [w, u] of Object.entries(db.users)) {
                    if (u && u.username && String(u.username).toLowerCase().includes(q)) {
                        targetWallet = w;
                        break;
                    }
                }
            }
            if (!targetWallet) {
                const profKey = Object.keys(db.fairPlayProfiles).find(w => w.startsWith(q));
                if (profKey) targetWallet = profKey;
            }
        }
        if (!targetWallet) return null;

        const existingProfile = getFairPlayProfile(targetWallet);
        const profileObj = existingProfile
            ? enrichProfileForAdmin(existingProfile)
            : {
                wallet: targetWallet,
                username: getDisplayName(targetWallet),
                ratings: getRatingsObject(targetWallet),
                presence: computePresence(targetWallet),
                gamesAudited: 0,
                decisionsCounted: 0,
                avgAccuracy: 0,
                avgAcpl: 0,
                avgTop1Rate: 0,
                totalTabBlurs: 0,
                totalFenCopies: 0,
                flaggedGamesCount: 0,
                manualReportsAgainst: 0,
                rollingRiskScore: 0,
                status: 'clean',
                adminNote: '',
                lastUpdated: null
            };

        const audits = db.fairPlayAudits
            .filter(a => a && (String(a.whiteWallet || '').toLowerCase() === targetWallet || String(a.blackWallet || '').toLowerCase() === targetWallet))
            .slice(0, 15)
            .map(enrichAuditForAdmin);

        const flags = db.fairPlayFlags
            .filter(f => f && (f.suspect === targetWallet || f.reporter === targetWallet))
            .slice(0, 15);

        const abuseReports = db.reports
            .filter(r => r && (r.target === targetWallet || r.reporter === targetWallet))
            .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
            .slice(0, 15)
            .map(enrichAbuseReportForAdmin);

        const appeals = db.appeals
            .filter(a => a && a.wallet === targetWallet)
            .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
            .slice(0, 10)
            .map(enrichAppealForAdmin);

        return {
            profile: profileObj,
            audits,
            flags,
            abuseReports,
            appeals
        };
    }

    function getFairPlayReviewQueue() {
        const allProfiles = Object.values(db.fairPlayProfiles).filter(Boolean);
        const flaggedProfiles = allProfiles
            .filter(p => p.status !== 'clean')
            .sort((a, b) => {
                const rank = { banned: 0, flagged: 1, watch: 2 };
                return (rank[a.status] ?? 3) - (rank[b.status] ?? 3) || (b.rollingRiskScore || 0) - (a.rollingRiskScore || 0);
            })
            .slice(0, 80)
            .map(enrichProfileForAdmin);

        const openFlags = db.fairPlayFlags
            .filter(f => f && f.status === 'open')
            .slice(0, 60)
            .map(f => {
                const cleanId = String(f.matchId || '').toLowerCase();
                const audit = db.fairPlayAudits.find(a => String(a.matchId || '').toLowerCase() === cleanId);
                const mRec = db.matches.find(m => String(m.matchId || '').toLowerCase() === cleanId);
                const suspectProfile = f.suspect ? getFairPlayProfile(f.suspect) : null;
                return {
                    ...f,
                    reporterName: f.reporter && f.reporter !== 'anonymous' ? getDisplayName(f.reporter) : 'Anonymous',
                    suspectName: f.suspect ? getDisplayName(f.suspect) : 'Unknown',
                    suspectStatus: suspectProfile ? suspectProfile.status : 'clean',
                    auditReport: audit ? enrichAuditForAdmin(audit) : null,
                    pgn: (audit && audit.pgn) || (mRec && mRec.pgn) || '',
                    initialFen: (audit && audit.initialFen) || null,
                    whiteName: (audit && audit.whiteName) || (mRec && mRec.whiteName) || 'White',
                    blackName: (audit && audit.blackName) || (mRec && mRec.blackName) || 'Black'
                };
            });

        const recentHighRiskAudits = db.fairPlayAudits
            .filter(a => a && ((a.white && a.white.riskScore >= 45) || (a.black && a.black.riskScore >= 45) || a.heldForReview))
            .slice(0, 60)
            .map(enrichAuditForAdmin);

        const recentAudits = db.fairPlayAudits
            .slice(0, 40)
            .map(enrichAuditForAdmin);

        const resolvedHolds = db.fairPlayHolds
            .filter(h => h && h.status === 'resolved')
            .slice(0, 30);

        const openAbuseReports = db.reports
            .filter(r => r && (!r.status || r.status === 'open'))
            .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
            .slice(0, 80)
            .map(enrichAbuseReportForAdmin);

        const resolvedAbuseReports = db.reports
            .filter(r => r && r.status && r.status !== 'open')
            .sort((a, b) => (b.resolvedAt || b.createdAt || 0) - (a.resolvedAt || a.createdAt || 0))
            .slice(0, 30)
            .map(enrichAbuseReportForAdmin);

        const openAppeals = db.appeals
            .filter(a => a && a.status === 'open')
            .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
            .slice(0, 60)
            .map(enrichAppealForAdmin);

        const resolvedAppeals = db.appeals
            .filter(a => a && a.status !== 'open')
            .sort((a, b) => (b.resolvedAt || b.createdAt || 0) - (a.resolvedAt || a.createdAt || 0))
            .slice(0, 30)
            .map(enrichAppealForAdmin);

        const pendingCount = db.fairPlayHolds.filter(h => h && h.status === 'pending').length;

        return {
            openFlags,
            openAbuseReports,
            resolvedAbuseReports,
            openAppeals,
            resolvedAppeals,
            flaggedProfiles,
            recentHighRiskAudits,
            recentAudits,
            resolvedHolds,
            stats: {
                pendingHoldsCount: pendingCount,
                openFlagsCount: openFlags.length,
                openAbuseReportsCount: openAbuseReports.length,
                openAppealsCount: openAppeals.length,
                bannedCount: allProfiles.filter(p => p.status === 'banned').length,
                flaggedCount: allProfiles.filter(p => p.status === 'flagged').length,
                watchCount: allProfiles.filter(p => p.status === 'watch').length,
                totalAuditsCount: db.fairPlayAudits.length
            }
        };
    }

    // =========================================================================
    // 7. DIRECT CHALLENGE LIFECYCLE HELPERS
    // =========================================================================
    function expireDirectChallenge(challengeId) {
        const ch = directChallenges.get(challengeId);
        if (!ch) return;
        if (ch.timeoutHandle) clearTimeout(ch.timeoutHandle);
        directChallenges.delete(challengeId);

        if (ch.isPaid && ch.matchId) {
            upsertPendingClaim(ch.fromWallet, {
                kind: 'challenge_refund',
                matchId: ch.matchId,
                amount: ch.stake,
                label: `Challenge to ${ch.toName}`,
                reason: `Challenge to ${ch.toName} expired — claim your full refund.`,
                status: 'claimable'
            });
            pushSyncToWallet(ch.fromWallet);
        }

        sendToWallet(ch.fromWallet, {
            type: 'DIRECT_CHALLENGE_EXPIRED',
            challengeId,
            toWallet: ch.toWallet,
            toName: ch.toName,
            isPaid: ch.isPaid,
            stake: ch.stake,
            matchId: ch.matchId || null
        });
        sendToWallet(ch.toWallet, {
            type: 'DIRECT_CHALLENGE_EXPIRED',
            challengeId,
            fromWallet: ch.fromWallet,
            fromName: ch.fromName
        });
    }

    function canSendToTarget(senderWallet, targetWallet, settingKey) {
        if (isBlockedBetween(senderWallet, targetWallet)) {
            return { allowed: false, reason: 'Action unavailable due to privacy/block settings.' };
        }
        const targetUser = ensureSocialUser(targetWallet);
        const mode = (targetUser.privacy && targetUser.privacy[settingKey]) || 'everyone';
        if (mode === 'nobody') {
            return { allowed: false, reason: `${getDisplayName(targetWallet)} has disabled incoming ${settingKey === 'dms' ? 'DMs' : 'challenges'}.` };
        }
        if (mode === 'friends' && getRelationship(senderWallet, targetWallet) !== 'friends') {
            return { allowed: false, reason: `${getDisplayName(targetWallet)} only accepts ${settingKey === 'dms' ? 'DMs' : 'challenges'} from friends.` };
        }
        return { allowed: true };
    }

    // =========================================================================
    // 8. CONNECTION & MESSAGE ROUTER
    // =========================================================================
    function onConnect(ws) {
        ws.socialNonce = crypto.randomBytes(16).toString('hex');
        ws.socialWallet = null;
        ws.presenceState = 'online';
        sendSafe(ws, { type: 'SOCIAL_HELLO', nonce: ws.socialNonce });
    }

    function onDisconnect(ws) {
        const w = ws.socialWallet;
        if (!w) return;
        const socks = onlineSockets.get(w);
        if (socks) {
            socks.delete(ws);
            if (socks.size === 0) {
                onlineSockets.delete(w);
                const u = db.users[w];
                if (u) {
                    u.lastSeen = Date.now();
                    saveDb();
                }
            }
        }
        notifyPresenceChange(w);
    }

    async function handleMessage(ws, message) {
        const { type } = message;

        // ---------- 1. ZERO-POPUP SOCIAL AUTHENTICATION (EXPIRING DELEGATE SAFE) ----------
        if (type === 'AUTH_SOCIAL') {
            const cleanWallet = normalizeWallet(message.wallet);
            if (!cleanWallet || !message.signature) {
                sendSafe(ws, { type: 'SOCIAL_ERROR', reason: 'Missing social authentication parameters.' });
                return true;
            }

            try {
                const expectedAuthMsg = `LITCHESS_SOCIAL_${cleanWallet}_${ws.socialNonce}`;
                let recovered = null;

                if (typeof verifyDelegatedOrDirectSignature === 'function') {
                    recovered = verifyDelegatedOrDirectSignature({
                        wallet: cleanWallet,
                        expectedActionMsg: expectedAuthMsg,
                        signature: message.signature,
                        delegateAddress: message.delegateAddress,
                        delegateSignature: message.delegateSignature,
                        delegateExpiresAt: message.delegateExpiresAt,
                        delegateMessage: message.delegateMessage,
                        expectedHost: ws._requestHost || ''
                    });
                } else {
                    const directSigner = ethers.verifyMessage(expectedAuthMsg, message.signature).toLowerCase();
                    if (directSigner === cleanWallet) recovered = cleanWallet;
                }

                if (recovered !== cleanWallet) {
                    sendSafe(ws, { type: 'SOCIAL_ERROR', reason: 'Invalid or expired social signature.' });
                    return true;
                }

                ws.socialNonce = crypto.randomBytes(16).toString('hex');

                if (ws.socialWallet && ws.socialWallet !== cleanWallet) {
                    onDisconnect(ws);
                }

                ws.socialWallet = cleanWallet;
                ws.presenceState = 'online';

                if (!onlineSockets.has(cleanWallet)) {
                    onlineSockets.set(cleanWallet, new Set());
                }
                onlineSockets.get(cleanWallet).add(ws);

                const resolvedName = await fetchUsername(cleanWallet);
                ensurePlayerRecord(cleanWallet);
                const u = ensureSocialUser(cleanWallet, resolvedName);
                u.lastSeen = Date.now();
                if (resolvedName && !resolvedName.includes('...')) {
                    u.username = resolvedName;
                    usernameToAddress.set(resolvedName.toLowerCase(), cleanWallet);
                }
                saveDb();

                sendSafe(ws, { type: 'SOCIAL_AUTH_OK', wallet: cleanWallet, username: getDisplayName(cleanWallet) });
                sendSafe(ws, buildFriendsSyncPayload(cleanWallet));
                notifyPresenceChange(cleanWallet);
            } catch (err) {
                console.error('[SOCIAL AUTH] Error:', err.message);
                sendSafe(ws, { type: 'SOCIAL_ERROR', reason: 'Social authentication failed.' });
            }
            return true;
        }

        // ---------- 2. PRESENCE STATUS UPDATE ----------
        if (type === 'PRESENCE_SET') {
            if (!ws.socialWallet) return true;
            const nextState = message.status === 'away' ? 'away' : 'online';
            if (ws.presenceState !== nextState) {
                ws.presenceState = nextState;
                notifyPresenceChange(ws.socialWallet);
            }
            return true;
        }

        // ---------- 3. MULTI-RESULT FUZZY SEARCH ----------
        if (type === 'SEARCH_USERS') {
            const rawQuery = String(message.query || '').trim();
            const query = rawQuery.toLowerCase();
            if (!query) {
                sendSafe(ws, { type: 'SEARCH_USERS_RESULT', query: rawQuery, results: [] });
                return true;
            }

            const candidateWallets = new Set();
            for (const w of Object.keys(db.users)) candidateWallets.add(w.toLowerCase());
            for (const w of Object.keys(playerRatings)) candidateWallets.add(w.toLowerCase());
            for (const w of onlineSockets.keys()) candidateWallets.add(w.toLowerCase());
            for (const [, r] of rooms.entries()) {
                for (const [, p] of r.players) {
                    if (p.wallet) candidateWallets.add(p.wallet.toLowerCase());
                }
            }

            if (/^0x[0-9a-f]{40}$/.test(query) && !candidateWallets.has(query)) {
                const onChainName = await fetchUsername(query);
                ensureSocialUser(query, onChainName);
                candidateWallets.add(query);
            }

            const scored = [];
            for (const w of candidateWallets) {
                if (!/^0x[0-9a-f]{40}$/.test(w)) continue;
                const uname = getDisplayName(w);
                const lowerName = uname.toLowerCase();
                let score = 0;

                if (lowerName === query || w === query) score = 100;
                else if (lowerName.startsWith(query) || w.startsWith(query)) score = 70;
                else if (lowerName.includes(query)) score = 40;
                else continue;

                const presence = computePresence(w);
                if (presence.status === 'in_match') score += 15;
                else if (presence.status === 'online') score += 12;
                else if (presence.status === 'away') score += 5;

                const ratings = getRatingsObject(w);
                scored.push({
                    score,
                    wallet: w,
                    username: uname,
                    clubTag: getClubTagForWallet(w),
                    ratings,
                    presence,
                    relationship: getRelationship(ws.socialWallet, w),
                    isFollowing: ws.socialWallet
                        ? db.follows.some(f => f.follower === ws.socialWallet && f.target === w)
                        : false
                });
            }

            scored.sort((a, b) => b.score - a.score || (b.ratings.blitz || 2000) - (a.ratings.blitz || 2000));
            const limit = Math.min(12, Math.max(1, Number(message.limit) || 8));

            sendSafe(ws, {
                type: 'SEARCH_USERS_RESULT',
                query: rawQuery,
                results: scored.slice(0, limit).map(({ score, ...rest }) => rest)
            });
            return true;
        }

        // ---------- 4. GLOBAL ELO LEADERBOARD ----------
        if (type === 'GET_LEADERBOARD') {
            const format = ['bullet', 'blitz', 'rapid'].includes(message.format) ? message.format : 'blitz';
            const allWallets = new Set([
                ...Object.keys(playerRatings),
                ...Object.keys(db.users)
            ]);

            const entries = [];
            for (const w of allWallets) {
                if (!/^0x[0-9a-f]{40}$/.test(w)) continue;
                const r = getRatingsObject(w);
                entries.push({
                    wallet: w,
                    username: getDisplayName(w),
                    clubTag: getClubTagForWallet(w),
                    rating: r[format] || 2000,
                    ratings: r,
                    presence: computePresence(w),
                    relationship: getRelationship(ws.socialWallet, w),
                    isFollowing: ws.socialWallet
                        ? db.follows.some(f => f.follower === ws.socialWallet && f.target === w)
                        : false
                });
            }

            entries.sort((a, b) => b.rating - a.rating || (b.ratings.gamesPlayed || 0) - (a.ratings.gamesPlayed || 0));
            sendSafe(ws, {
                type: 'LEADERBOARD_DATA',
                format,
                players: entries.slice(0, 25)
            });
            return true;
        }

        // ---------- 5. PLAYER PROFILE INSPECTOR ----------
        if (type === 'GET_PROFILE') {
            let target = normalizeWallet(message.wallet);
            if (!target && message.username) {
                const lookup = String(message.username).trim().toLowerCase();
                target = usernameToAddress.get(lookup) || null;
                if (!target) {
                    for (const [w, u] of Object.entries(db.users)) {
                        if (u.username && u.username.toLowerCase() === lookup) {
                            target = w;
                            break;
                        }
                    }
                }
            }
            if (!target) {
                sendSafe(ws, { type: 'SOCIAL_ERROR', reason: 'Player profile not found.' });
                return true;
            }
            sendSafe(ws, buildProfilePayload(ws.socialWallet, target));
            return true;
        }

        // ---------- 6. CLUBS LIST & DETAILS ----------
        if (type === 'CLUB_LIST') {
            const clubs = Object.values(db.clubs)
                .map(c => buildClubSummary(c, false))
                .sort((a, b) => b.memberCount - a.memberCount || b.avgBlitz - a.avgBlitz);
            sendSafe(ws, { type: 'CLUB_LIST_DATA', clubs });
            return true;
        }

        if (type === 'CLUB_DETAILS') {
            const clubId = String(message.clubId || '').trim().toLowerCase();
            const club = db.clubs[clubId];
            if (!club) {
                sendSafe(ws, { type: 'SOCIAL_ERROR', reason: 'Club not found.' });
                return true;
            }
            sendSafe(ws, { type: 'CLUB_DETAILS_DATA', club: buildClubSummary(club, true) });
            return true;
        }

        if (type === 'GET_ACTIVITY_FEED') {
            sendSafe(ws, { type: 'ACTIVITY_FEED_DATA', events: getFilteredActivityFeed(ws.socialWallet) });
            return true;
        }

        // =====================================================================
        // AUTHENTICATED SOCIAL ACTIONS
        // =====================================================================
        const AUTH_ONLY_TYPES = new Set([
            'FRIENDS_SYNC_REQUEST',
            'FRIEND_REQUEST_SEND',
            'FRIEND_REQUEST_RESPOND',
            'FRIEND_REMOVE',
            'FOLLOW_TOGGLE',
            'USER_BLOCK',
            'USER_UNBLOCK',
            'USER_REPORT',
            'PRIVACY_UPDATE',
            'PLAYER_NOTE_SAVE',
            'DIRECT_CHALLENGE_SEND',
            'DIRECT_CHALLENGE_RESPOND',
            'DIRECT_CHALLENGE_CANCEL',
            'DM_SEND',
            'DM_HISTORY',
            'DM_MARK_READ',
            'CLUB_CREATE',
            'CLUB_JOIN',
            'CLUB_LEAVE',
            'CLUB_CHAT_SEND',
            'CLAIM_REGISTER',
            'CLAIM_REMOVE',
            'MODERATION_MARK_READ',
            'MODERATION_APPEAL_SUBMIT'
        ]);

        if (!AUTH_ONLY_TYPES.has(type)) {
            return false;
        }

        if (!ws.socialWallet) {
            sendSafe(ws, { type: 'SOCIAL_ERROR', reason: 'Connect your Web3 wallet to use social features.' });
            return true;
        }

        const me = ws.socialWallet;

        if (type === 'FRIENDS_SYNC_REQUEST') {
            sendSafe(ws, buildFriendsSyncPayload(me));
            return true;
        }

        if (type === 'CLAIM_REGISTER') {
            const matchId = String(message.matchId || '').trim();
            if (!/^0x[0-9a-fA-F]{64}$/.test(matchId)) return true;
            upsertPendingClaim(me, {
                kind: message.kind || 'challenge_refund',
                matchId,
                amount: message.amount || '0',
                label: message.label || 'Staked Challenge',
                reason: message.reason || 'Unaccepted staked challenge — refund available.',
                status: message.status || 'claimable'
            });
            pushSyncToWallet(me);
            return true;
        }

        if (type === 'CLAIM_REMOVE') {
            const matchId = String(message.matchId || '').trim();
            if (matchId && removePendingClaim(me, matchId)) {
                pushSyncToWallet(me);
            }
            return true;
        }

        if (type === 'MODERATION_MARK_READ') {
            const unreadCount = markModerationNoticesRead(me, message.noticeId || null);
            sendSafe(ws, {
                type: 'MODERATION_READ_SYNC',
                unreadModerationTotal: unreadCount,
                noticeId: message.noticeId || null
            });
            return true;
        }

        if (type === 'MODERATION_APPEAL_SUBMIT') {
            const resAppeal = submitModerationAppeal(me, message.message || '');
            if (!resAppeal.ok) {
                sendSafe(ws, { type: 'SOCIAL_ERROR', reason: resAppeal.error });
                return true;
            }
            sendSafe(ws, { type: 'MODERATION_APPEAL_ACK', appeal: resAppeal.appeal });
            sendSafe(ws, { type: 'SOCIAL_INFO', message: '📩 Appeal submitted to LitChess Moderation. You will receive an inbox update once reviewed.' });
            pushSyncToWallet(me);
            return true;
        }

        if (type === 'FRIEND_REQUEST_SEND') {
            const target = normalizeWallet(message.targetWallet);
            if (!target || target === me) {
                sendSafe(ws, { type: 'SOCIAL_ERROR', reason: 'Invalid friend request target.' });
                return true;
            }
            if (isBlockedBetween(me, target)) {
                sendSafe(ws, { type: 'SOCIAL_ERROR', reason: 'Cannot send friend request to this user.' });
                return true;
            }

            const existing = db.friendships.find(f =>
                (f.requester === me && f.recipient === target) ||
                (f.requester === target && f.recipient === me)
            );

            if (existing) {
                if (existing.status === 'accepted') {
                    sendSafe(ws, { type: 'SOCIAL_INFO', message: `You are already friends with ${getDisplayName(target)}.` });
                    return true;
                }
                if (existing.status === 'pending' && existing.requester === target) {
                    existing.status = 'accepted';
                    existing.updatedAt = Date.now();
                    saveDb();
                    sendToWallet(target, { type: 'SOCIAL_INFO', message: `${getDisplayName(me)} accepted your friend request!` });
                    pushSyncToWallet(me);
                    pushSyncToWallet(target);
                    return true;
                }
                if (existing.status === 'pending' && existing.requester === me) {
                    sendSafe(ws, { type: 'SOCIAL_INFO', message: 'Friend request already pending.' });
                    return true;
                }
            }

            ensureSocialUser(target);
            const reqRecord = {
                id: crypto.randomBytes(10).toString('hex'),
                requester: me,
                recipient: target,
                status: 'pending',
                createdAt: Date.now(),
                updatedAt: Date.now()
            };
            db.friendships.push(reqRecord);
            saveDb();

            sendToWallet(target, {
                type: 'FRIEND_REQUEST_RECEIVED',
                request: {
                    id: reqRecord.id,
                    wallet: me,
                    username: getDisplayName(me),
                    clubTag: getClubTagForWallet(me),
                    ratings: getRatingsObject(me),
                    presence: computePresence(me),
                    createdAt: reqRecord.createdAt
                }
            });
            sendSafe(ws, { type: 'SOCIAL_INFO', message: `Friend request sent to ${getDisplayName(target)}.` });
            pushSyncToWallet(me);
            pushSyncToWallet(target);
            return true;
        }

        if (type === 'FRIEND_REQUEST_RESPOND') {
            const { requestId, action } = message;
            const idx = db.friendships.findIndex(f => f.id === requestId && f.status === 'pending');
            if (idx === -1) {
                sendSafe(ws, { type: 'SOCIAL_ERROR', reason: 'Friend request no longer exists.' });
                return true;
            }
            const reqRecord = db.friendships[idx];

            if (action === 'accept') {
                if (reqRecord.recipient !== me) {
                    sendSafe(ws, { type: 'SOCIAL_ERROR', reason: 'Not authorized to accept this request.' });
                    return true;
                }
                reqRecord.status = 'accepted';
                reqRecord.updatedAt = Date.now();
                saveDb();
                sendToWallet(reqRecord.requester, {
                    type: 'SOCIAL_INFO',
                    message: `${getDisplayName(me)} accepted your friend request!`
                });
                sendSafe(ws, { type: 'SOCIAL_INFO', message: `You are now friends with ${getDisplayName(reqRecord.requester)}!` });
                pushSyncToWallet(me);
                pushSyncToWallet(reqRecord.requester);
                return true;
            }

            if (action === 'decline') {
                if (reqRecord.recipient !== me) {
                    sendSafe(ws, { type: 'SOCIAL_ERROR', reason: 'Not authorized to decline this request.' });
                    return true;
                }
                db.friendships.splice(idx, 1);
                saveDb();
                sendSafe(ws, { type: 'SOCIAL_INFO', message: 'Friend request declined.' });
                pushSyncToWallet(me);
                pushSyncToWallet(reqRecord.requester);
                return true;
            }

            if (action === 'cancel') {
                if (reqRecord.requester !== me) {
                    sendSafe(ws, { type: 'SOCIAL_ERROR', reason: 'Not authorized to cancel this request.' });
                    return true;
                }
                const target = reqRecord.recipient;
                db.friendships.splice(idx, 1);
                saveDb();
                sendSafe(ws, { type: 'SOCIAL_INFO', message: 'Friend request cancelled.' });
                pushSyncToWallet(me);
                pushSyncToWallet(target);
                return true;
            }
            return true;
        }

        if (type === 'FRIEND_REMOVE') {
            const target = normalizeWallet(message.targetWallet);
            if (!target) return true;
            const before = db.friendships.length;
            db.friendships = db.friendships.filter(f =>
                !(f.status === 'accepted' &&
                    ((f.requester === me && f.recipient === target) || (f.requester === target && f.recipient === me)))
            );
            if (db.friendships.length !== before) {
                saveDb();
                sendSafe(ws, { type: 'SOCIAL_INFO', message: `Removed ${getDisplayName(target)} from friends.` });
                pushSyncToWallet(me);
                pushSyncToWallet(target);
            }
            return true;
        }

        if (type === 'FOLLOW_TOGGLE') {
            const target = normalizeWallet(message.targetWallet);
            if (!target || target === me) return true;
            if (isBlockedBetween(me, target)) {
                sendSafe(ws, { type: 'SOCIAL_ERROR', reason: 'Cannot follow this user.' });
                return true;
            }
            const idx = db.follows.findIndex(f => f.follower === me && f.target === target);
            if (idx !== -1) {
                db.follows.splice(idx, 1);
                saveDb();
                sendSafe(ws, { type: 'SOCIAL_INFO', message: `Unfollowed ${getDisplayName(target)}.` });
            } else {
                ensureSocialUser(target);
                db.follows.push({ follower: me, target, createdAt: Date.now() });
                saveDb();
                sendSafe(ws, { type: 'SOCIAL_INFO', message: `Now following ${getDisplayName(target)}!` });
            }
            pushSyncToWallet(me);
            return true;
        }

        if (type === 'USER_BLOCK') {
            const target = normalizeWallet(message.targetWallet);
            if (!target || target === me) return true;
            db.friendships = db.friendships.filter(f =>
                !((f.requester === me && f.recipient === target) || (f.requester === target && f.recipient === me))
            );
            db.follows = db.follows.filter(f =>
                !((f.follower === me && f.target === target) || (f.follower === target && f.target === me))
            );
            db.friendships.push({
                id: crypto.randomBytes(8).toString('hex'),
                requester: me,
                recipient: target,
                status: 'blocked',
                createdAt: Date.now(),
                updatedAt: Date.now()
            });
            saveDb();
            sendSafe(ws, { type: 'SOCIAL_INFO', message: `Blocked ${getDisplayName(target)}.` });
            pushSyncToWallet(me);
            pushSyncToWallet(target);
            return true;
        }

        if (type === 'USER_UNBLOCK') {
            const target = normalizeWallet(message.targetWallet);
            if (!target) return true;
            db.friendships = db.friendships.filter(f =>
                !(f.status === 'blocked' && f.requester === me && f.recipient === target)
            );
            saveDb();
            sendSafe(ws, { type: 'SOCIAL_INFO', message: `Unblocked ${getDisplayName(target)}.` });
            pushSyncToWallet(me);
            return true;
        }

        if (type === 'USER_REPORT') {
            const target = normalizeWallet(message.targetWallet);
            const reason = String(message.reason || '').trim().slice(0, 240);
            if (!target || target === me || !reason) return true;
            const now = Date.now();
            const recentDup = db.reports.find(r =>
                r &&
                r.reporter === me &&
                r.target === target &&
                (!r.status || r.status === 'open') &&
                (now - (r.createdAt || 0) < 5 * 60 * 1000)
            );
            if (recentDup) {
                sendSafe(ws, { type: 'SOCIAL_INFO', message: 'Your report for this player is already in the LitChess moderation queue.' });
                return true;
            }
            db.reports.push({
                id: crypto.randomBytes(8).toString('hex'),
                reporter: me,
                target,
                reason,
                status: 'open',
                createdAt: now
            });
            if (db.reports.length > 500) db.reports.shift();
            const tp = ensureFairPlayProfile(target);
            if (tp) {
                tp.manualReportsAgainst = (tp.manualReportsAgainst || 0) + 1;
                tp.lastUpdated = now;
            }
            saveDb();
            sendSafe(ws, { type: 'SOCIAL_INFO', message: 'Report submitted to LitChess moderation.' });
            return true;
        }

        if (type === 'PRIVACY_UPDATE') {
            const u = ensureSocialUser(me);
            const allowed = ['everyone', 'friends', 'nobody'];
            if (allowed.includes(message.challenges)) u.privacy.challenges = message.challenges;
            if (allowed.includes(message.dms)) u.privacy.dms = message.dms;
            saveDb();
            sendSafe(ws, { type: 'SOCIAL_INFO', message: 'Privacy preferences saved.' });
            pushSyncToWallet(me);
            return true;
        }

        if (type === 'PLAYER_NOTE_SAVE') {
            const target = normalizeWallet(message.targetWallet);
            if (!target || target === me) return true;
            const u = ensureSocialUser(me);
            const note = String(message.note || '').trim().slice(0, 300);
            if (note) u.notes[target] = note;
            else delete u.notes[target];
            saveDb();
            sendSafe(ws, { type: 'SOCIAL_INFO', message: 'Private scouting note saved.' });
            return true;
        }

        // ---------- DIRECT IN-APP CHALLENGES (PRE-SIGNED — NO PRIVATE KEY TRANSMISSION) ----------
        if (type === 'DIRECT_CHALLENGE_SEND') {
            const target = normalizeWallet(message.targetWallet);
            if (!target || target === me) {
                sendSafe(ws, { type: 'SOCIAL_ERROR', reason: 'Invalid challenge target.' });
                return true;
            }
            const perm = canSendToTarget(me, target, 'challenges');
            if (!perm.allowed) {
                sendSafe(ws, { type: 'SOCIAL_ERROR', reason: perm.reason });
                return true;
            }

            const targetPresence = computePresence(target);
            if (targetPresence.status === 'offline') {
                sendSafe(ws, { type: 'SOCIAL_ERROR', reason: `${getDisplayName(target)} is currently offline.` });
                return true;
            }
            if (targetPresence.status === 'in_match') {
                sendSafe(ws, { type: 'SOCIAL_ERROR', reason: `${getDisplayName(target)} is already in an active match.` });
                return true;
            }

            const VALID_TCS = ['bullet', 'blitz', 'blitz3_2', 'blitz5', 'rapid'];
            const timeControl = VALID_TCS.includes(message.timeControl) ? message.timeControl : 'blitz';
            const sidePref = [0, 1, 2].includes(Number(message.sidePref)) ? Number(message.sidePref) : 2;
            const isPaid = !!message.isPaid;
            const stake = isPaid ? String(message.stake || '0.01') : '0';
            const matchId = isPaid ? String(message.matchId || '') : null;

            // Only store a pre-signed challengeSignature (NEVER accept or relay ephemeralPrivateKey)
            const challengeSignature = isPaid ? String(message.challengeSignature || '') : null;
            if (isPaid && (!/^0x[0-9a-fA-F]{64}$/.test(matchId) || !/^0x[0-9a-fA-F]{130}$/.test(challengeSignature))) {
                sendSafe(ws, { type: 'SOCIAL_ERROR', reason: 'Invalid staked challenge parameters or missing pre-signature.' });
                return true;
            }

            if (isPaid && matchId) {
                if (typeof registerMatchTcHint === 'function') {
                    registerMatchTcHint(matchId, timeControl);
                }
                upsertPendingClaim(me, {
                    kind: 'challenge_refund',
                    matchId,
                    amount: stake,
                    label: `Challenge to ${getDisplayName(target)}`,
                    reason: `Escrowed ${stake} zkLTC challenge to ${getDisplayName(target)}.`,
                    status: 'waiting_invite'
                });
            }

            for (const [cid, existing] of directChallenges.entries()) {
                if (existing.fromWallet === me && existing.toWallet === target) {
                    if (existing.timeoutHandle) clearTimeout(existing.timeoutHandle);
                    directChallenges.delete(cid);
                }
            }

            const challengeId = crypto.randomBytes(10).toString('hex');
            const ttlMs = isPaid ? 120000 : 60000;
            const now = Date.now();
            const ch = {
                challengeId,
                fromWallet: me,
                fromName: getDisplayName(me),
                toWallet: target,
                toName: getDisplayName(target),
                timeControl,
                sidePref: isPaid ? 0 : sidePref,
                isPaid,
                stake,
                matchId,
                challengeSignature,
                createdAt: now,
                expiresAt: now + ttlMs,
                timeoutHandle: setTimeout(() => expireDirectChallenge(challengeId), ttlMs)
            };
            directChallenges.set(challengeId, ch);

            sendToWallet(target, {
                type: 'DIRECT_CHALLENGE_RECEIVED',
                challenge: {
                    challengeId,
                    fromWallet: me,
                    fromName: ch.fromName,
                    fromClubTag: getClubTagForWallet(me),
                    fromRatings: getRatingsObject(me),
                    timeControl,
                    sidePref: ch.sidePref,
                    isPaid,
                    stake,
                    matchId,
                    challengeSignature,
                    expiresAt: ch.expiresAt
                }
            });

            sendSafe(ws, {
                type: 'DIRECT_CHALLENGE_SENT',
                challengeId,
                toWallet: target,
                toName: ch.toName,
                timeControl,
                isPaid,
                stake,
                matchId,
                expiresAt: ch.expiresAt
            });
            return true;
        }

        if (type === 'DIRECT_CHALLENGE_RESPOND') {
            const { challengeId, accepted } = message;
            const ch = directChallenges.get(challengeId);
            if (!ch) {
                sendSafe(ws, { type: 'SOCIAL_ERROR', reason: 'Challenge expired or already closed.' });
                return true;
            }
            if (ch.toWallet !== me) {
                sendSafe(ws, { type: 'SOCIAL_ERROR', reason: 'Not authorized to respond to this challenge.' });
                return true;
            }

            if (ch.timeoutHandle) clearTimeout(ch.timeoutHandle);
            directChallenges.delete(challengeId);

            if (!accepted) {
                if (ch.isPaid && ch.matchId) {
                    upsertPendingClaim(ch.fromWallet, {
                        kind: 'challenge_refund',
                        matchId: ch.matchId,
                        amount: ch.stake,
                        label: `Challenge to ${getDisplayName(me)}`,
                        reason: `${getDisplayName(me)} declined your staked challenge.`,
                        status: 'claimable'
                    });
                    pushSyncToWallet(ch.fromWallet);
                }
                sendToWallet(ch.fromWallet, {
                    type: 'DIRECT_CHALLENGE_DECLINED',
                    challengeId,
                    toWallet: me,
                    toName: getDisplayName(me),
                    isPaid: ch.isPaid,
                    stake: ch.stake,
                    matchId: ch.matchId || null
                });
                sendSafe(ws, { type: 'SOCIAL_INFO', message: `Declined challenge from ${ch.fromName}.` });
                return true;
            }

            if (ch.isPaid) {
                if (ch.matchId) {
                    if (typeof registerMatchTcHint === 'function') {
                        registerMatchTcHint(ch.matchId, ch.timeControl);
                    }
                    removePendingClaim(ch.fromWallet, ch.matchId);
                    pushSyncToWallet(ch.fromWallet);
                }
                sendToWallet(ch.fromWallet, {
                    type: 'DIRECT_CHALLENGE_ACCEPTED',
                    challengeId,
                    matchId: ch.matchId,
                    color: 'w',
                    timeControl: ch.timeControl,
                    isPaid: true,
                    stake: ch.stake,
                    opponentWallet: me,
                    opponentName: getDisplayName(me)
                });
                sendToWallet(me, {
                    type: 'DIRECT_CHALLENGE_ACCEPTED',
                    challengeId,
                    matchId: ch.matchId,
                    color: 'b',
                    timeControl: ch.timeControl,
                    isPaid: true,
                    stake: ch.stake,
                    opponentWallet: ch.fromWallet,
                    opponentName: ch.fromName
                });
                return true;
            }

            let challengerColor = 'w';
            if (ch.sidePref === 0) challengerColor = 'w';
            else if (ch.sidePref === 1) challengerColor = 'b';
            else challengerColor = Math.random() < 0.5 ? 'w' : 'b';
            const recipientColor = challengerColor === 'w' ? 'b' : 'w';

            const newMatchId = createDirectFreeRoom({
                whiteWallet: challengerColor === 'w' ? ch.fromWallet : me,
                blackWallet: challengerColor === 'w' ? me : ch.fromWallet,
                timeControl: ch.timeControl
            });

            sendToWallet(ch.fromWallet, {
                type: 'DIRECT_CHALLENGE_ACCEPTED',
                challengeId,
                matchId: newMatchId,
                color: challengerColor,
                timeControl: ch.timeControl,
                isPaid: false,
                stake: '0',
                opponentWallet: me,
                opponentName: getDisplayName(me)
            });

            sendToWallet(me, {
                type: 'DIRECT_CHALLENGE_ACCEPTED',
                challengeId,
                matchId: newMatchId,
                color: recipientColor,
                timeControl: ch.timeControl,
                isPaid: false,
                stake: '0',
                opponentWallet: ch.fromWallet,
                opponentName: ch.fromName
            });
            return true;
        }

        if (type === 'DIRECT_CHALLENGE_CANCEL') {
            const { challengeId } = message;
            const ch = directChallenges.get(challengeId);
            if (!ch || ch.fromWallet !== me) return true;
            if (ch.timeoutHandle) clearTimeout(ch.timeoutHandle);
            directChallenges.delete(challengeId);
            if (ch.isPaid && ch.matchId) {
                upsertPendingClaim(me, {
                    kind: 'challenge_refund',
                    matchId: ch.matchId,
                    amount: ch.stake,
                    label: `Challenge to ${ch.toName}`,
                    reason: 'Cancelled staked challenge — claim your on-chain refund.',
                    status: 'claimable'
                });
                pushSyncToWallet(me);
            }
            sendToWallet(ch.toWallet, {
                type: 'DIRECT_CHALLENGE_EXPIRED',
                challengeId,
                fromWallet: me,
                fromName: ch.fromName
            });
            sendSafe(ws, { type: 'SOCIAL_INFO', message: 'Direct challenge cancelled.' });
            return true;
        }

        // ---------- DIRECT MESSAGES (DMs) ----------
        if (type === 'DM_SEND') {
            const target = normalizeWallet(message.targetWallet);
            const rawBody = String(message.body || '').trim();
            if (!target || target === me || !rawBody) return true;

            const perm = canSendToTarget(me, target, 'dms');
            if (!perm.allowed) {
                sendSafe(ws, { type: 'SOCIAL_ERROR', reason: perm.reason });
                return true;
            }

            const lowerBody = rawBody.toLowerCase();
            if (RESTRICTED_WORDS.some(w => lowerBody.includes(w))) {
                sendSafe(ws, { type: 'SOCIAL_ERROR', reason: 'Message blocked by moderation filter.' });
                return true;
            }

            const threadId = getThreadId(me, target);
            const msgObj = {
                id: crypto.randomBytes(8).toString('hex'),
                threadId,
                sender: me,
                senderName: getDisplayName(me),
                recipient: target,
                recipientName: getDisplayName(target),
                body: rawBody.slice(0, 320),
                readAt: null,
                createdAt: Date.now()
            };

            db.directMessages.push(msgObj);

            const threadMsgs = db.directMessages.filter(m => m.threadId === threadId);
            if (threadMsgs.length > 100) {
                const oldestId = threadMsgs[0].id;
                const dropIdx = db.directMessages.findIndex(m => m.id === oldestId);
                if (dropIdx !== -1) db.directMessages.splice(dropIdx, 1);
            }
            saveDb();

            const payload = { type: 'DM_RECEIVED', message: msgObj };
            sendToWallet(me, payload);
            sendToWallet(target, payload);
            return true;
        }

        if (type === 'DM_HISTORY') {
            const target = normalizeWallet(message.targetWallet);
            if (!target) return true;
            const threadId = getThreadId(me, target);

            let markedAny = false;
            const now = Date.now();
            const messages = [];
            for (const m of db.directMessages) {
                if (m.threadId === threadId) {
                    if (m.recipient === me && !m.readAt) {
                        m.readAt = now;
                        markedAny = true;
                    }
                    messages.push(m);
                }
            }
            if (markedAny) {
                saveDb();
                pushSyncToWallet(me);
            }

            sendSafe(ws, {
                type: 'DM_HISTORY_DATA',
                partnerWallet: target,
                partnerName: getDisplayName(target),
                partnerPresence: computePresence(target),
                messages: messages.slice(-60)
            });
            return true;
        }

        if (type === 'DM_MARK_READ') {
            const target = normalizeWallet(message.targetWallet);
            if (!target) return true;
            const threadId = getThreadId(me, target);
            let changed = false;
            const now = Date.now();
            for (const m of db.directMessages) {
                if (m.threadId === threadId && m.recipient === me && !m.readAt) {
                    m.readAt = now;
                    changed = true;
                }
            }
            if (changed) {
                saveDb();
            }
            return true;
        }

        // ---------- CLUBS / GUILDS ----------
        if (type === 'CLUB_CREATE') {
            const name = String(message.name || '').trim().slice(0, 28);
            const rawTag = String(message.tag || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
            const description = String(message.description || '').trim().slice(0, 140);

            if (name.length < 3 || rawTag.length < 2) {
                sendSafe(ws, { type: 'SOCIAL_ERROR', reason: 'Club name (min 3 chars) and tag (2–6 alphanumeric chars) required.' });
                return true;
            }
            if (RESTRICTED_WORDS.some(w => name.toLowerCase().includes(w) || description.toLowerCase().includes(w))) {
                sendSafe(ws, { type: 'SOCIAL_ERROR', reason: 'Club name or description blocked by moderation.' });
                return true;
            }

            const clubId = rawTag.toLowerCase() + '-' + crypto.randomBytes(3).toString('hex');
            if (Object.values(db.clubs).some(c => c.tag.toUpperCase() === rawTag)) {
                sendSafe(ws, { type: 'SOCIAL_ERROR', reason: `Club tag [${rawTag}] is already taken.` });
                return true;
            }

            const u = ensureSocialUser(me);
            if (u.clubId && db.clubs[u.clubId]) {
                db.clubs[u.clubId].members = db.clubs[u.clubId].members.filter(m => m !== me);
            }

            db.clubs[clubId] = {
                id: clubId,
                name,
                tag: rawTag,
                description,
                owner: me,
                members: [me],
                messages: [],
                createdAt: Date.now()
            };
            u.clubId = clubId;
            saveDb();

            emitActivityEvent(me, 'club', `founded club [${rawTag}] ${name}`, { clubId });
            sendSafe(ws, { type: 'CLUB_DETAILS_DATA', club: buildClubSummary(db.clubs[clubId], true) });
            pushSyncToWallet(me);
            notifyPresenceChange(me);
            return true;
        }

        if (type === 'CLUB_JOIN') {
            const clubId = String(message.clubId || '').trim().toLowerCase();
            const club = db.clubs[clubId];
            if (!club) {
                sendSafe(ws, { type: 'SOCIAL_ERROR', reason: 'Club not found.' });
                return true;
            }
            const u = ensureSocialUser(me);
            if (u.clubId && u.clubId !== clubId && db.clubs[u.clubId]) {
                db.clubs[u.clubId].members = db.clubs[u.clubId].members.filter(m => m !== me);
            }
            if (!club.members.includes(me)) {
                club.members.push(me);
            }
            u.clubId = clubId;
            saveDb();

            emitActivityEvent(me, 'club', `joined club [${club.tag}] ${club.name}`, { clubId });
            sendSafe(ws, { type: 'CLUB_DETAILS_DATA', club: buildClubSummary(club, true) });
            pushSyncToWallet(me);
            notifyPresenceChange(me);
            return true;
        }

        if (type === 'CLUB_LEAVE') {
            const u = ensureSocialUser(me);
            if (!u.clubId || !db.clubs[u.clubId]) return true;
            const club = db.clubs[u.clubId];
            club.members = club.members.filter(m => m !== me);
            if (club.members.length === 0) {
                delete db.clubs[u.clubId];
            } else if (club.owner === me) {
                club.owner = club.members[0];
            }
            u.clubId = null;
            saveDb();
            sendSafe(ws, { type: 'SOCIAL_INFO', message: `Left club [${club.tag}].` });
            pushSyncToWallet(me);
            notifyPresenceChange(me);
            return true;
        }

        if (type === 'CLUB_CHAT_SEND') {
            const u = ensureSocialUser(me);
            if (!u.clubId || !db.clubs[u.clubId]) {
                sendSafe(ws, { type: 'SOCIAL_ERROR', reason: 'Join a club to chat in club comms.' });
                return true;
            }
            const body = String(message.body || '').trim().slice(0, 260);
            if (!body) return true;
            if (RESTRICTED_WORDS.some(w => body.toLowerCase().includes(w))) {
                sendSafe(ws, { type: 'SOCIAL_ERROR', reason: 'Club message blocked by moderation.' });
                return true;
            }
            const club = db.clubs[u.clubId];
            const msg = {
                id: crypto.randomBytes(6).toString('hex'),
                clubId: club.id,
                sender: me,
                senderName: getDisplayName(me),
                body,
                createdAt: Date.now()
            };
            club.messages = club.messages || [];
            club.messages.push(msg);
            if (club.messages.length > 60) club.messages.shift();
            saveDb();

            for (const memberWallet of club.members) {
                sendToWallet(memberWallet, { type: 'CLUB_CHAT_MESSAGE', message: msg });
            }
            return true;
        }

        return false;
    }

    return {
        init,
        flush,
        onConnect,
        onDisconnect,
        handleMessage,
        notifyPresenceChange,
        recordMatchCompleted,
        emitActivityEvent,
        getDisplayName,
        computePresence,
        recordFairPlayAudit,
        flagMatchForFairPlay,
        getFairPlayProfile,
        getPublicFairPlaySummary,
        isWalletFairPlayBanned,
        isWalletFairPlayFlagged,
        setWalletFairPlayStatus,
        resolveFairPlayFlag,
        getFairPlayReviewQueue,
        upsertFairPlayHold,
        getPendingFairPlayHolds,
        getFairPlayHold,
        markFairPlayHoldResolved,
        lookupFairPlayWallet,
        resolveAbuseReport,
        pushModerationNotice,
        getOpenFlagReportersForMatch,
        getOpenAbuseReportersForTarget,
        resolveModerationAppeal,
        pushSyncToWallet
    };
}

module.exports = { createSocialServer };
