# Solana Dream Engine V13 - Bitquery Meteora DAMM v2

This is the clean micro-wallet engine with Bitquery Meteora DAMM v2 discovery added.

## What changed
- Removes broken direct Meteora REST 404 spam.
- Adds Bitquery GraphQL polling for Meteora DAMM v2 trades and EvtInitializePool pool creation.
- Uses the DAMM v2 program address `cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG`.
- Converts Bitquery token signals into DexScreener pair enrichment.
- Only uses Jupiter for execution validation/buy route.

## Minimum safe config for a tiny wallet

```env
DRY_RUN=true
AUTO_TRADING_ENABLED=false
AUTOSTART=true
DEXSCREENER_ENABLED=true
BITQUERY_ENABLED=true
BITQUERY_TOKEN=your_bitquery_oauth_token
BITQUERY_LOOKBACK_MINUTES=10
BITQUERY_LIMIT=25
MAX_TRADE_SOL=0.0005
RESERVE_SOL=0.005
MAX_OPEN_POSITIONS=1
MAX_DAILY_LOSS_USD=0.40
```

## Real mode needs

```env
SERVER_WALLET_SECRET_KEY_BASE58=your_tiny_hot_wallet_key
PAYOUT_WALLET=your_clean_phantom_address
DRY_RUN=false
AUTO_TRADING_ENABLED=true
```

Do not use your main Phantom key. Use only a tiny hot wallet.
