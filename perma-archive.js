/**
 * ============================================================================
 * LITCHESS PERMANENT DECENTRALIZED PGN ARCHIVER (perma-archive.js)
 * Stores completed match PGNs permanently on Arweave via ArDrive Turbo SDK.
 * Uploads under 105 KiB are subsidized ($0 storage fee) via ArDrive Turbo.
 * ============================================================================
 */

const MAX_FREE_BYTES = 100 * 1024; // Safety margin below Turbo's 105 KiB free cap
const DEFAULT_GATEWAY = (process.env.ARWEAVE_GATEWAY || 'https://arweave.net').replace(/\/+$/, '');

let turboClient = null;
let turboInitPromise = null;
let disabledLogged = false;

function normalizeArchivePrivateKey() {
    const raw = String(process.env.ARCHIVE_PRIVATE_KEY || '').trim();
    if (!raw) return null;
    const noPrefix = raw.replace(/^0x/i, '');
    if (!/^[0-9a-fA-F]{64}$/.test(noPrefix)) {
        if (!disabledLogged) {
            console.warn('[ARCHIVE] ARCHIVE_PRIVATE_KEY is malformed (expected 64 hex chars). Permanent PGN archiving disabled.');
            disabledLogged = true;
        }
        return null;
    }
    return noPrefix;
}

async function getTurboClient() {
    if (turboClient) return turboClient;
    if (turboInitPromise) return turboInitPromise;

    const cleanKey = normalizeArchivePrivateKey();
    if (!cleanKey) {
        if (!disabledLogged) {
            console.log('[ARCHIVE] ARCHIVE_PRIVATE_KEY not set — permanent Arweave PGN archiving is standby.');
            disabledLogged = true;
        }
        return null;
    }

    turboInitPromise = (async () => {
        try {
            const sdk = await import('@ardrive/turbo-sdk');
            const { TurboFactory } = sdk;
            if (!TurboFactory || typeof TurboFactory.authenticated !== 'function') {
                throw new Error('@ardrive/turbo-sdk missing TurboFactory.authenticated');
            }

            // Primary Node.js EVM authentication path in @ardrive/turbo-sdk
            try {
                turboClient = TurboFactory.authenticated({
                    privateKey: cleanKey,
                    token: 'ethereum'
                });
            } catch (primaryErr) {
                // Fallback if SDK version requires explicit EthereumSigner instance
                if (typeof sdk.EthereumSigner === 'function') {
                    const signer = new sdk.EthereumSigner(cleanKey);
                    turboClient = TurboFactory.authenticated({ signer, token: 'ethereum' });
                } else {
                    throw primaryErr;
                }
            }

            console.log('[ARCHIVE] ArDrive Turbo permanent PGN archiver initialized (Ethereum key, $0 free tier < 105 KiB).');
            return turboClient;
        } catch (err) {
            if (!disabledLogged) {
                console.warn('[ARCHIVE] Permanent archiving unavailable (' + err.message + '). Run: npm install @ardrive/turbo-sdk');
                disabledLogged = true;
            }
            return null;
        } finally {
            turboInitPromise = null;
        }
    })();

    return turboInitPromise;
}

function shouldArchiveMatch(matchRecord) {
    if (!matchRecord || !matchRecord.matchId) return false;
    if (!matchRecord.pgn || !String(matchRecord.pgn).trim()) return false;
    if (Number(matchRecord.moveCount || 0) < 2) return false;

    const mode = String(process.env.ARCHIVE_MODE || 'all').trim().toLowerCase();
    if (mode === 'off' || mode === 'disabled' || mode === 'none') return false;
    if (mode === 'staked' || mode === 'paid') return !!matchRecord.isPaid;
    return true;
}

/**
 * Permanently archives a completed LitChess match record + PGN on Arweave.
 * Never throws; returns { txId, url } on success or null if skipped/failed.
 */
async function archiveMatchPermanently(matchRecord) {
    try {
        if (!shouldArchiveMatch(matchRecord)) return null;

        const turbo = await getTurboClient();
        if (!turbo) return null;

        const documentPayload = {
            protocol: 'LitChess',
            version: '1.0',
            network: 'LitVM-LiteForge',
            matchId: String(matchRecord.matchId),
            white: {
                wallet: matchRecord.white || null,
                username: matchRecord.whiteName || 'White'
            },
            black: {
                wallet: matchRecord.black || null,
                username: matchRecord.blackName || 'Black'
            },
            result: {
                winnerWallet: matchRecord.winner || null,
                winnerColor: matchRecord.winnerColor || null,
                reason: matchRecord.reason || 'completed'
            },
            format: {
                timeControl: matchRecord.timeControl || 'blitz',
                isStaked: !!matchRecord.isPaid,
                wagerZkLtc: Number(matchRecord.wagerEth || 0)
            },
            moveCount: Number(matchRecord.moveCount || 0),
            pgn: String(matchRecord.pgn),
            settledAt: matchRecord.timestamp || Date.now(),
            archivedAt: Date.now()
        };

        const serialized = JSON.stringify(documentPayload, null, 2);
        const byteSize = Buffer.byteLength(serialized, 'utf8');
        if (byteSize > MAX_FREE_BYTES) {
            console.warn(`[ARCHIVE] Match ${matchRecord.matchId} payload (${byteSize} bytes) exceeds 100 KiB free guardrail — skipped.`);
            return null;
        }

        const tags = [
            { name: 'Content-Type', value: 'application/json' },
            { name: 'App-Name', value: 'LitChess' },
            { name: 'App-Version', value: '1.0' },
            { name: 'Protocol-Network', value: 'LitVM-LiteForge' },
            { name: 'Match-Id', value: String(matchRecord.matchId) },
            { name: 'White-Wallet', value: String(matchRecord.white || 'guest') },
            { name: 'Black-Wallet', value: String(matchRecord.black || 'guest') },
            { name: 'Time-Control', value: String(matchRecord.timeControl || 'blitz') },
            { name: 'Staked', value: String(!!matchRecord.isPaid) },
            { name: 'Result-Reason', value: String(matchRecord.reason || 'completed') }
        ];

        const result = await turbo.upload({
            data: Buffer.from(serialized, 'utf8'),
            dataItemOpts: { tags }
        });

        const txId = result && result.id ? String(result.id) : null;
        if (!txId) return null;

        const url = `${DEFAULT_GATEWAY}/${txId}`;
        console.log(`[ARCHIVE] Match ${matchRecord.matchId} (${byteSize} B) stored permanently → ${url}`);
        return { txId, url };
    } catch (err) {
        console.warn(`[ARCHIVE] Permanent upload skipped for ${matchRecord?.matchId || 'unknown'}:`, err.message);
        return null;
    }
}

module.exports = {
    archiveMatchPermanently,
    shouldArchiveMatch
};
