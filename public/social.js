/**
 * ============================================================================
 * LITCHESS SOCIAL, PRESENCE, DMs, CLUBS & DIRECT CHALLENGE CLIENT ENGINE
 * File: public/social.js — HARDENED V2 BUILD (Loaded immediately after public/app.js)
 * Upgrades:
 *  - ZERO private key transmission in direct challenges: signs invite locally for
 *    targetWallet and transmits ONLY challengeSignature (never ephemeralPrivateKey)
 *  - Expiring 24h delegated session key support (passes delegateExpiresAt in AUTH_SOCIAL)
 *  - Independent countdown timers for incoming vs outgoing challenge banners
 *  - Incremental DM inbox & badge updates on DM_RECEIVED (eliminates full-sync storms)
 *  - Null-safe match reason rendering in Player Profile Dossier
 * ============================================================================
 */

(function () {
    'use strict';

    const state = {
        socket: null,
        nonce: null,
        authedWallet: null,
        isAuthing: false,
        authRetryTimer: null,
        pendingAuthQueue: [],
        authWaiters: [],
        me: null,
        friends: [],
        following: [],
        incomingRequests: [],
        outgoingRequests: [],
        blocked: [],
        dmThreads: [],
        unreadDmTotal: 0,
        incomingChallenges: [],
        pendingClaims: [],
        escrowClaimableEth: null,
        myClub: null,
        clubsList: [],
        activityFeed: [],
        leaderboard: [],
        moderationNotices: [],
        unreadModerationTotal: 0,
        fairPlayStatus: 'clean',
        myActiveAppeal: null,
        activeTab: 'friends',
        activeDmPartner: null,
        activeProfile: null,
        dcTarget: null,
        activeIncomingChallenge: null,
        activeOutgoingChallenge: null,
        incomingCountdownTimer: null,
        outgoingCountdownTimer: null,
        presenceIdleTimer: null,
        isAway: false,
        searchTimers: { home: null, arena: null }
    };

    const AWAY_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes idle -> Away
    const CLAIMS_STORAGE_PREFIX = 'litchess_pending_claims_';

    function getLocalClaimsKey(wallet) {
        return wallet ? (CLAIMS_STORAGE_PREFIX + String(wallet).toLowerCase()) : null;
    }

    function loadLocalClaims(wallet) {
        const key = getLocalClaimsKey(wallet);
        if (!key) return [];
        try {
            const raw = localStorage.getItem(key);
            const arr = raw ? JSON.parse(raw) : [];
            return Array.isArray(arr) ? arr : [];
        } catch (_) {
            return [];
        }
    }

    function saveLocalClaims(wallet, claims) {
        const key = getLocalClaimsKey(wallet);
        if (!key) return;
        try {
            localStorage.setItem(key, JSON.stringify(claims || []));
        } catch (_) {}
    }

    function mergeClaims(wallet, serverClaims) {
        const local = loadLocalClaims(wallet);
        const byMatch = new Map();
        for (const c of local) {
            if (c && c.matchId) byMatch.set(String(c.matchId).toLowerCase(), c);
        }
        for (const c of (serverClaims || [])) {
            if (c && c.matchId) {
                const k = String(c.matchId).toLowerCase();
                const prev = byMatch.get(k);
                byMatch.set(k, {
                    ...(prev || {}),
                    ...c,
                    matchId: k,
                    status: c.status || (prev && prev.status) || 'claimable'
                });
            }
        }
        const merged = [...byMatch.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        saveLocalClaims(wallet, merged);
        state.pendingClaims = merged;
        return merged;
    }

    function getVisibleClaimableItems() {
        const items = [];
        if (state.escrowClaimableEth && Number(state.escrowClaimableEth) > 0) {
            items.push({
                kind: 'escrow_payout',
                matchId: null,
                amount: state.escrowClaimableEth,
                label: 'Escrow Payout Balance',
                reason: 'Claimable zkLTC waiting in LitVM Escrow contract.',
                status: 'claimable'
            });
        }
        for (const c of (state.pendingClaims || [])) {
            const expiredOffline = c.status === 'waiting_invite' && c.createdAt && (Date.now() - c.createdAt > 130000);
            if (c.status === 'claimable' || expiredOffline) {
                items.push({ ...c, status: 'claimable' });
            }
        }
        return items;
    }

    function registerPendingClaimLocalAndServer(claimObj) {
        const ctx = getBridge().getContext ? getBridge().getContext() : {};
        const wallet = (state.authedWallet || ctx.wallet || '').toLowerCase();
        if (!wallet || !claimObj || !claimObj.matchId) return;
        const cleanId = String(claimObj.matchId).toLowerCase();
        const item = {
            kind: claimObj.kind || 'challenge_refund',
            matchId: cleanId,
            amount: String(claimObj.amount || '0'),
            label: String(claimObj.label || 'Staked Challenge'),
            reason: String(claimObj.reason || 'Refundable staked match'),
            status: claimObj.status || 'claimable',
            createdAt: claimObj.createdAt || Date.now()
        };
        const existing = loadLocalClaims(wallet).filter(c => String(c.matchId).toLowerCase() !== cleanId);
        existing.unshift(item);
        saveLocalClaims(wallet, existing);
        state.pendingClaims = existing;

        sendSocial({
            type: 'CLAIM_REGISTER',
            kind: item.kind,
            matchId: item.matchId,
            amount: item.amount,
            label: item.label,
            reason: item.reason,
            status: item.status
        });
        updateNotificationBadges();
        renderArenaClaimsDrawer();
    }

    function clearPendingClaimLocalAndServer(matchId) {
        if (!matchId) return;
        const ctx = getBridge().getContext ? getBridge().getContext() : {};
        const wallet = (state.authedWallet || ctx.wallet || '').toLowerCase();
        const cleanId = String(matchId).toLowerCase();
        if (wallet) {
            const filtered = loadLocalClaims(wallet).filter(c => String(c.matchId).toLowerCase() !== cleanId);
            saveLocalClaims(wallet, filtered);
            state.pendingClaims = filtered;
        } else {
            state.pendingClaims = state.pendingClaims.filter(c => String(c.matchId).toLowerCase() !== cleanId);
        }
        sendSocial({ type: 'CLAIM_REMOVE', matchId: cleanId });
        updateNotificationBadges();
        renderArenaClaimsDrawer();
    }

    async function verifyPendingClaimsOnChain() {
        const ctx = getBridge().getContext ? getBridge().getContext() : {};
        const wallet = (ctx.wallet || state.authedWallet || '').toLowerCase();
        if (!wallet || !ctx.contract) return;

        mergeClaims(wallet, state.pendingClaims);
        const list = [...state.pendingClaims];
        let changed = false;

        for (const item of list) {
            if (!item || !item.matchId || item.kind !== 'challenge_refund') continue;
            try {
                const m = await ctx.contract.matches(item.matchId);
                const statusNum = Number(m.status);
                const white = String(m.playerWhite || '').toLowerCase();
                const black = String(m.playerBlack || '').toLowerCase();
                const wagerWei = m.wagerAmount;
                const isStillRefundable = statusNum === 0 && white === wallet && black === ethers.constants.AddressZero && wagerWei && wagerWei.gt(0);

                if (!isStillRefundable) {
                    clearPendingClaimLocalAndServer(item.matchId);
                    changed = true;
                } else {
                    const exactEth = parseFloat(ethers.utils.formatEther(wagerWei)).toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
                    if (exactEth && item.amount !== exactEth) {
                        item.amount = exactEth;
                        changed = true;
                    }
                    const isLiveOutgoing = state.activeOutgoingChallenge &&
                        String(state.activeOutgoingChallenge.matchId || '').toLowerCase() === item.matchId;
                    if (!isLiveOutgoing && item.status !== 'claimable') {
                        item.status = 'claimable';
                        changed = true;
                    }
                }
            } catch (_) {}
        }

        if (changed) {
            saveLocalClaims(wallet, state.pendingClaims);
        }
        updateNotificationBadges();
        renderArenaClaimsDrawer();
    }

    // =========================================================================
    // 1. HELPERS
    // =========================================================================
    function esc(str) {
        return String(str == null ? '' : str)
            .replace(/&/g, '\x26amp;')
            .replace(/</g, '\x26lt;')
            .replace(/>/g, '\x26gt;')
            .replace(/"/g, '\x26quot;')
            .replace(/'/g, '\x26#39;');
    }

    function shortWallet(w) {
        if (!w || w.length < 12) return w || '';
        return w.slice(0, 6) + '...' + w.slice(-4);
    }

    function formatTimeControlLabel(tc) {
        const key = String(tc || 'blitz').toLowerCase();
        if (key === 'bullet') return '1+0 BULLET';
        if (key === 'blitz3_2') return '3+2 BLITZ';
        if (key === 'blitz5') return '5+0 BLITZ';
        if (key === 'rapid') return '10+0 RAPID';
        return '3+0 BLITZ';
    }

    function timeAgo(ts) {
        if (!ts) return 'Offline';
        const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000));
        if (diff < 60) return 'just now';
        if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
        if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
        return `${Math.floor(diff / 86400)}d ago`;
    }

    function presenceDotHtml(presence) {
        const s = presence && presence.status ? presence.status : 'offline';
        if (s === 'in_match') return '<span class="p-dot p-match" title="In Match — Click to Spectate">⚔️</span>';
        if (s === 'online') return '<span class="p-dot p-online" title="Online">●</span>';
        if (s === 'away') return '<span class="p-dot p-away" title="Away">●</span>';
        return '<span class="p-dot p-offline" title="Offline">●</span>';
    }

    function presenceLabel(presence) {
        const s = presence && presence.status ? presence.status : 'offline';
        if (s === 'in_match') return `Playing ${formatTimeControlLabel(presence.timeControl)}${presence.isPaid ? ' (zkLTC)' : ''}`;
        if (s === 'online') return 'Online (Lobby)';
        if (s === 'away') return 'Away';
        return presence && presence.lastSeen ? `Last seen ${timeAgo(presence.lastSeen)}` : 'Offline';
    }

    function clubTagHtml(tag) {
        return tag ? `<span class="club-tag-pill">[${esc(tag)}]</span>` : '';
    }

    function getBridge() {
        return window.LitChessBridge || {};
    }

    function getSocket() {
        const ctx = getBridge().getContext ? getBridge().getContext() : {};
        const sock = state.socket || ctx.lobbySocket;
        if (sock && sock.readyState === WebSocket.OPEN) return sock;
        return null;
    }

    const INTERACTIVE_AUTH_TYPES = new Set([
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
        'MODERATION_MARK_READ',
        'MODERATION_APPEAL_SUBMIT'
    ]);

    const PASSIVE_AUTH_TYPES = new Set([
        'PRESENCE_SET',
        'CLAIM_REGISTER',
        'CLAIM_REMOVE',
        'FRIENDS_SYNC_REQUEST'
    ]);

    function sendSocialRaw(payload) {
        const sock = getSocket();
        if (!sock) {
            if (typeof window.connectLobbyTelemetrySocket === 'function') {
                window.connectLobbyTelemetrySocket();
            }
            setTimeout(() => {
                const retrySock = getSocket();
                if (retrySock) retrySock.send(JSON.stringify(payload));
            }, 450);
            return false;
        }
        sock.send(JSON.stringify(payload));
        return true;
    }

    function sendSocial(payload) {
        if (!payload || !payload.type) return false;
        const ctx = getBridge().getContext ? getBridge().getContext() : {};
        const connectedWallet = ctx.wallet ? ctx.wallet.toLowerCase() : null;

        if (!state.authedWallet) {
            if (PASSIVE_AUTH_TYPES.has(payload.type)) {
                return false;
            }
            if (INTERACTIVE_AUTH_TYPES.has(payload.type)) {
                if (!connectedWallet) {
                    notifyToast('Connect your Web3 wallet to use this social feature.', 'warn');
                    return false;
                }
                state.pendingAuthQueue.push(payload);
                ensureAuthenticated();
                return false;
            }
        }
        return sendSocialRaw(payload);
    }

    function notifyToast(msg, type = 'info', ms = 4000) {
        if (typeof window.showToast === 'function') window.showToast(msg, type, ms);
    }

    function playNotifSound() {
        if (window.EventBus && typeof window.EventBus.emit === 'function') {
            window.EventBus.emit('notification');
        }
    }

    function resolveAuthWaiters(ok) {
        const waiters = state.authWaiters.splice(0, state.authWaiters.length);
        waiters.forEach(fn => {
            try { fn(Boolean(ok)); } catch (_) {}
        });
        if (ok && state.pendingAuthQueue.length > 0) {
            const queued = state.pendingAuthQueue.splice(0, state.pendingAuthQueue.length);
            queued.forEach(p => sendSocialRaw(p));
        } else if (!ok) {
            state.pendingAuthQueue.length = 0;
        }
    }

    // =========================================================================
    // 2. EIP-4361 (SIWE) SOCIAL AUTHENTICATION & PRESENCE (NO AUTO-POPUP)
    // =========================================================================
    function scheduleAuthRetry(delayMs = 700) {
        if (state.authRetryTimer) clearTimeout(state.authRetryTimer);
        state.authRetryTimer = setTimeout(() => {
            state.authRetryTimer = null;
            attemptSocialAuth(false);
        }, delayMs);
    }

    async function waitForSocketAndNonce(timeoutMs = 3500) {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
            const sock = getSocket();
            if (sock && state.nonce) return true;
            if (!sock && typeof window.connectLobbyTelemetrySocket === 'function') {
                window.connectLobbyTelemetrySocket();
            }
            await new Promise(r => setTimeout(r, 150));
        }
        return Boolean(getSocket() && state.nonce);
    }

    async function attemptSocialAuth(interactive = false) {
        const ctx = getBridge().getContext ? getBridge().getContext() : {};
        const wallet = ctx.wallet ? ctx.wallet.toLowerCase() : null;
        if (!wallet) return false;
        if (state.authedWallet === wallet) return true;
        if (state.isAuthing) return false;

        let delegateBundle = typeof window.getCachedDelegatedSession === 'function'
            ? window.getCachedDelegatedSession(wallet)
            : null;

        // Passive auth MUST NEVER pop up the user's wallet — only authenticate silently if a
        // valid cached EIP-4361 (SIWE) session already exists in sessionStorage.
        if (!interactive && !delegateBundle) {
            renderFriendsAndFollowing();
            renderDmThreads();
            renderHomePopover();
            return false;
        }

        const sockReady = getSocket() && state.nonce;
        if (!sockReady) {
            if (!interactive) {
                if (!getSocket() && typeof window.connectLobbyTelemetrySocket === 'function') {
                    window.connectLobbyTelemetrySocket();
                }
                scheduleAuthRetry(700);
                return false;
            }
            const ready = await waitForSocketAndNonce(3500);
            if (!ready) {
                notifyToast('Unable to reach LitChess server for sign-in. Please retry.', 'error');
                return false;
            }
        }

        state.isAuthing = true;
        const nonceToSign = state.nonce;
        try {
            const expectedMsg = `LITCHESS_SOCIAL_${wallet}_${nonceToSign}`;

            if (!delegateBundle && interactive && ctx.signer && typeof window.getOrCreateDelegatedSession === 'function') {
                delegateBundle = await window.getOrCreateDelegatedSession(wallet, ctx.signer);
            }

            const activeSock = getSocket();
            if (!activeSock) {
                if (!interactive) scheduleAuthRetry(800);
                return false;
            }

            if (delegateBundle && delegateBundle.delegateWallet) {
                const signature = await delegateBundle.delegateWallet.signMessage(expectedMsg);
                activeSock.send(JSON.stringify({
                    type: 'AUTH_SOCIAL',
                    wallet,
                    signature,
                    delegateAddress: delegateBundle.delegateAddress,
                    delegateSignature: delegateBundle.delegateSignature,
                    delegateExpiresAt: delegateBundle.delegateExpiresAt,
                    delegateMessage: delegateBundle.delegateMessage
                }));
                return true;
            }
            return false;
        } catch (err) {
            console.warn('[SOCIAL] SIWE sign-in skipped or cancelled:', err.message);
            if (interactive) {
                notifyToast('Sign-In With Ethereum cancelled.', 'warn');
            }
            resolveAuthWaiters(false);
            return false;
        } finally {
            state.isAuthing = false;
        }
    }

    async function ensureAuthenticated() {
        const ctx = getBridge().getContext ? getBridge().getContext() : {};
        const wallet = ctx.wallet ? ctx.wallet.toLowerCase() : null;
        if (!wallet) return false;
        if (state.authedWallet === wallet) return true;

        return new Promise((resolve) => {
            let settled = false;
            const done = (ok) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve(Boolean(ok));
            };
            const timer = setTimeout(() => {
                state.authWaiters = state.authWaiters.filter(fn => fn !== done);
                done(state.authedWallet === wallet);
            }, 35000);

            state.authWaiters.push(done);

            attemptSocialAuth(true).then((sent) => {
                if (state.authedWallet === wallet) {
                    done(true);
                } else if (!sent && !state.isAuthing) {
                    state.authWaiters = state.authWaiters.filter(fn => fn !== done);
                    done(false);
                }
            });
        });
    }

    function resetPresenceIdleTimer() {
        if (state.presenceIdleTimer) clearTimeout(state.presenceIdleTimer);
        if (state.isAway && !document.hidden) {
            state.isAway = false;
            if (state.authedWallet) sendSocial({ type: 'PRESENCE_SET', status: 'online' });
        }
        state.presenceIdleTimer = setTimeout(() => {
            if (!state.isAway && state.authedWallet) {
                state.isAway = true;
                sendSocial({ type: 'PRESENCE_SET', status: 'away' });
            }
        }, AWAY_TIMEOUT_MS);
    }

    function setupPresenceTrackers() {
        document.addEventListener('visibilitychange', () => {
            if (!state.authedWallet) return;
            if (document.hidden) {
                state.isAway = true;
                sendSocial({ type: 'PRESENCE_SET', status: 'away' });
            } else {
                state.isAway = false;
                sendSocial({ type: 'PRESENCE_SET', status: 'online' });
                resetPresenceIdleTimer();
            }
        });
        ['mousemove', 'keydown', 'click', 'touchstart'].forEach(evt => {
            window.addEventListener(evt, resetPresenceIdleTimer, { passive: true });
        });
        resetPresenceIdleTimer();
    }

    // =========================================================================
    // 3. BADGES & NOTIFICATION BELL
    // =========================================================================
    function buildClaimCardHtml(item) {
        if (item.kind === 'escrow_payout') {
            return `
                <div class="claim-notif-card">
                    <div class="claim-notif-top">
                        <span class="claim-notif-title">💰 ${esc(item.label)}</span>
                        <span class="claim-notif-amount">${esc(item.amount)} zkLTC</span>
                    </div>
                    <div class="claim-notif-sub">${esc(item.reason)}</div>
                    <div class="claim-notif-actions">
                        <button type="button" class="btn-claim-now" data-claim-escrow-balance="1">Claim ${esc(item.amount)} zkLTC</button>
                    </div>
                </div>`;
        }
        return `
            <div class="claim-notif-card">
                <div class="claim-notif-top">
                    <span class="claim-notif-title">💰 ${esc(item.label)}</span>
                    <span class="claim-notif-amount">${esc(item.amount)} zkLTC</span>
                </div>
                <div class="claim-notif-sub">${esc(item.reason)}</div>
                <div class="claim-notif-actions">
                    <button type="button" class="btn-claim-now" data-claim-refund-match="${esc(item.matchId)}">Refund ${esc(item.amount)} zkLTC</button>
                </div>
            </div>`;
    }

    function renderArenaClaimsDrawer() {
        const items = getVisibleClaimableItems();
        const wrap = $('#arena-claims-wrapper');
        const drawer = $('#arena-claims-drawer');
        $('#badge-claims-count').text(items.length);

        if (items.length === 0) {
            wrap.addClass('hidden-element');
            drawer.addClass('hidden-element').empty();
            return;
        }

        wrap.removeClass('hidden-element');
        drawer.html(items.map(buildClaimCardHtml).join(''));
    }

    function renderArenaModerationBar() {
        const wrap = $('#arena-mod-wrapper');
        const bar = $('#btn-open-mod-inbox-arena');
        const badge = $('#badge-mod-arena');
        const lbl = $('#arena-mod-bar-label');
        if (!wrap.length) return;

        const modUnread = state.unreadModerationTotal || 0;
        const status = state.fairPlayStatus || 'clean';
        const isRestricted = status === 'banned' || status === 'flagged';
        const hasNotices = (state.moderationNotices || []).length > 0;
        const showBar = Boolean(state.authedWallet && (modUnread > 0 || isRestricted || hasNotices || state.myActiveAppeal));

        wrap.toggleClass('hidden-element', !showBar);
        if (!showBar) return;

        bar.removeClass('mod-bar-danger mod-bar-warn mod-bar-info');
        if (status === 'banned') {
            bar.addClass('mod-bar-danger');
            lbl.text('Account Restricted — Appeal');
        } else if (status === 'flagged') {
            bar.addClass('mod-bar-warn');
            lbl.text('Under Fair-Play Review');
        } else if (modUnread > 0) {
            bar.addClass('mod-bar-warn');
            lbl.text('Moderation Update');
        } else {
            bar.addClass('mod-bar-info');
            lbl.text('Moderation Inbox');
        }

        badge.text(modUnread).toggleClass('hidden-element', modUnread === 0);
    }

    function updateNotificationBadges() {
        const reqCount = state.incomingRequests.length;
        const dmCount = state.unreadDmTotal || 0;
        const chCount = state.activeIncomingChallenge ? 1 : 0;
        const claimCount = getVisibleClaimableItems().length;
        const modCount = state.unreadModerationTotal || 0;
        const total = reqCount + dmCount + chCount + claimCount + modCount;

        $('#badge-tab-requests').text(reqCount).toggleClass('hidden-element', reqCount === 0);
        $('#badge-tab-dms').text(dmCount).toggleClass('hidden-element', dmCount === 0);
        $('#social-bell-badge-home, #mob-nav-badge-hub').text(total).toggleClass('hidden-element', total === 0);

        renderArenaClaimsDrawer();
        renderArenaModerationBar();
        renderHomePopover();
    }

    function renderHomePopover() {
        const box = $('#home-social-popover');
        if (box.hasClass('hidden-element')) return;
        box.empty();

        const ctx = getBridge().getContext ? getBridge().getContext() : {};
        const connectedWallet = state.authedWallet || ctx.wallet;
        if (!connectedWallet) {
            box.html('<div class="popover-title">Notifications &amp; Claims</div><div class="social-empty-state">Connect your wallet to see claimable stakes, moderation updates, friend requests, and DMs.</div>');
            return;
        }

        let html = '<div class="popover-title">Live Notifications</div>';
        let hasItems = false;

        if (!state.authedWallet) {
            hasItems = true;
            html += `
                <div class="social-empty-state" style="padding:8px 6px 10px 6px;">
                    Wallet connected! Sign in once (EIP-4361, no gas) to sync Friends, DMs &amp; Moderation updates.
                    <button type="button" class="btn-cta-launch" data-siwe-signin="1" style="margin-top:8px; padding:7px 12px; font-size:11.5px;">🔐 Sign In With Wallet</button>
                </div>`;
        }

        const claimItems = getVisibleClaimableItems();
        if (claimItems.length > 0) {
            hasItems = true;
            html += '<div class="popover-claims-section">';
            claimItems.forEach(item => {
                html += buildClaimCardHtml(item);
            });
            html += '</div>';
        }

        const unreadModNotices = (state.moderationNotices || []).filter(n => !n.readAt);
        const fpStatus = state.fairPlayStatus || 'clean';
        if (unreadModNotices.length > 0 || fpStatus === 'banned' || fpStatus === 'flagged') {
            hasItems = true;
            html += '<div class="popover-mod-section">';
            if (fpStatus === 'banned' || fpStatus === 'flagged') {
                const stText = fpStatus === 'banned' ? '🚫 Account Restricted — Tap to View / Appeal' : '⚠️ Account Under Fair-Play Review';
                html += `
                    <div class="social-row popover-mod-alert ${fpStatus === 'banned' ? 'sev-danger' : 'sev-warn'}" data-open-mod-inbox="1">
                        <div class="social-row-info">
                            <div class="social-row-title">${stText}</div>
                            <div class="social-row-sub">Open your Moderation Inbox for details &amp; formal appeals</div>
                        </div>
                    </div>`;
            }
            unreadModNotices.slice(0, 3).forEach(n => {
                html += `
                    <div class="social-row popover-mod-row" data-open-mod-inbox="1">
                        <div class="social-row-info">
                            <div class="social-row-title">${esc(n.title)} <span class="tab-badge">NEW</span></div>
                            <div class="social-row-sub">${esc(n.body)}</div>
                        </div>
                    </div>`;
            });
            html += '</div>';
        }

        if (state.incomingRequests.length > 0) {
            hasItems = true;
            state.incomingRequests.forEach(r => {
                html += `
                    <div class="social-row">
                        <div class="social-row-info" data-open-profile="${esc(r.wallet)}">
                            <div class="social-row-title">${presenceDotHtml(r.presence)} ${esc(r.username)}</div>
                            <div class="social-row-sub">Sent you a friend request</div>
                        </div>
                        <div class="social-row-actions">
                            <button class="btn-icon-xs btn-icon-accept" data-req-accept="${esc(r.id)}">✓</button>
                            <button class="btn-icon-xs btn-icon-decline" data-req-decline="${esc(r.id)}">✕</button>
                        </div>
                    </div>`;
            });
        }

        const unreadThreads = state.dmThreads.filter(t => t.unread > 0);
        if (unreadThreads.length > 0) {
            hasItems = true;
            unreadThreads.forEach(t => {
                html += `
                    <div class="social-row" data-home-open-dm="${esc(t.wallet)}">
                        <div class="social-row-info">
                            <div class="social-row-title">💬 ${esc(t.username)} <span class="tab-badge">${t.unread}</span></div>
                            <div class="social-row-sub">${esc(t.lastMessage)}</div>
                        </div>
                    </div>`;
            });
        }

        if (!hasItems) {
            html += '<div class="social-empty-state">All caught up! No unread notifications.</div>';
        }

        const unreadModCount = state.unreadModerationTotal || 0;
        html += `
            <div class="popover-mod-footer">
                <button type="button" class="btn-popover-mod-inbox" data-open-mod-inbox="1">
                    🛡️ Moderation &amp; Appeals Inbox ${unreadModCount > 0 ? `<span class="tab-badge">${unreadModCount}</span>` : ''}
                </button>
            </div>`;

        box.html(html);
    }

    // =========================================================================
    // 3B. MODERATION INBOX & APPEALS MODAL RENDERER
    // =========================================================================
    function renderModerationInbox() {
        const statusBar = $('#mod-standing-bar');
        const labelEl = $('#mod-standing-label');
        const subEl = $('#mod-standing-sub');
        const appealBox = $('#mod-appeal-section');
        const listEl = $('#mod-notices-list');
        const countEl = $('#mod-notices-count');
        const markAllBtn = $('#btn-mod-mark-all-read');
        if (!statusBar.length) return;

        const status = state.fairPlayStatus || 'clean';
        const notices = state.moderationNotices || [];
        const unreadCount = state.unreadModerationTotal || 0;
        const appeal = state.myActiveAppeal || null;

        statusBar.removeClass('standing-clean standing-watch standing-flagged standing-banned');
        if (status === 'banned') {
            statusBar.addClass('standing-banned');
            labelEl.text('🚫 Account Restricted / Banned');
            subEl.text('Matchmaking, staked play, and bounties are paused. Review notices below or submit a formal appeal.');
        } else if (status === 'flagged') {
            statusBar.addClass('standing-flagged');
            labelEl.text('⚠️ Under Fair-Play / Moderation Review');
            subEl.text('Staked payouts may undergo manual verification. You can submit an explanation via Appeal below.');
        } else if (status === 'watch') {
            statusBar.addClass('standing-watch');
            labelEl.text('👀 Account on Watchlist');
            subEl.text('Full access active. Please adhere strictly to LitChess Community & Fair-Play Guidelines.');
        } else {
            statusBar.addClass('standing-clean');
            labelEl.text('✅ Clean Standing');
            subEl.text('Your wallet is in good standing across all LitChess arenas.');
        }

        markAllBtn.toggleClass('hidden-element', unreadCount === 0);

        // Render Appeals section for restricted/flagged accounts or recent appeal outcome
        const isRestricted = status === 'banned' || status === 'flagged';
        if (!isRestricted && !appeal) {
            appealBox.addClass('hidden-element').empty();
        } else {
            let appealHtml = '';
            if (appeal && appeal.status === 'open') {
                appealHtml = `
                    <div class="mod-appeal-status appeal-pending">
                        <strong>📩 Appeal Under Review</strong>
                        <small>Submitted ${esc(timeAgo(appeal.createdAt))} — Our moderation team will send the ruling to this inbox.</small>
                        <div class="mod-appeal-quote">"${esc(appeal.message)}"</div>
                    </div>`;
            } else if (appeal && appeal.status === 'approved') {
                appealHtml = `
                    <div class="mod-appeal-status appeal-approved">
                        <strong>✅ Appeal Approved</strong>
                        <small>Reviewed ${esc(timeAgo(appeal.resolvedAt || appeal.createdAt))}</small>
                        ${appeal.adminResponse ? `<div class="mod-appeal-quote">${esc(appeal.adminResponse)}</div>` : ''}
                    </div>`;
            } else {
                let priorDeniedHtml = '';
                let inCooldown = false;
                if (appeal && appeal.status === 'denied') {
                    const elapsed = Date.now() - Number(appeal.resolvedAt || 0);
                    inCooldown = elapsed < 24 * 60 * 60 * 1000;
                    priorDeniedHtml = `
                        <div class="mod-appeal-status appeal-denied" style="margin-bottom:8px;">
                            <strong>❌ Previous Appeal Denied</strong>
                            <small>Reviewed ${esc(timeAgo(appeal.resolvedAt || appeal.createdAt))}</small>
                            ${appeal.adminResponse ? `<div class="mod-appeal-quote">${esc(appeal.adminResponse)}</div>` : ''}
                        </div>`;
                }

                if (isRestricted && !inCooldown) {
                    appealHtml = `
                        ${priorDeniedHtml}
                        <div class="mod-appeal-form">
                            <div class="mod-appeal-head">
                                <strong>📩 Submit a Formal Appeal</strong>
                                <small>Explain your case clearly (12–500 chars). One active appeal per account.</small>
                            </div>
                            <textarea id="mod-appeal-input" rows="3" maxlength="500" placeholder="Explain why you believe this restriction or warning should be reconsidered..."></textarea>
                            <div style="display:flex; justify-content:flex-end; margin-top:7px;">
                                <button type="button" id="btn-mod-appeal-submit" class="btn-cta-launch" style="width:auto; padding:7px 14px; font-size:12px;">📩 Submit Appeal</button>
                            </div>
                        </div>`;
                } else {
                    appealHtml = priorDeniedHtml + (isRestricted ? '<small style="color:#94a3b8; display:block;">A new appeal may be submitted 24 hours after a denial.</small>' : '');
                }
            }
            appealBox.html(appealHtml).removeClass('hidden-element');
        }

        // Render Notices list
        countEl.text(`${notices.length} notice${notices.length === 1 ? '' : 's'}${unreadCount > 0 ? ` (${unreadCount} unread)` : ''}`);
        if (!notices.length) {
            listEl.html('<div class="social-empty-state">No moderation notices yet. Updates on reports you filed or account notices will appear here.</div>');
            return;
        }

        listEl.html(notices.map(n => {
            const sev = ['danger', 'warn', 'success', 'info'].includes(n.severity) ? n.severity : 'info';
            const unreadCls = n.readAt ? '' : 'is-unread';
            return `
                <div class="mod-notice-card sev-${sev} ${unreadCls}" data-mod-notice-id="${esc(n.id)}">
                    <div class="mod-notice-top">
                        <strong class="mod-notice-title">${esc(n.title)}</strong>
                        <span class="mod-notice-meta">
                            ${!n.readAt ? '<span class="tab-badge">UNREAD</span>' : ''}
                            <small>${esc(timeAgo(n.createdAt))}</small>
                        </span>
                    </div>
                    <div class="mod-notice-body">${esc(n.body)}</div>
                    ${n.matchId ? `<div class="mod-notice-match">Match: <span class="mono">${esc(shortWallet(n.matchId))}</span></div>` : ''}
                </div>`;
        }).join(''));
    }

    async function openModerationInbox() {
        $('#home-social-popover').addClass('hidden-element');
        const ctx = getBridge().getContext ? getBridge().getContext() : {};
        if (!state.authedWallet) {
            if (!ctx.wallet) {
                notifyToast('Connect your Web3 wallet to view your Moderation & Appeals Inbox.', 'warn');
                return;
            }
            const ok = await ensureAuthenticated();
            if (!ok) return;
        }
        renderModerationInbox();
        $('#moderation-inbox-modal').removeClass('hidden-element');
    }

    // =========================================================================
    // 4. RENDERING: FRIENDS, FOLLOWING, REQUESTS, DMs, CLUBS, FEED, LEADERBOARD
    // =========================================================================
    function renderFriendsAndFollowing() {
        const fList = $('#friends-list').empty();
        const onlineCount = state.friends.filter(f => f.presence && f.presence.status !== 'offline').length;
        $('#friends-online-count').text(`${onlineCount} / ${state.friends.length} online`);

        const ctx = getBridge().getContext ? getBridge().getContext() : {};
        if (!state.authedWallet) {
            if (ctx.wallet) {
                fList.html('<div class="social-empty-state">Wallet connected. Sign in (EIP-4361, no gas) to sync friends &amp; live presence.<br><button type="button" class="btn-cta-launch" data-siwe-signin="1" style="margin-top:8px; padding:7px 12px; font-size:11.5px;">🔐 Sign In With Wallet</button></div>');
            } else {
                fList.html('<div class="social-empty-state">Connect wallet to sync friends & live presence.</div>');
            }
        } else if (state.friends.length === 0) {
            fList.html('<div class="social-empty-state">No friends yet. Use the search bar above to find players!</div>');
        } else {
            state.friends.forEach(f => {
                const isPlaying = f.presence && f.presence.status === 'in_match' && f.presence.activeMatchId;
                const isAvailable = f.presence && (f.presence.status === 'online' || f.presence.status === 'away');
                const dmBadge = f.unreadDms > 0 ? `<span class="tab-badge">${f.unreadDms}</span>` : '';

                fList.append(`
                    <div class="social-row">
                        <div class="social-row-info" data-open-profile="${esc(f.wallet)}">
                            <div class="social-row-title">
                                ${presenceDotHtml(f.presence)}
                                <span>${esc(f.username)}</span>
                                ${clubTagHtml(f.clubTag)}
                            </div>
                            <div class="social-row-sub">${esc(presenceLabel(f.presence))} • ${f.ratings.blitz || 2000}</div>
                        </div>
                        <div class="social-row-actions">
                            ${isPlaying ? `<button class="btn-icon-xs btn-icon-spectate" data-spectate="${esc(f.presence.activeMatchId)}" title="Spectate Match">👁️</button>` : ''}
                            ${isAvailable ? `<button class="btn-icon-xs" data-challenge-wallet="${esc(f.wallet)}" data-challenge-name="${esc(f.username)}" title="Challenge">⚔️</button>` : ''}
                            <button class="btn-icon-xs" data-open-dm="${esc(f.wallet)}" data-open-dm-name="${esc(f.username)}" title="Direct Message">💬${dmBadge}</button>
                        </div>
                    </div>
                `);
            });
        }

        const folList = $('#following-list').empty();
        $('#following-count').text(state.following.length);
        if (state.following.length === 0) {
            folList.html('<div class="social-empty-state">Follow top players to track & spectate them.</div>');
        } else {
            state.following.forEach(u => {
                const isPlaying = u.presence && u.presence.status === 'in_match' && u.presence.activeMatchId;
                folList.append(`
                    <div class="social-row">
                        <div class="social-row-info" data-open-profile="${esc(u.wallet)}">
                            <div class="social-row-title">
                                ${presenceDotHtml(u.presence)}
                                <span>${esc(u.username)}</span>
                                ${clubTagHtml(u.clubTag)}
                            </div>
                            <div class="social-row-sub">${esc(presenceLabel(u.presence))} • ${u.ratings.blitz || 2000}</div>
                        </div>
                        <div class="social-row-actions">
                            ${isPlaying ? `<button class="btn-icon-xs btn-icon-spectate" data-spectate="${esc(u.presence.activeMatchId)}" title="Spectate">👁️</button>` : ''}
                            <button class="btn-icon-xs" data-follow-toggle="${esc(u.wallet)}" title="Unfollow">★</button>
                        </div>
                    </div>
                `);
            });
        }
    }

    function renderRequestsAndBlocked() {
        const inc = $('#incoming-requests-list').empty();
        if (state.incomingRequests.length === 0) {
            inc.html('<div class="social-empty-state">No incoming friend requests.</div>');
        } else {
            state.incomingRequests.forEach(r => {
                inc.append(`
                    <div class="social-row">
                        <div class="social-row-info" data-open-profile="${esc(r.wallet)}">
                            <div class="social-row-title">${presenceDotHtml(r.presence)} ${esc(r.username)} ${clubTagHtml(r.clubTag)}</div>
                            <div class="social-row-sub">Blitz ${r.ratings.blitz || 2000} • ${timeAgo(r.createdAt)}</div>
                        </div>
                        <div class="social-row-actions">
                            <button class="btn-icon-xs btn-icon-accept" data-req-accept="${esc(r.id)}" title="Accept">✓</button>
                            <button class="btn-icon-xs btn-icon-decline" data-req-decline="${esc(r.id)}" title="Decline">✕</button>
                        </div>
                    </div>
                `);
            });
        }

        const out = $('#outgoing-requests-list').empty();
        if (state.outgoingRequests.length === 0) {
            out.html('<div class="social-empty-state">No sent requests.</div>');
        } else {
            state.outgoingRequests.forEach(r => {
                out.append(`
                    <div class="social-row">
                        <div class="social-row-info" data-open-profile="${esc(r.wallet)}">
                            <div class="social-row-title">${presenceDotHtml(r.presence)} ${esc(r.username)}</div>
                            <div class="social-row-sub">Pending • ${timeAgo(r.createdAt)}</div>
                        </div>
                        <div class="social-row-actions">
                            <button class="btn-icon-xs btn-icon-decline" data-req-cancel="${esc(r.id)}" title="Cancel Request">Cancel</button>
                        </div>
                    </div>
                `);
            });
        }

        const blk = $('#blocked-users-list').empty();
        if (state.blocked.length === 0) {
            blk.html('<div class="social-empty-state">No blocked users.</div>');
        } else {
            state.blocked.forEach(b => {
                blk.append(`
                    <div class="social-row">
                        <div class="social-row-info">
                            <div class="social-row-title">🚫 ${esc(b.username)}</div>
                        </div>
                        <div class="social-row-actions">
                            <button class="btn-icon-xs" data-unblock-wallet="${esc(b.wallet)}">Unblock</button>
                        </div>
                    </div>
                `);
            });
        }
    }

    function renderDmThreads() {
        const list = $('#dm-threads-list').empty();
        const ctx = getBridge().getContext ? getBridge().getContext() : {};
        if (!state.authedWallet) {
            if (ctx.wallet) {
                list.html('<div class="social-empty-state">Sign in (EIP-4361, no gas) to access Direct Messages.<br><button type="button" class="btn-cta-launch" data-siwe-signin="1" style="margin-top:8px; padding:7px 12px; font-size:11.5px;">🔐 Sign In With Wallet</button></div>');
            } else {
                list.html('<div class="social-empty-state">Connect wallet to access Direct Messages.</div>');
            }
            return;
        }
        if (state.dmThreads.length === 0) {
            list.html('<div class="social-empty-state">No DM conversations yet. Click 💬 next to a friend.</div>');
            return;
        }
        state.dmThreads.forEach(t => {
            list.append(`
                <div class="social-row" style="cursor:pointer;" data-open-dm="${esc(t.wallet)}" data-open-dm-name="${esc(t.username)}">
                    <div class="social-row-info">
                        <div class="social-row-title">
                            ${presenceDotHtml(t.presence)}
                            <span>${esc(t.username)}</span>
                            ${t.unread > 0 ? `<span class="tab-badge">${t.unread}</span>` : ''}
                        </div>
                        <div class="social-row-sub">${esc(t.lastMessage)}</div>
                    </div>
                    <small class="muted-counter">${timeAgo(t.lastTimestamp)}</small>
                </div>
            `);
        });
    }

    function applyIncrementalDmUpdate(msg, partnerWallet, isOpenThread) {
        const isIncomingUnread = msg.recipient === state.authedWallet && !isOpenThread;
        const partnerName = msg.sender === state.authedWallet ? msg.recipientName : msg.senderName;

        let thread = state.dmThreads.find(t => t.wallet === partnerWallet);
        if (thread) {
            thread.lastMessage = msg.body;
            thread.lastTimestamp = msg.createdAt;
            if (isIncomingUnread) thread.unread = (thread.unread || 0) + 1;
            else if (isOpenThread) thread.unread = 0;
        } else {
            const friendRef = state.friends.find(f => f.wallet === partnerWallet);
            state.dmThreads.unshift({
                wallet: partnerWallet,
                username: partnerName || (friendRef ? friendRef.username : shortWallet(partnerWallet)),
                clubTag: friendRef ? friendRef.clubTag : null,
                lastMessage: msg.body,
                lastTimestamp: msg.createdAt,
                unread: isIncomingUnread ? 1 : 0,
                presence: friendRef ? friendRef.presence : { status: 'online' }
            });
        }
        state.dmThreads.sort((a, b) => b.lastTimestamp - a.lastTimestamp);

        const friendRow = state.friends.find(f => f.wallet === partnerWallet);
        if (friendRow) {
            if (isIncomingUnread) friendRow.unreadDms = (friendRow.unreadDms || 0) + 1;
            else if (isOpenThread) friendRow.unreadDms = 0;
        }

        state.unreadDmTotal = state.dmThreads.reduce((sum, t) => sum + (t.unread || 0), 0);
        renderDmThreads();
        renderFriendsAndFollowing();
        updateNotificationBadges();
    }

    async function openDmConversation(partnerWallet, partnerName) {
        const ctx = getBridge().getContext ? getBridge().getContext() : {};
        if (!state.authedWallet) {
            if (!ctx.wallet) {
                notifyToast('Connect your wallet to send Direct Messages.', 'warn');
                return;
            }
            const ok = await ensureAuthenticated();
            if (!ok) return;
        }
        switchSocialTab('dms');
        const cleanPartner = partnerWallet.toLowerCase();
        state.activeDmPartner = { wallet: cleanPartner, username: partnerName || shortWallet(cleanPartner) };
        $('#dm-threads-view').addClass('hidden-element');
        $('#dm-chat-view').removeClass('hidden-element');
        $('#dm-chat-partner-name').text(state.activeDmPartner.username);
        $('#dm-chat-partner-status').text('Loading...');
        $('#dm-chat-messages').html('<div class="social-empty-state">Loading history...</div>');

        // Optimistically clear unread badge for this thread
        const thread = state.dmThreads.find(t => t.wallet === cleanPartner);
        if (thread && thread.unread > 0) {
            thread.unread = 0;
            const fr = state.friends.find(f => f.wallet === cleanPartner);
            if (fr) fr.unreadDms = 0;
            state.unreadDmTotal = state.dmThreads.reduce((sum, t) => sum + (t.unread || 0), 0);
            renderDmThreads();
            renderFriendsAndFollowing();
            updateNotificationBadges();
        }

        sendSocial({ type: 'DM_HISTORY', targetWallet: cleanPartner });
    }

    function renderDmHistory(data) {
        if (!state.activeDmPartner || state.activeDmPartner.wallet !== data.partnerWallet) return;
        $('#dm-chat-partner-name').text(data.partnerName);
        $('#dm-chat-partner-status').text(presenceLabel(data.partnerPresence));
        const box = $('#dm-chat-messages').empty();
        if (!data.messages || data.messages.length === 0) {
            box.html('<div class="social-empty-state">Start the conversation!</div>');
        } else {
            data.messages.forEach(appendDmBubble);
        }
        if (box[0]) box.scrollTop(box[0].scrollHeight);
    }

    function appendDmBubble(msg) {
        const box = $('#dm-chat-messages');
        box.find('.social-empty-state').remove();
        const isMine = msg.sender === state.authedWallet;
        box.append(`
            <div class="dm-bubble ${isMine ? 'mine' : 'theirs'}">
                <div>${esc(msg.body)}</div>
                <span class="dm-bubble-time">${timeAgo(msg.createdAt)}</span>
            </div>
        `);
        if (box[0]) box.scrollTop(box[0].scrollHeight);
    }

    function renderClubsView() {
        const myBox = $('#club-my-view');
        const browseBox = $('#club-browse-view');

        if (state.myClub) {
            const c = state.myClub;
            const membersHtml = (c.members || []).slice(0, 8).map((m, idx) => `
                <div class="social-row" style="padding:4px 3px;">
                    <div class="social-row-info" data-open-profile="${esc(m.wallet)}">
                        <div class="social-row-title" style="font-size:11px;">
                            #${idx + 1} ${presenceDotHtml(m.presence)} ${esc(m.username)} ${m.isOwner ? '👑' : ''}
                        </div>
                    </div>
                    <span class="friend-elo">${m.blitz}</span>
                </div>
            `).join('');

            const msgsHtml = (c.messages || []).length > 0
                ? c.messages.map(m => `<div><strong style="color:#93c5fd;">${esc(m.senderName)}:</strong> ${esc(m.body)}</div>`).join('')
                : '<div class="social-empty-state" style="padding:4px;">Club chat is quiet. Say hello!</div>';

            myBox.removeClass('hidden-element').html(`
                <div class="club-card">
                    <div class="club-card-head">
                        <div>
                            <span class="club-tag-pill">[${esc(c.tag)}]</span>
                            <strong style="font-size:12.5px; color:#fff; margin-left:4px;">${esc(c.name)}</strong>
                        </div>
                        <button id="btn-club-leave" class="btn-icon-xs btn-icon-decline" title="Leave Club">Leave</button>
                    </div>
                    <div class="club-card-desc">${esc(c.description || 'Competitive LitChess Guild')} • Avg Blitz ${c.avgBlitz}</div>
                    <button id="btn-club-enter-arena" data-tourney-id="${esc(c.tourneyId)}" class="btn-cta-launch" style="padding:7px; font-size:11px; margin-bottom:8px;">
                        🏆 Enter [${esc(c.tag)}] Club Arena
                    </button>
                    <div class="social-subhead"><span>Club Chat</span></div>
                    <div id="club-chat-scroll" class="club-chat-box">${msgsHtml}</div>
                    <div class="dm-input-row" style="margin-bottom:8px;">
                        <input type="text" id="club-chat-input" placeholder="Message club..." maxlength="260">
                        <button id="btn-club-chat-send">Send</button>
                    </div>
                    <div class="social-subhead"><span>Roster (${c.memberCount})</span></div>
                    <div>${membersHtml}</div>
                </div>
            `);
            const sc = $('#club-chat-scroll');
            if (sc[0]) sc.scrollTop(sc[0].scrollHeight);
            browseBox.addClass('hidden-element');
            return;
        }

        myBox.addClass('hidden-element').empty();
        browseBox.removeClass('hidden-element').empty();

        if (!state.clubsList || state.clubsList.length === 0) {
            browseBox.html('<div class="social-empty-state">No clubs created yet. Click "+ Create" to found the first guild!</div>');
            return;
        }

        state.clubsList.forEach(c => {
            browseBox.append(`
                <div class="club-card">
                    <div class="club-card-head">
                        <div>
                            <span class="club-tag-pill">[${esc(c.tag)}]</span>
                            <strong style="font-size:12px; color:#fff; margin-left:4px;">${esc(c.name)}</strong>
                        </div>
                        <button class="btn-mini-accent" data-join-club="${esc(c.id)}">Join</button>
                    </div>
                    <div class="club-card-desc">${esc(c.description || 'Open Chess Guild')}</div>
                    <small class="muted-counter">👥 ${c.memberCount} members • Avg Blitz ${c.avgBlitz}</small>
                </div>
            `);
        });
    }

    function renderActivityFeed() {
        const list = $('#activity-feed-list').empty();
        if (!state.activityFeed || state.activityFeed.length === 0) {
            list.html('<div class="social-empty-state">No recent activity yet. Play a rated match to appear here!</div>');
            return;
        }
        state.activityFeed.forEach(ev => {
            list.append(`
                <div class="activity-item">
                    <span class="activity-actor" data-open-profile="${esc(ev.actor)}">${esc(ev.actorName)}</span>
                    ${clubTagHtml(ev.actorClubTag)}
                    ${esc(ev.text)}
                    <span class="activity-time">${timeAgo(ev.createdAt)}</span>
                </div>
            `);
        });
    }

    function renderLeaderboard(players) {
        const list = $('#leaderboard-list').empty();
        if (!players || players.length === 0) {
            list.html('<div class="social-empty-state">No ranked players yet.</div>');
            return;
        }
        players.forEach((p, idx) => {
            const medal = idx === 0 ? '🥇' : (idx === 1 ? '🥈' : (idx === 2 ? '🥉' : `#${idx + 1}`));
            list.append(`
                <div class="social-row">
                    <div class="social-row-info" data-open-profile="${esc(p.wallet)}">
                        <div class="social-row-title">
                            <span>${medal}</span>
                            ${presenceDotHtml(p.presence)}
                            <span>${esc(p.username)}</span>
                            ${clubTagHtml(p.clubTag)}
                        </div>
                        <div class="social-row-sub">${p.ratings.gamesPlayed || 0} games • ${p.ratings.wins || 0}W</div>
                    </div>
                    <span class="friend-elo">${p.rating}</span>
                </div>
            `);
        });
    }

    // =========================================================================
    // 5. DEBOUNCED MULTI-RESULT SEARCH AUTOCOMPLETE
    // =========================================================================
    function triggerFuzzySearch(query, target) {
        const dropdown = target === 'home' ? $('#search-dropdown-home') : $('#search-dropdown-arena');
        const trimmed = String(query || '').trim();
        if (!trimmed) {
            dropdown.addClass('hidden-element').empty();
            return;
        }
        state._lastSearchTarget = target;
        sendSocial({ type: 'SEARCH_USERS', query: trimmed, limit: 8 });
    }

    function renderSearchDropdown(data) {
        const targets = state._lastSearchTarget === 'home'
            ? [$('#search-dropdown-home')]
            : [$('#search-dropdown-arena')];

        targets.forEach($dd => {
            $dd.empty().removeClass('hidden-element');
            if (!data.results || data.results.length === 0) {
                $dd.html(`<div class="social-empty-state">No players found matching "${esc(data.query)}".</div>`);
                return;
            }
            data.results.forEach(p => {
                const isSelf = p.relationship === 'self';
                const isFriend = p.relationship === 'friends';
                const isPending = p.relationship === 'outgoing_request' || p.relationship === 'incoming_request';
                const isPlaying = p.presence && p.presence.status === 'in_match' && p.presence.activeMatchId;

                let friendBtn = '';
                if (!isSelf && !isFriend && !isPending && p.relationship !== 'blocked_by_me' && p.relationship !== 'blocked_by_them') {
                    friendBtn = `<button class="btn-icon-xs btn-icon-accept" data-send-freq="${esc(p.wallet)}" title="Send Friend Request">+ Friend</button>`;
                } else if (isFriend) {
                    friendBtn = `<span class="club-tag-pill" style="color:#34d399; border-color:#10b981;">Friend</span>`;
                } else if (isPending) {
                    friendBtn = `<span class="club-tag-pill">Pending</span>`;
                }

                $dd.append(`
                    <div class="search-result-row" data-open-profile="${esc(p.wallet)}">
                        <div class="search-res-main">
                            <div class="search-res-name">
                                ${presenceDotHtml(p.presence)}
                                <span>${esc(p.username)}</span>
                                ${clubTagHtml(p.clubTag)}
                            </div>
                            <div class="search-res-meta">⚡${p.ratings.bullet} • 🔥${p.ratings.blitz} • ⏱️${p.ratings.rapid}</div>
                        </div>
                        <div class="search-res-btns" onclick="event.stopPropagation();">
                            ${isPlaying ? `<button class="btn-icon-xs btn-icon-spectate" data-spectate="${esc(p.presence.activeMatchId)}" title="Spectate">👁️</button>` : ''}
                            ${friendBtn}
                        </div>
                    </div>
                `);
            });
        });
    }

    // =========================================================================
    // 6. PLAYER PROFILE DOSSIER MODAL (NULL-SAFE)
    // =========================================================================
    function openPlayerProfile(walletOrUsername, isUsername = false) {
        if (!walletOrUsername) return;
        $('#search-dropdown-home, #search-dropdown-arena, #home-social-popover').addClass('hidden-element');
        if (isUsername) {
            sendSocial({ type: 'GET_PROFILE', username: walletOrUsername });
        } else {
            sendSocial({ type: 'GET_PROFILE', wallet: walletOrUsername });
        }
    }

    function renderProfileModal(p) {
        state.activeProfile = p;
        $('#prof-presence-dot').html(presenceDotHtml(p.presence));
        $('#prof-username').text(p.username);
        $('#prof-presence-label').text(presenceLabel(p.presence));
        $('#prof-wallet-short').text(shortWallet(p.wallet));

        if (p.club && p.club.tag) {
            $('#prof-club-badge').text(`[${p.club.tag}] ${p.club.name}`).removeClass('hidden-element');
        } else {
            $('#prof-club-badge').addClass('hidden-element');
        }

        if (p.h2h && p.h2h.isRival) {
            $('#prof-rival-badge').removeClass('hidden-element');
        } else {
            $('#prof-rival-badge').addClass('hidden-element');
        }

        $('#prof-elo-bullet').text(p.ratings.bullet || 2000);
        $('#prof-elo-blitz').text(p.ratings.blitz || 2000);
        $('#prof-elo-rapid').text(p.ratings.rapid || 2000);
        $('#prof-zkl-won').text(p.totalZkLtcWon || 0);

        const w = p.ratings.wins || 0;
        const d = p.ratings.draws || 0;
        const l = p.ratings.losses || 0;
        const total = w + d + l;
        $('#prof-wdl-text').text(`${w}W • ${d}D • ${l}L (${total} games)`);

        if (p.currentStreak >= 2) {
            $('#prof-streak-text').text(`🔥 ${p.currentStreak} Win Streak (Best: ${p.bestStreak})`);
        } else if (p.bestStreak >= 2) {
            $('#prof-streak-text').text(`Best Streak: ${p.bestStreak}`);
        } else {
            $('#prof-streak-text').text(`${p.friendCount || 0} Friends • ${p.followerCount || 0} Followers`);
        }

        if (total > 0) {
            $('#wdl-bar-w').css('width', `${(w / total) * 100}%`);
            $('#wdl-bar-d').css('width', `${(d / total) * 100}%`);
            $('#wdl-bar-l').css('width', `${(l / total) * 100}%`);
        } else {
            $('#wdl-bar-w').css('width', '0%');
            $('#wdl-bar-d').css('width', '100%');
            $('#wdl-bar-l').css('width', '0%');
        }

        const formWrap = $('#prof-form-pills').empty();
        if (p.recentForm && p.recentForm.length > 0) {
            p.recentForm.forEach(res => formWrap.append(`<span class="form-pill ${esc(res)}">${esc(res)}</span>`));
        } else {
            formWrap.html('<small style="color:#64748b;">No rated games yet</small>');
        }

        if (p.h2h && p.h2h.total > 0) {
            $('#prof-h2h-box').removeClass('hidden-element');
            $('#prof-h2h-title').text(p.h2h.isRival ? '⚔️ Rivalry Series vs You' : 'Head-to-Head vs You');
            $('#prof-h2h-score').text(`${p.h2h.myWins}W – ${p.h2h.draws}D – ${p.h2h.theirWins}L (${p.h2h.total} games)`);
        } else {
            $('#prof-h2h-box').addClass('hidden-element');
        }

        const actionBar = $('#prof-action-bar').empty();
        const isSelf = p.relationship === 'self';
        if (!isSelf) {
            const isPlaying = p.presence && p.presence.status === 'in_match' && p.presence.activeMatchId;
            if (isPlaying) {
                actionBar.append(`<button class="btn-spectate-sm" data-spectate="${esc(p.presence.activeMatchId)}">👁️ Spectate Live</button>`);
            } else if (p.presence && p.presence.status !== 'offline') {
                actionBar.append(`<button class="btn-cta-launch" style="padding:7px 11px;" data-challenge-wallet="${esc(p.wallet)}" data-challenge-name="${esc(p.username)}">⚔️ Challenge</button>`);
            }

            if (p.relationship === 'friends') {
                actionBar.append(`<button class="btn-secondary" data-unfriend-wallet="${esc(p.wallet)}">✓ Friends (Remove)</button>`);
            } else if (p.relationship === 'outgoing_request') {
                actionBar.append(`<button class="btn-secondary" disabled>⏳ Request Sent</button>`);
            } else if (p.relationship === 'incoming_request') {
                const req = state.incomingRequests.find(r => r.wallet === p.wallet);
                if (req) {
                    actionBar.append(`<button class="btn-friend-add" data-req-accept="${esc(req.id)}">✓ Accept Request</button>`);
                }
            } else if (p.relationship === 'none') {
                actionBar.append(`<button class="btn-friend-add" data-send-freq="${esc(p.wallet)}">+ Add Friend</button>`);
            }

            actionBar.append(`<button class="btn-secondary" data-follow-toggle="${esc(p.wallet)}">${p.isFollowing ? '★ Following' : '☆ Follow'}</button>`);
            actionBar.append(`<button class="btn-secondary" data-open-dm="${esc(p.wallet)}" data-open-dm-name="${esc(p.username)}">💬 Message</button>`);

            $('#prof-note-section, #prof-safety-bar').removeClass('hidden-element');
            $('#prof-note-input').val(p.note || '');
            $('#btn-prof-block')
                .text(p.relationship === 'blocked_by_me' ? '🔓 Unblock User' : '🚫 Block User')
                .data('blocked', p.relationship === 'blocked_by_me');
        } else {
            actionBar.html('<span style="font-size:12px; color:#93c5fd;">This is your institutional player dossier.</span>');
            $('#prof-note-section, #prof-safety-bar').addClass('hidden-element');
        }

        const gamesBox = $('#prof-recent-games').empty();
        if (!p.recentGames || p.recentGames.length === 0) {
            gamesBox.html('<div class="social-empty-state">No recorded matches yet.</div>');
        } else {
            p.recentGames.forEach((g, idx) => {
                const stakeTag = g.isPaid && g.wagerEth > 0 ? ` • ${g.wagerEth} zkLTC` : '';
                const safeReason = String(g.reason || 'completed').replace(/_/g, ' ');
                gamesBox.append(`
                    <div class="prof-game-row">
                        <div>
                            <span class="form-pill ${esc(g.result || 'D')}" style="margin-right:5px;">${esc(g.result || 'D')}</span>
                            <strong>${esc(g.whiteName || 'White')}</strong> vs <strong>${esc(g.blackName || 'Black')}</strong>
                            <div style="font-size:10px; color:#64748b; margin-top:2px;">
                                ${esc(formatTimeControlLabel(g.timeControl))}${stakeTag} • ${esc(safeReason)} • ${timeAgo(g.timestamp)}
                            </div>
                        </div>
                        <div class="prof-game-actions">
                            ${g.arweaveTxId ? `<a class="btn-icon-xs btn-arweave-proof" href="https://arweave.net/${esc(g.arweaveTxId)}" target="_blank" rel="noopener noreferrer" title="View Immutable On-Chain PGN Record on Arweave">🔗 On-Chain PGN</a>` : ''}
                            ${g.pgn ? `<button class="btn-icon-xs" data-analyze-game-idx="${idx}" title="Open in Analysis Board">🔍 Analyze</button>` : ''}
                        </div>
                    </div>
                `);
            });
        }

        $('#player-profile-modal').removeClass('hidden-element');
    }

    // =========================================================================
    // 7. 1-CLICK DIRECT CHALLENGES (PRE-SIGNED — ZERO PRIVATE KEY TRANSMISSION)
    // =========================================================================
    async function openDirectChallengeModal(targetWallet, targetName) {
        const ctx = getBridge().getContext ? getBridge().getContext() : {};
        if (!state.authedWallet) {
            if (!ctx.wallet) {
                notifyToast('Connect your wallet first to challenge players.', 'warn');
                return;
            }
            const ok = await ensureAuthenticated();
            if (!ok) return;
        }
        state.dcTarget = { wallet: targetWallet.toLowerCase(), username: targetName || shortWallet(targetWallet) };
        $('#dc-target-name').text(state.dcTarget.username);
        $('#dc-paid-toggle').prop('checked', false);
        $('#dc-stake-wrap').addClass('hidden-element');
        $('#dc-side-wrap').removeClass('hidden-element');
        $('#player-profile-modal').addClass('hidden-element');
        $('#direct-challenge-modal').removeClass('hidden-element');
    }

    async function submitDirectChallenge() {
        if (!state.dcTarget) return;
        const ctx = getBridge().getContext ? getBridge().getContext() : {};
        const timeControl = $('#dc-time-control').val() || 'blitz';
        const isPaid = $('#dc-paid-toggle').is(':checked');
        const sidePref = parseInt($('input[name="dcSidePref"]:checked').val() || 2, 10);

        if (!isPaid) {
            sendSocial({
                type: 'DIRECT_CHALLENGE_SEND',
                targetWallet: state.dcTarget.wallet,
                timeControl,
                sidePref,
                isPaid: false
            });
            $('#direct-challenge-modal').addClass('hidden-element');
            return;
        }

        const rawStake = $('#dc-stake-input').val();
        const stake = typeof window.normalizeStake === 'function' ? window.normalizeStake(rawStake) : rawStake;
        if (!stake || !ctx.contract || !ctx.signer || !ctx.wallet) {
            notifyToast('Connect your wallet and enter a valid zkLTC wager.', 'error');
            return;
        }

        const tcVal = typeof window.getTimeControlValueForName === 'function'
            ? window.getTimeControlValueForName(timeControl)
            : (timeControl === 'bullet' ? 0 : (timeControl === 'rapid' ? 2 : 1));
        const matchId = '0x' + Array.from(crypto.getRandomValues(new Uint8Array(32)))
            .map(b => b.toString(16).padStart(2, '0')).join('');

        // Ephemeral key stays strictly in local memory and is NEVER sent over the wire
        const ephemeralWallet = ethers.Wallet.createRandom();

        try {
            $('#btn-dc-send').prop('disabled', true).text('Signing Escrow...');
            if (typeof window.getOrCreateDelegatedSession === 'function') {
                await window.getOrCreateDelegatedSession(ctx.wallet, ctx.signer);
            }
            const tx = await ctx.contract.createChallenge(matchId, tcVal, ephemeralWallet.address, {
                value: ethers.utils.parseEther(stake.toString())
            });
            notifyToast('Escrowing wager on LitVM...', 'info');
            await tx.wait();

            // Pre-sign specifically for the target opponent's wallet; discard ephemeral key immediately after
            const targetChecksummed = ethers.utils.getAddress(state.dcTarget.wallet);
            const messageHash = ethers.utils.solidityKeccak256(
                ['address', 'bytes32'],
                [targetChecksummed, matchId]
            );
            const challengeSignature = await ephemeralWallet.signMessage(ethers.utils.arrayify(messageHash));

            registerPendingClaimLocalAndServer({
                kind: 'challenge_refund',
                matchId,
                amount: stake.toString(),
                label: `Challenge to ${state.dcTarget.username}`,
                reason: `Escrowed ${stake} zkLTC challenge to ${state.dcTarget.username}.`,
                status: 'waiting_invite'
            });

            sendSocial({
                type: 'DIRECT_CHALLENGE_SEND',
                targetWallet: state.dcTarget.wallet,
                timeControl,
                sidePref: 0,
                isPaid: true,
                stake: stake.toString(),
                matchId,
                challengeSignature
            });
            $('#direct-challenge-modal').addClass('hidden-element');
            notifyToast(`Wagered challenge (${stake} zkLTC) sent to ${state.dcTarget.username}!`, 'success');
        } catch (err) {
            notifyToast('Staked challenge failed: ' + (err.reason || err.message), 'error');
        } finally {
            $('#btn-dc-send').prop('disabled', false).text('Send Challenge');
        }
    }

    function clearIncomingCountdown() {
        if (state.incomingCountdownTimer) {
            clearInterval(state.incomingCountdownTimer);
            state.incomingCountdownTimer = null;
        }
    }

    function clearOutgoingCountdown() {
        if (state.outgoingCountdownTimer) {
            clearInterval(state.outgoingCountdownTimer);
            state.outgoingCountdownTimer = null;
        }
    }

    function startBannerCountdown(slot, selector, expiresAt, onZero) {
        if (slot === 'incoming') clearIncomingCountdown();
        else clearOutgoingCountdown();

        const tick = () => {
            const left = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
            $(selector).text(`${left}s`);
            if (left <= 0) {
                if (slot === 'incoming') clearIncomingCountdown();
                else clearOutgoingCountdown();
                if (onZero) onZero();
            }
        };
        tick();
        const handle = setInterval(tick, 500);
        if (slot === 'incoming') state.incomingCountdownTimer = handle;
        else state.outgoingCountdownTimer = handle;
    }

    function renderIncomingChallengeBanner(ch) {
        state.activeIncomingChallenge = ch;
        playNotifSound();
        updateNotificationBadges();

        const wagerStr = ch.isPaid ? ` • 💰 ${esc(ch.stake)} zkLTC Wager` : ' • Free Duel';
        const acceptLabel = ch.isPaid ? `✓ Accept & Stake (${esc(ch.stake)} zkLTC)` : '✓ Accept Match';

        $('#incoming-challenge-banner').removeClass('hidden-element').html(`
            <div class="challenge-banner-row">
                <div>
                    <div class="challenge-banner-title">⚔️ Challenge from ${esc(ch.fromName)} ${clubTagHtml(ch.fromClubTag)}</div>
                    <div class="challenge-banner-sub">${esc(formatTimeControlLabel(ch.timeControl))}${wagerStr} • Blitz ${ch.fromRatings?.blitz || 2000}</div>
                </div>
                <span id="inc-ch-timer" class="challenge-countdown-pill">60s</span>
            </div>
            <div class="challenge-banner-actions">
                <button id="btn-inc-ch-accept" class="btn-cta-launch">${acceptLabel}</button>
                <button id="btn-inc-ch-decline" class="btn-danger">Decline</button>
            </div>
        `);

        startBannerCountdown('incoming', '#inc-ch-timer', ch.expiresAt, () => {
            $('#incoming-challenge-banner').addClass('hidden-element').empty();
            state.activeIncomingChallenge = null;
            updateNotificationBadges();
        });
    }

    function renderOutgoingChallengeBanner(ch) {
        state.activeOutgoingChallenge = ch;
        const wagerStr = ch.isPaid ? ` (${esc(ch.stake)} zkLTC)` : ' (Free)';
        $('#outgoing-challenge-banner').removeClass('hidden-element').html(`
            <div class="challenge-banner-row">
                <div>
                    <div class="challenge-banner-title">⏳ Challenge Sent to ${esc(ch.toName)}</div>
                    <div class="challenge-banner-sub">${esc(formatTimeControlLabel(ch.timeControl))}${wagerStr} — Waiting for response...</div>
                </div>
                <span id="out-ch-timer" class="challenge-countdown-pill">60s</span>
            </div>
            <div class="challenge-banner-actions">
                <button id="btn-out-ch-cancel" class="btn-warning">${ch.isPaid ? 'Cancel & Refund Stake' : 'Cancel Invite'}</button>
            </div>
        `);

        startBannerCountdown('outgoing', '#out-ch-timer', ch.expiresAt, () => {
            if (!ch.isPaid) {
                $('#outgoing-challenge-banner').addClass('hidden-element').empty();
                state.activeOutgoingChallenge = null;
            }
        });
    }

    function renderRefundPromptBanner(matchId, reasonText, stakeAmount = null) {
        clearOutgoingCountdown();
        const amtLabel = stakeAmount ? ` (${esc(stakeAmount)} zkLTC)` : '';
        $('#outgoing-challenge-banner').removeClass('hidden-element').html(`
            <div class="challenge-banner-row">
                <div>
                    <div class="challenge-banner-title">💰 Refund Available${amtLabel}</div>
                    <div class="challenge-banner-sub">${esc(reasonText)} Saved to your Notifications until claimed.</div>
                </div>
            </div>
            <div class="challenge-banner-actions">
                <button id="btn-dc-refund-now" data-refund-match="${esc(matchId)}" class="btn-cta-launch">Refund Escrowed zkLTC</button>
                <button id="btn-dc-refund-dismiss" class="btn-secondary">Save for Later</button>
            </div>
        `);
    }

    async function acceptActiveIncomingChallenge() {
        const ch = state.activeIncomingChallenge;
        if (!ch) return;

        if (!ch.isPaid) {
            $('#btn-inc-ch-accept').prop('disabled', true).text('Launching...');
            sendSocial({ type: 'DIRECT_CHALLENGE_RESPOND', challengeId: ch.challengeId, accepted: true });
            return;
        }

        const ctx = getBridge().getContext ? getBridge().getContext() : {};
        if (!ctx.wallet || !ctx.contract || !ctx.signer) {
            notifyToast('Connect your wallet to accept a wagered challenge.', 'warn');
            return;
        }

        let signature = ch.challengeSignature || null;
        if (!signature && ch.ephemeralPrivateKey && ch.matchId) {
            // Backward-compatible fallback if connected to a legacy server instance
            const localEph = new ethers.Wallet(ch.ephemeralPrivateKey);
            const messageHash = ethers.utils.solidityKeccak256(['address', 'bytes32'], [ctx.wallet, ch.matchId]);
            signature = await localEph.signMessage(ethers.utils.arrayify(messageHash));
        }

        if (!signature || !ch.matchId) {
            notifyToast('Missing challenge authorization signature.', 'error');
            return;
        }

        try {
            $('#btn-inc-ch-accept').prop('disabled', true).text('Staking on LitVM...');
            if (typeof window.getOrCreateDelegatedSession === 'function') {
                await window.getOrCreateDelegatedSession(ctx.wallet, ctx.signer);
            }

            const tx = await ctx.contract.joinChallenge(ch.matchId, signature, {
                value: ethers.utils.parseEther(ch.stake.toString())
            });
            notifyToast('Confirming wager deposit on LitVM...', 'info');
            await tx.wait();

            sendSocial({ type: 'DIRECT_CHALLENGE_RESPOND', challengeId: ch.challengeId, accepted: true });
        } catch (err) {
            notifyToast('Failed to accept staked challenge: ' + (err.reason || err.message), 'error');
            $('#btn-inc-ch-accept').prop('disabled', false).text(`✓ Accept & Stake (${ch.stake} zkLTC)`);
        }
    }

    async function refundStakedChallenge(matchId, btnEl = null) {
        const ctx = getBridge().getContext ? getBridge().getContext() : {};
        if (!ctx.contract || !matchId) {
            notifyToast('Connect your wallet to claim this refund.', 'warn');
            return;
        }
        const $btn = btnEl ? $(btnEl) : null;
        const origText = $btn ? $btn.text() : '';
        try {
            if ($btn) $btn.prop('disabled', true).text('Refunding...');
            notifyToast('Refunding escrowed stake on-chain...', 'info');
            const tx = await ctx.contract.cancelCreatedMatch(matchId);
            await tx.wait();
            clearPendingClaimLocalAndServer(matchId);
            notifyToast('Full zkLTC stake refunded to your wallet!', 'success');
            $('#outgoing-challenge-banner').addClass('hidden-element').empty();
            state.activeOutgoingChallenge = null;
            if (getBridge().refreshClaimableBalance) getBridge().refreshClaimableBalance(true);
        } catch (err) {
            await verifyPendingClaimsOnChain();
            notifyToast('Refund failed: ' + (err.reason || err.message), 'error');
        } finally {
            if ($btn) $btn.prop('disabled', false).text(origText);
        }
    }

    // =========================================================================
    // 8. TAB SWITCHER & INCOMING WEBSOCKET ROUTER
    // =========================================================================
    function switchSocialTab(tabName) {
        state.activeTab = tabName;
        $('.social-tab-btn').removeClass('active');
        $(`.social-tab-btn[data-tab="${tabName}"]`).addClass('active');
        $('.social-tab-pane').addClass('hidden-element');
        $(`#social-pane-${tabName}`).removeClass('hidden-element');

        if (tabName === 'clubs') {
            sendSocial({ type: 'CLUB_LIST' });
            if (state.myClub) sendSocial({ type: 'CLUB_DETAILS', clubId: state.myClub.id });
        } else if (tabName === 'feed') {
            sendSocial({ type: 'GET_ACTIVITY_FEED' });
            if (!$('#leaderboard-view').hasClass('hidden-element')) {
                sendSocial({ type: 'GET_LEADERBOARD', format: $('#leaderboard-format-select').val() || 'blitz' });
            }
        }
    }

    function handleMessage(data) {
        if (!data || !data.type) return false;

        switch (data.type) {
            case 'SOCIAL_HELLO':
                state.nonce = data.nonce;
                state.isAuthing = false;
                attemptSocialAuth(false);
                return true;

            case 'SOCIAL_AUTH_OK':
                state.authedWallet = data.wallet;
                state.nonce = null;
                if (state.authRetryTimer) {
                    clearTimeout(state.authRetryTimer);
                    state.authRetryTimer = null;
                }
                resolveAuthWaiters(true);
                if (typeof window.updateProfileRatingsDisplay === 'function') {
                    window.updateProfileRatingsDisplay();
                }
                return true;

            case 'SOCIAL_ERROR':
                notifyToast(data.reason || 'Social action failed.', 'error');
                if (!state.authedWallet && state.authWaiters.length > 0) {
                    resolveAuthWaiters(false);
                }
                return true;

            case 'SOCIAL_INFO':
                notifyToast(data.message, 'success');
                return true;

            case 'FRIENDS_SYNC':
                state.me = data.me || null;
                state.friends = data.friends || [];
                state.following = data.following || [];
                state.incomingRequests = data.incomingRequests || [];
                state.outgoingRequests = data.outgoingRequests || [];
                state.blocked = data.blocked || [];
                state.dmThreads = data.dmThreads || [];
                state.unreadDmTotal = data.unreadDmTotal || 0;
                state.myClub = data.myClub || null;
                state.activityFeed = data.activityFeed || [];
                state.moderationNotices = Array.isArray(data.moderationNotices) ? data.moderationNotices : [];
                state.unreadModerationTotal = Number(data.unreadModerationTotal || 0);
                state.fairPlayStatus = data.fairPlayStatus || 'clean';
                state.myActiveAppeal = data.myActiveAppeal || null;
                if (state.authedWallet) {
                    mergeClaims(state.authedWallet, data.pendingClaims || []);
                    setTimeout(() => verifyPendingClaimsOnChain(), 400);
                }

                if (state.me && state.me.privacy) {
                    $('#privacy-challenges-select').val(state.me.privacy.challenges || 'everyone');
                    $('#privacy-dms-select').val(state.me.privacy.dms || 'everyone');
                }

                renderFriendsAndFollowing();
                renderRequestsAndBlocked();
                renderDmThreads();
                renderClubsView();
                renderActivityFeed();
                if (!$('#moderation-inbox-modal').hasClass('hidden-element')) {
                    renderModerationInbox();
                }
                updateNotificationBadges();

                if (typeof window.updateProfileRatingsDisplay === 'function') {
                    window.updateProfileRatingsDisplay();
                }

                if (Array.isArray(data.incomingChallenges) && data.incomingChallenges.length > 0 && !state.activeIncomingChallenge) {
                    renderIncomingChallengeBanner(data.incomingChallenges[0]);
                }

                if (state.activeProfile && !$('#player-profile-modal').hasClass('hidden-element')) {
                    sendSocial({ type: 'GET_PROFILE', wallet: state.activeProfile.wallet });
                }
                return true;

            case 'FRIEND_PRESENCE_UPDATE': {
                const updateList = (arr) => {
                    const item = arr.find(x => x.wallet === data.wallet);
                    if (item) {
                        item.presence = data.presence;
                        if (data.username) item.username = data.username;
                        if (data.clubTag !== undefined) item.clubTag = data.clubTag;
                    }
                };
                updateList(state.friends);
                updateList(state.following);
                updateList(state.dmThreads);
                renderFriendsAndFollowing();
                renderDmThreads();
                if (state.activeDmPartner && state.activeDmPartner.wallet === data.wallet) {
                    $('#dm-chat-partner-status').text(presenceLabel(data.presence));
                }
                return true;
            }

            case 'FRIEND_REQUEST_RECEIVED':
                playNotifSound();
                notifyToast(`👥 ${data.request.username} sent you a friend request!`, 'info', 5000);
                return true;

            case 'SEARCH_USERS_RESULT':
                renderSearchDropdown(data);
                return true;

            case 'LEADERBOARD_DATA':
                state.leaderboard = data.players || [];
                renderLeaderboard(state.leaderboard);
                return true;

            case 'PROFILE_DATA':
                renderProfileModal(data);
                return true;

            case 'DIRECT_CHALLENGE_RECEIVED':
                renderIncomingChallengeBanner(data.challenge);
                return true;

            case 'DIRECT_CHALLENGE_SENT':
                renderOutgoingChallengeBanner(data);
                return true;

            case 'DIRECT_CHALLENGE_ACCEPTED':
                clearIncomingCountdown();
                clearOutgoingCountdown();
                $('#incoming-challenge-banner, #outgoing-challenge-banner').addClass('hidden-element').empty();
                state.activeIncomingChallenge = null;
                state.activeOutgoingChallenge = null;
                if (data.isPaid && data.matchId) {
                    clearPendingClaimLocalAndServer(data.matchId);
                }
                updateNotificationBadges();
                if (getBridge().launchDirectMatch) {
                    getBridge().launchDirectMatch(data);
                }
                return true;

            case 'DIRECT_CHALLENGE_DECLINED':
                clearOutgoingCountdown();
                state.activeOutgoingChallenge = null;
                if (data.isPaid && data.matchId) {
                    playNotifSound();
                    registerPendingClaimLocalAndServer({
                        kind: 'challenge_refund',
                        matchId: data.matchId,
                        amount: data.stake || '0',
                        label: `Challenge to ${data.toName}`,
                        reason: `${data.toName} declined your staked challenge.`,
                        status: 'claimable'
                    });
                    renderRefundPromptBanner(data.matchId, `${data.toName} declined your staked challenge.`, data.stake);
                } else {
                    $('#outgoing-challenge-banner').addClass('hidden-element').empty();
                    notifyToast(`${data.toName} declined your challenge.`, 'warn');
                }
                return true;

            case 'DIRECT_CHALLENGE_EXPIRED':
                if (state.activeIncomingChallenge && state.activeIncomingChallenge.challengeId === data.challengeId) {
                    clearIncomingCountdown();
                    $('#incoming-challenge-banner').addClass('hidden-element').empty();
                    state.activeIncomingChallenge = null;
                    updateNotificationBadges();
                }
                if (state.activeOutgoingChallenge && state.activeOutgoingChallenge.challengeId === data.challengeId) {
                    clearOutgoingCountdown();
                    state.activeOutgoingChallenge = null;
                    if (data.isPaid && data.matchId) {
                        playNotifSound();
                        registerPendingClaimLocalAndServer({
                            kind: 'challenge_refund',
                            matchId: data.matchId,
                            amount: data.stake || '0',
                            label: `Challenge to ${data.toName}`,
                            reason: `Challenge to ${data.toName} expired.`,
                            status: 'claimable'
                        });
                        renderRefundPromptBanner(data.matchId, `Challenge to ${data.toName} expired.`, data.stake);
                    } else {
                        $('#outgoing-challenge-banner').addClass('hidden-element').empty();
                        notifyToast('Direct challenge expired.', 'info');
                    }
                } else if (data.isPaid && data.matchId && data.toName) {
                    registerPendingClaimLocalAndServer({
                        kind: 'challenge_refund',
                        matchId: data.matchId,
                        amount: data.stake || '0',
                        label: `Challenge to ${data.toName}`,
                        reason: `Challenge to ${data.toName} expired.`,
                        status: 'claimable'
                    });
                }
                return true;

            case 'DM_RECEIVED': {
                const msg = data.message;
                const partnerWallet = msg.sender === state.authedWallet ? msg.recipient : msg.sender;
                const isOpenThread = state.activeTab === 'dms' &&
                    !$('#dm-chat-view').hasClass('hidden-element') &&
                    state.activeDmPartner &&
                    state.activeDmPartner.wallet === partnerWallet;

                if (isOpenThread) {
                    appendDmBubble(msg);
                    if (msg.recipient === state.authedWallet) {
                        sendSocial({ type: 'DM_MARK_READ', targetWallet: partnerWallet });
                    }
                } else if (msg.recipient === state.authedWallet) {
                    playNotifSound();
                    notifyToast(`💬 ${msg.senderName}: ${msg.body.slice(0, 60)}`, 'info');
                }
                // Incremental state update — avoids full-graph FRIENDS_SYNC storm on every message
                applyIncrementalDmUpdate(msg, partnerWallet, isOpenThread);
                return true;
            }

            case 'DM_HISTORY_DATA':
                renderDmHistory(data);
                return true;

            case 'CLUB_LIST_DATA':
                state.clubsList = data.clubs || [];
                renderClubsView();
                return true;

            case 'CLUB_DETAILS_DATA':
                state.myClub = data.club;
                renderClubsView();
                return true;

            case 'CLUB_CHAT_MESSAGE':
                if (state.myClub && state.myClub.id === data.message.clubId) {
                    state.myClub.messages = state.myClub.messages || [];
                    state.myClub.messages.push(data.message);
                    const sc = $('#club-chat-scroll');
                    if (sc.length) {
                        sc.find('.social-empty-state').remove();
                        sc.append(`<div><strong style="color:#93c5fd;">${esc(data.message.senderName)}:</strong> ${esc(data.message.body)}</div>`);
                        sc.scrollTop(sc[0].scrollHeight);
                    }
                }
                return true;

            case 'ACTIVITY_FEED_DATA':
                state.activityFeed = data.events || [];
                renderActivityFeed();
                return true;

            case 'ACTIVITY_EVENT':
                if (data.event) {
                    state.activityFeed.unshift(data.event);
                    if (state.activityFeed.length > 30) state.activityFeed.length = 30;
                    renderActivityFeed();
                }
                return true;

            case 'MATCH_ARCHIVED':
                if (data.arweaveTxId) {
                    notifyToast('📜 Match PGN archived forever on Arweave!', 'success', 4500);
                    if (state.activeProfile && !$('#player-profile-modal').hasClass('hidden-element')) {
                        sendSocial({ type: 'GET_PROFILE', wallet: state.activeProfile.wallet });
                    }
                }
                return true;

            case 'MODERATION_NOTICE':
                if (data.notice) {
                    state.moderationNotices = [
                        data.notice,
                        ...(state.moderationNotices || []).filter(n => n.id !== data.notice.id)
                    ].slice(0, 30);
                    if (typeof data.unreadModerationTotal === 'number') {
                        state.unreadModerationTotal = data.unreadModerationTotal;
                    } else {
                        state.unreadModerationTotal = state.moderationNotices.filter(n => !n.readAt).length;
                    }
                    if (data.fairPlayStatus) {
                        state.fairPlayStatus = data.fairPlayStatus;
                    }
                    playNotifSound();
                    const toastKind = data.notice.severity === 'danger'
                        ? 'error'
                        : (data.notice.severity === 'success' ? 'success' : (data.notice.severity === 'warn' ? 'warn' : 'info'));
                    notifyToast(`${data.notice.title} — Open 🛡️ Moderation Inbox for details.`, toastKind, 6500);
                    updateNotificationBadges();
                    if (!$('#moderation-inbox-modal').hasClass('hidden-element')) {
                        renderModerationInbox();
                    }
                }
                return true;

            case 'MODERATION_READ_SYNC':
                if (data.noticeId) {
                    const target = (state.moderationNotices || []).find(n => String(n.id) === String(data.noticeId));
                    if (target && !target.readAt) target.readAt = Date.now();
                } else {
                    const nowTs = Date.now();
                    (state.moderationNotices || []).forEach(n => { if (!n.readAt) n.readAt = nowTs; });
                }
                state.unreadModerationTotal = typeof data.unreadModerationTotal === 'number'
                    ? data.unreadModerationTotal
                    : (state.moderationNotices || []).filter(n => !n.readAt).length;
                updateNotificationBadges();
                if (!$('#moderation-inbox-modal').hasClass('hidden-element')) {
                    renderModerationInbox();
                }
                return true;

            case 'MODERATION_APPEAL_ACK':
                if (data.appeal) {
                    state.myActiveAppeal = data.appeal;
                    if (!$('#moderation-inbox-modal').hasClass('hidden-element')) {
                        renderModerationInbox();
                    }
                }
                return true;

            default:
                return false;
        }
    }

    // =========================================================================
    // 9. DOM EVENT BINDINGS
    // =========================================================================
    function bindDomEvents() {
        $(document).on('click', '.social-tab-btn', function () {
            switchSocialTab($(this).data('tab'));
        });

        $('#feed-subtab-activity').click(function () {
            $('#feed-subtab-activity').addClass('active');
            $('#feed-subtab-leaderboard').removeClass('active');
            $('#activity-feed-view').removeClass('hidden-element');
            $('#leaderboard-view').addClass('hidden-element');
            sendSocial({ type: 'GET_ACTIVITY_FEED' });
        });

        $('#feed-subtab-leaderboard').click(function () {
            $('#feed-subtab-leaderboard').addClass('active');
            $('#feed-subtab-activity').removeClass('active');
            $('#leaderboard-view').removeClass('hidden-element');
            $('#activity-feed-view').addClass('hidden-element');
            sendSocial({ type: 'GET_LEADERBOARD', format: $('#leaderboard-format-select').val() || 'blitz' });
        });

        $('#leaderboard-format-select').change(function () {
            sendSocial({ type: 'GET_LEADERBOARD', format: $(this).val() });
        });

        $('#search-user-input-home').on('input', function () {
            clearTimeout(state.searchTimers.home);
            const val = $(this).val();
            state.searchTimers.home = setTimeout(() => triggerFuzzySearch(val, 'home'), 250);
        }).on('keypress', function (e) {
            if (e.which === 13) triggerFuzzySearch($(this).val(), 'home');
        });
        $('#btn-search-user-home').off('click').on('click', () => triggerFuzzySearch($('#search-user-input-home').val(), 'home'));

        $('#search-user-input').on('input', function () {
            clearTimeout(state.searchTimers.arena);
            const val = $(this).val();
            state.searchTimers.arena = setTimeout(() => triggerFuzzySearch(val, 'arena'), 250);
        }).on('keypress', function (e) {
            if (e.which === 13) triggerFuzzySearch($(this).val(), 'arena');
        });
        $('#btn-search-user').off('click').on('click', () => triggerFuzzySearch($('#search-user-input').val(), 'arena'));

        $(document).on('click', function (e) {
            if (!$(e.target).closest('.global-search-wrap').length) $('#search-dropdown-home').addClass('hidden-element');
            if (!$(e.target).closest('.arena-search-wrap').length) $('#search-dropdown-arena').addClass('hidden-element');
            if (!$(e.target).closest('#btn-social-bell-home, #home-social-popover').length) $('#home-social-popover').addClass('hidden-element');
        });

        $('#btn-social-bell-home').click(function () {
            $('#home-social-popover').toggleClass('hidden-element');
            renderHomePopover();
        });

        $(document).on('click', '[data-home-open-dm]', function () {
            const w = $(this).data('home-open-dm');
            const thread = state.dmThreads.find(t => t.wallet === w);
            $('#home-social-popover').addClass('hidden-element');
            if ($('#home-view-container').is(':visible')) {
                $('.mode-btn[data-mode="2p"]').click();
            }
            openDmConversation(w, thread ? thread.username : shortWallet(w));
        });

        $(document).on('click', '[data-open-profile]', function () {
            openPlayerProfile($(this).data('open-profile'), false);
        });

        $('#opponent-name').click(function () {
            const ctx = getBridge().getContext ? getBridge().getContext() : {};
            if (ctx.opponentWallet) openPlayerProfile(ctx.opponentWallet, false);
            else if (
                ctx.opponentUsername &&
                !ctx.opponentUsername.startsWith('LitEngine') &&
                !ctx.opponentUsername.startsWith('Guest_') &&
                ctx.opponentUsername !== 'Opponent'
            ) {
                openPlayerProfile(ctx.opponentUsername, true);
            }
        });

        $('#user-name').click(function () {
            const ctx = getBridge().getContext ? getBridge().getContext() : {};
            if (ctx.wallet) openPlayerProfile(ctx.wallet, false);
        });

        $('#btn-quick-add-opponent').click(function () {
            const ctx = getBridge().getContext ? getBridge().getContext() : {};
            if (ctx.opponentWallet) {
                sendSocial({ type: 'FRIEND_REQUEST_SEND', targetWallet: ctx.opponentWallet });
            }
        });

        $('#btn-close-profile-modal').click(() => $('#player-profile-modal').addClass('hidden-element'));
        $('#player-profile-modal').click(function (e) { if (e.target === this) $(this).addClass('hidden-element'); });

        $('#btn-prof-copy-wallet').click(() => {
            if (state.activeProfile && state.activeProfile.wallet) {
                navigator.clipboard.writeText(state.activeProfile.wallet);
                notifyToast('Wallet address copied!', 'success', 2000);
            }
        });

        $('#btn-prof-save-note').click(() => {
            if (!state.activeProfile) return;
            sendSocial({
                type: 'PLAYER_NOTE_SAVE',
                targetWallet: state.activeProfile.wallet,
                note: $('#prof-note-input').val()
            });
        });

        $('#btn-prof-run-it-back').click(() => {
            if (!state.activeProfile) return;
            openDirectChallengeModal(state.activeProfile.wallet, state.activeProfile.username);
        });

        $('#btn-prof-block').click(function () {
            if (!state.activeProfile) return;
            const isBlocked = $(this).data('blocked');
            sendSocial({
                type: isBlocked ? 'USER_UNBLOCK' : 'USER_BLOCK',
                targetWallet: state.activeProfile.wallet
            });
        });

        $('#btn-prof-report').click(() => {
            if (!state.activeProfile) return;
            const reason = window.prompt(`Report ${state.activeProfile.username} — briefly describe the issue:`);
            if (reason && reason.trim()) {
                sendSocial({ type: 'USER_REPORT', targetWallet: state.activeProfile.wallet, reason: reason.trim() });
            }
        });

        $(document).on('click', '[data-analyze-game-idx]', function () {
            const idx = parseInt($(this).data('analyze-game-idx'), 10);
            const g = state.activeProfile && state.activeProfile.recentGames ? state.activeProfile.recentGames[idx] : null;
            if (g && g.pgn && getBridge().loadReplayForAnalysis) {
                $('#player-profile-modal').addClass('hidden-element');
                getBridge().loadReplayForAnalysis(g);
            }
        });

        $(document).on('click', '[data-send-freq]', function () {
            sendSocial({ type: 'FRIEND_REQUEST_SEND', targetWallet: $(this).data('send-freq') });
        });
        $(document).on('click', '[data-req-accept]', function () {
            sendSocial({ type: 'FRIEND_REQUEST_RESPOND', requestId: $(this).data('req-accept'), action: 'accept' });
        });
        $(document).on('click', '[data-req-decline]', function () {
            sendSocial({ type: 'FRIEND_REQUEST_RESPOND', requestId: $(this).data('req-decline'), action: 'decline' });
        });
        $(document).on('click', '[data-req-cancel]', function () {
            sendSocial({ type: 'FRIEND_REQUEST_RESPOND', requestId: $(this).data('req-cancel'), action: 'cancel' });
        });
        $(document).on('click', '[data-unfriend-wallet]', function () {
            sendSocial({ type: 'FRIEND_REMOVE', targetWallet: $(this).data('unfriend-wallet') });
        });
        $(document).on('click', '[data-follow-toggle]', function () {
            sendSocial({ type: 'FOLLOW_TOGGLE', targetWallet: $(this).data('follow-toggle') });
        });
        $(document).on('click', '[data-unblock-wallet]', function () {
            sendSocial({ type: 'USER_UNBLOCK', targetWallet: $(this).data('unblock-wallet') });
        });
        $(document).on('click', '[data-spectate]', function () {
            const mId = $(this).data('spectate');
            $('#player-profile-modal, #search-dropdown-home, #search-dropdown-arena').addClass('hidden-element');
            if (typeof window.spectateMatchById === 'function') window.spectateMatchById(mId);
        });

        $(document).on('click', '[data-open-dm]', function () {
            $('#player-profile-modal').addClass('hidden-element');
            if ($('#home-view-container').is(':visible')) {
                $('.mode-btn[data-mode="2p"]').click();
            }
            openDmConversation($(this).data('open-dm'), $(this).data('open-dm-name'));
        });

        $('#dm-chat-back').click(() => {
            state.activeDmPartner = null;
            $('#dm-chat-view').addClass('hidden-element');
            $('#dm-threads-view').removeClass('hidden-element');
            renderDmThreads();
        });

        $('#dm-chat-challenge-btn').click(() => {
            if (state.activeDmPartner) {
                openDirectChallengeModal(state.activeDmPartner.wallet, state.activeDmPartner.username);
            }
        });

        const sendCurrentDm = () => {
            if (!state.activeDmPartner) return;
            const body = $('#dm-chat-input').val().trim();
            if (!body) return;
            sendSocial({ type: 'DM_SEND', targetWallet: state.activeDmPartner.wallet, body });
            $('#dm-chat-input').val('');
        };
        $('#btn-dm-send').click(sendCurrentDm);
        $('#dm-chat-input').keypress(e => { if (e.which === 13) sendCurrentDm(); });

        $(document).on('click', '[data-challenge-wallet]', function () {
            openDirectChallengeModal($(this).data('challenge-wallet'), $(this).data('challenge-name'));
        });

        $('#btn-close-challenge-modal, #btn-dc-cancel').click(() => $('#direct-challenge-modal').addClass('hidden-element'));
        $('#dc-paid-toggle').change(function () {
            const paid = $(this).is(':checked');
            $('#dc-stake-wrap').toggleClass('hidden-element', !paid);
            $('#dc-side-wrap').toggleClass('hidden-element', paid);
            $('#dc-paid-label').toggleClass('active-text', paid);
        });
        $('.dc-tier-btn').click(function () {
            $('.dc-tier-btn').removeClass('selected-tier');
            $(this).addClass('selected-tier');
            $('#dc-stake-input').val($(this).data('amount'));
        });
        $('#btn-dc-send').click(submitDirectChallenge);

        $(document).on('click', '#btn-inc-ch-accept', acceptActiveIncomingChallenge);
        $(document).on('click', '#btn-inc-ch-decline', () => {
            if (!state.activeIncomingChallenge) return;
            clearIncomingCountdown();
            sendSocial({ type: 'DIRECT_CHALLENGE_RESPOND', challengeId: state.activeIncomingChallenge.challengeId, accepted: false });
            $('#incoming-challenge-banner').addClass('hidden-element').empty();
            state.activeIncomingChallenge = null;
            updateNotificationBadges();
        });

        $(document).on('click', '#btn-out-ch-cancel', async () => {
            const ch = state.activeOutgoingChallenge;
            if (!ch) return;
            clearOutgoingCountdown();
            sendSocial({ type: 'DIRECT_CHALLENGE_CANCEL', challengeId: ch.challengeId });
            if (ch.isPaid && ch.matchId) {
                await refundStakedChallenge(ch.matchId);
            } else {
                $('#outgoing-challenge-banner').addClass('hidden-element').empty();
                state.activeOutgoingChallenge = null;
            }
        });

        $(document).on('click', '#btn-dc-refund-now', function () {
            refundStakedChallenge($(this).data('refund-match'), this);
        });
        $(document).on('click', '#btn-dc-refund-dismiss', () => {
            $('#outgoing-challenge-banner').addClass('hidden-element').empty();
            notifyToast('Refund saved in your Notifications (🔔 / 💰 Unclaimed Stakes) until claimed.', 'info', 4000);
        });

        $('#btn-toggle-claims-drawer').click(() => {
            const drawer = $('#arena-claims-drawer');
            drawer.toggleClass('hidden-element');
            $('#claims-drawer-chevron').text(drawer.hasClass('hidden-element') ? '▾' : '▴');
        });

        $(document).on('click', '[data-claim-refund-match]', function () {
            refundStakedChallenge($(this).data('claim-refund-match'), this);
        });

        $(document).on('click', '[data-claim-escrow-balance]', async function () {
            if (getBridge().claimEscrowBalance) {
                const $b = $(this);
                const orig = $b.text();
                $b.prop('disabled', true).text('Claiming...');
                try {
                    await getBridge().claimEscrowBalance();
                } finally {
                    $b.prop('disabled', false).text(orig);
                }
            }
        });

        $('#btn-open-create-club').click(async () => {
            const ctx = getBridge().getContext ? getBridge().getContext() : {};
            if (!state.authedWallet) {
                if (!ctx.wallet) {
                    notifyToast('Connect your wallet to found a club.', 'warn');
                    return;
                }
                const ok = await ensureAuthenticated();
                if (!ok) return;
            }
            $('#create-club-modal').removeClass('hidden-element');
        });
        $('#btn-close-club-modal, #btn-club-create-cancel').click(() => $('#create-club-modal').addClass('hidden-element'));
        $('#btn-club-create-submit').click(() => {
            const name = $('#club-create-name').val().trim();
            const tag = $('#club-create-tag').val().trim().toUpperCase();
            const description = $('#club-create-desc').val().trim();
            sendSocial({ type: 'CLUB_CREATE', name, tag, description });
            $('#create-club-modal').addClass('hidden-element');
            $('#club-create-name, #club-create-tag, #club-create-desc').val('');
        });

        $(document).on('click', '[data-join-club]', function () {
            sendSocial({ type: 'CLUB_JOIN', clubId: $(this).data('join-club') });
        });
        $(document).on('click', '#btn-club-leave', () => sendSocial({ type: 'CLUB_LEAVE' }));
        $(document).on('click', '#btn-club-enter-arena', function () {
            const tid = $(this).data('tourney-id');
            if (tid && getBridge().openClubTournament) getBridge().openClubTournament(tid);
        });
        $(document).on('click', '#btn-club-chat-send', () => {
            const body = $('#club-chat-input').val().trim();
            if (!body) return;
            sendSocial({ type: 'CLUB_CHAT_SEND', body });
            $('#club-chat-input').val('');
        });
        $(document).on('keypress', '#club-chat-input', (e) => {
            if (e.which === 13) $('#btn-club-chat-send').click();
        });

        $('#privacy-challenges-select, #privacy-dms-select').change(() => {
            const ctx = getBridge().getContext ? getBridge().getContext() : {};
            if (!state.authedWallet && !ctx.wallet) {
                notifyToast('Connect your wallet to save privacy preferences.', 'warn');
                return;
            }
            sendSocial({
                type: 'PRIVACY_UPDATE',
                challenges: $('#privacy-challenges-select').val(),
                dms: $('#privacy-dms-select').val()
            });
        });

        $(document).on('click', '[data-siwe-signin]', async function () {
            const $btn = $(this);
            const orig = $btn.text();
            $btn.prop('disabled', true).text('Signing In...');
            const ok = await ensureAuthenticated();
            if (!ok) $btn.prop('disabled', false).text(orig);
        });

        // Moderation Inbox & Appeals UI events
        $('#btn-open-mod-inbox-arena').click(() => openModerationInbox());
        $(document).on('click', '[data-open-mod-inbox]', () => openModerationInbox());
        $('#btn-close-mod-modal').click(() => $('#moderation-inbox-modal').addClass('hidden-element'));
        $('#moderation-inbox-modal').click(function (e) {
            if (e.target === this) $(this).addClass('hidden-element');
        });

        $('#btn-mod-mark-all-read').click(() => {
            if (!state.authedWallet) return;
            sendSocial({ type: 'MODERATION_MARK_READ' });
        });

        $(document).on('click', '[data-mod-notice-id]', function () {
            const nid = String($(this).data('mod-notice-id') || '');
            if (!nid || !state.authedWallet) return;
            const rec = (state.moderationNotices || []).find(n => String(n.id) === nid);
            if (rec && !rec.readAt) {
                sendSocial({ type: 'MODERATION_MARK_READ', noticeId: nid });
            }
        });

        $(document).on('click', '#btn-mod-appeal-submit', function () {
            if (!state.authedWallet) return;
            const msg = String($('#mod-appeal-input').val() || '').trim();
            if (msg.length < 12) {
                notifyToast('Please explain your appeal in at least 12 characters.', 'warn');
                return;
            }
            $(this).prop('disabled', true).text('Submitting...');
            sendSocial({ type: 'MODERATION_APPEAL_SUBMIT', message: msg });
        });
    }

    // =========================================================================
    // 10. PUBLIC LIFECYCLE HOOKS (Called by public/app.js)
    // =========================================================================
    window.LitSocial = {
        onSocketOpen(ws) {
            state.socket = ws;
            state.nonce = null;
            state.authedWallet = null;
            state.isAuthing = false;
        },
        onWalletChanged(wallet) {
            if (!wallet) {
                if (state.authRetryTimer) {
                    clearTimeout(state.authRetryTimer);
                    state.authRetryTimer = null;
                }
                state.authedWallet = null;
                state.me = null;
                state.friends = [];
                state.following = [];
                state.incomingRequests = [];
                state.outgoingRequests = [];
                state.blocked = [];
                state.dmThreads = [];
                state.unreadDmTotal = 0;
                state.pendingClaims = [];
                state.escrowClaimableEth = null;
                state.myClub = null;
                state.moderationNotices = [];
                state.unreadModerationTotal = 0;
                state.fairPlayStatus = 'clean';
                state.myActiveAppeal = null;
                $('#moderation-inbox-modal').addClass('hidden-element');
                renderFriendsAndFollowing();
                renderRequestsAndBlocked();
                renderDmThreads();
                renderClubsView();
                updateNotificationBadges();
                return;
            }
            mergeClaims(wallet, []);
            renderFriendsAndFollowing();
            renderDmThreads();
            updateNotificationBadges();
            setTimeout(() => verifyPendingClaimsOnChain(), 600);
            // Passive silent auth ONLY (never pops up wallet on connect)
            attemptSocialAuth(false);
        },
        ensureAuthenticated,
        onDelegatedSessionReady() {
            if (!state.authedWallet) attemptSocialAuth(false);
        },
        registerPendingClaim: registerPendingClaimLocalAndServer,
        clearPendingClaim: clearPendingClaimLocalAndServer,
        setEscrowClaimableBalance(formattedEth) {
            state.escrowClaimableEth = formattedEth || null;
            updateNotificationBadges();
        },
        verifyPendingClaimsOnChain,
        onUsernameRegistered() {
            const sock = getSocket();
            state.authedWallet = null;
            state.nonce = null;
            if (sock) {
                try { sock.close(); } catch (_) {}
            } else if (typeof window.connectLobbyTelemetrySocket === 'function') {
                window.connectLobbyTelemetrySocket();
            }
        },
        handleMessage,
        openProfile: openPlayerProfile,
        openModerationInbox,
        isFriend(wallet) {
            if (!wallet) return false;
            const w = wallet.toLowerCase();
            return state.friends.some(f => f.wallet === w);
        }
    };

    $(document).ready(() => {
        bindDomEvents();
        setupPresenceTrackers();

        setTimeout(() => { if (!state.authedWallet) attemptSocialAuth(false); }, 900);
        setTimeout(() => { if (!state.authedWallet) attemptSocialAuth(false); }, 2500);
    });
})();
