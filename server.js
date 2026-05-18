import express from 'express';
import cookieParser from 'cookie-parser';
import crypto from 'crypto';
import bs58 from 'bs58';
import {
  Connection,
  Keypair,
  PublicKey,
  VersionedTransaction,
  SystemProgram,
  Transaction,
  LAMPORTS_PER_SOL,
  sendAndConfirmTransaction
} from '@solana/web3.js';

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());
app.use(express.static('public'));

const env = (k, d='') => process.env[k] ?? d;
const bool = (k, d=false) => String(env(k, d ? 'true' : 'false')).toLowerCase() === 'true';
const num = (k, d) => Number(env(k, d));
const list = (k) => env(k,'').split(',').map(s=>s.trim()).filter(Boolean);

const cfg = {
  password: env('APP_PASSWORD','Flowwwww1234'),
  sessionSecret: env('SESSION_SECRET','local_dev_secret'),
  dryRun: bool('DRY_RUN', true),
  autoTrading: bool('AUTO_TRADING_ENABLED', false),
  autostart: bool('AUTOSTART', true),
  rpcUrl: env('SOLANA_RPC_URL','https://api.mainnet-beta.solana.com'),
  jupQuote: env('JUPITER_QUOTE_URL','https://quote-api.jup.ag/v6/quote'),
  jupSwap: env('JUPITER_SWAP_URL','https://quote-api.jup.ag/v6/swap'),
  jupKey: env('JUPITER_API_KEY',''),
  telegramToken: env('TELEGRAM_BOT_TOKEN',''),
  telegramChat: env('TELEGRAM_CHAT_ID',''),
  payoutWallet: env('PAYOUT_WALLET',''),
  dex: bool('DEXSCREENER_ENABLED', true),
  loopSec: num('DISCOVERY_LOOP_SECONDS',45),
  terms: list('DISCOVERY_TERMS').length ? list('DISCOVERY_TERMS') : ['pump','solana','raydium','meteora','pumpswap'],
  watchPairs: list('WATCH_PAIRS'),
  watchWallets: list('WATCH_WALLETS'),
  walletWatch: bool('WALLET_WATCH_ENABLED', false),
  watchPollSec: num('WATCH_POLL_SECONDS',60),
  rpcBackoffMs: num('RPC_BACKOFF_MS',120000),
  maxTradeSol: num('MAX_TRADE_SOL',0.0008),
  reserveSol: num('RESERVE_SOL',0.005),
  maxOpen: num('MAX_OPEN_POSITIONS',1),
  maxDailyLossUsd: num('MAX_DAILY_LOSS_USD',0.5),
  minScore: num('MIN_SCORE_TO_TRADE',78),
  minLiq: num('MIN_LIQUIDITY_USD',2000),
  minVol5: num('MIN_VOLUME_5M_USD',500),
  minBuySell: num('MIN_BUY_SELL_RATIO_5M',1.0),
  maxMcap: num('MAX_MARKETCAP_USD',2500000),
  maxAgeMin: num('MAX_TOKEN_AGE_MINUTES',90),
  maxImpact: num('MAX_PRICE_IMPACT_PCT',15),
  slippageBps: num('SLIPPAGE_BPS',500),
  takeProfitPct: num('TAKE_PROFIT_PCT',25),
  stopLossPct: num('STOP_LOSS_PCT',12),
  timeoutMin: num('TIMEOUT_SELL_MINUTES',8),
  bitquery: bool('BITQUERY_ENABLED', false),
  bitqueryToken: env('BITQUERY_TOKEN',''),
  bitqueryEndpoint: env('BITQUERY_ENDPOINT','https://streaming.bitquery.io/graphql'),
  bitqueryLookbackMin: num('BITQUERY_LOOKBACK_MINUTES', 10),
  bitqueryLimit: num('BITQUERY_LIMIT', 25)
};

const SOL = 'So11111111111111111111111111111111111111112';
const connection = new Connection(cfg.rpcUrl, 'confirmed');
let hotWallet = null;
try {
  const raw = env('SERVER_WALLET_SECRET_KEY_BASE58','');
  if (raw) hotWallet = Keypair.fromSecretKey(bs58.decode(raw));
} catch(e) { console.error('Bad SERVER_WALLET_SECRET_KEY_BASE58:', e.message); }

const state = {
  startedAt: new Date().toISOString(), running:false, panic:false,
  loops:{scan:false, wallet:false}, lastScan:null,
  alerts:[], candidates:[], events:[], trades:[], positions:[],
  seenSigs:{}, rpcBlockedUntil:0, daily:{day:new Date().toISOString().slice(0,10), lossUsd:0},
  scanTimer:null, walletTimer:null
};
function safeState(){ const {scanTimer,walletTimer,...rest}=state; return rest; }
function authToken(){ return crypto.createHmac('sha256', cfg.sessionSecret).update(cfg.password).digest('hex'); }
function requireAuth(req,res,next){ if(req.cookies.sde_session===authToken()) return next(); return res.status(401).json({ok:false,error:'LOGIN_REQUIRED'}); }
function addAlert(icon,title,msg){ const a={t:new Date().toISOString(),icon,title,msg:String(msg).slice(0,500)}; state.alerts.unshift(a); state.alerts=state.alerts.slice(0,80); sendTelegram(`${icon} ${title}\n${msg}`).catch(()=>{}); }
async function sendTelegram(text){ if(!cfg.telegramToken || !cfg.telegramChat) return; await fetch(`https://api.telegram.org/bot${cfg.telegramToken}/sendMessage`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({chat_id:cfg.telegramChat,text})}).catch(()=>{}); }
async function fetchJson(url, opts={}){ const r=await fetch(url, opts); const text=await r.text(); if(!r.ok) throw new Error(`${r.status} ${r.statusText}: ${text.slice(0,250)}`); try{return JSON.parse(text)}catch{return {raw:text}} }
function pairAgeMin(p){ return p.pairCreatedAt ? (Date.now()-p.pairCreatedAt)/60000 : 999999; }
function buySell(p){ const b=p.txns?.m5?.buys||0, s=p.txns?.m5?.sells||0; return s===0 ? (b>0 ? b : 0) : b/s; }
function scorePair(p, source='dex'){
  const liq=p.liquidity?.usd||0, vol5=p.volume?.m5||0, pc5=p.priceChange?.m5||0, age=pairAgeMin(p), bs=buySell(p), mcap=p.marketCap||p.fdv||0;
  let score=0;
  if(age<=10) score+=28; else if(age<=30) score+=22; else if(age<=90) score+=12;
  if(liq>=cfg.minLiq) score+=16; if(liq>=10000) score+=8;
  if(vol5>=cfg.minVol5) score+=16; if(vol5>=5000) score+=8;
  if(bs>=cfg.minBuySell) score+=12; if(bs>=1.3) score+=6;
  if(pc5>0) score+=10; if(pc5>10) score+=6;
  if(mcap>0 && mcap<=cfg.maxMcap) score+=12; else score-=12;
  if(source==='watchPair') score+=8;
  return Math.max(0, Math.min(100, Math.round(score)));
}

function isStableOrSol(m){ return !m || [SOL,'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v','Es9vMFrzaCERmJfrF4H2FYD4KCo3kYtdVBe5PUUydzSW'].includes(m); }
async function bitqueryGraphQL(query, variables={}){
  if(!cfg.bitquery || !cfg.bitqueryToken) return null;
  const r = await fetch(cfg.bitqueryEndpoint, {
    method:'POST',
    headers:{'content-type':'application/json','Authorization':`Bearer ${cfg.bitqueryToken}`},
    body:JSON.stringify({query, variables})
  });
  const text=await r.text();
  if(!r.ok) throw new Error(`Bitquery ${r.status}: ${text.slice(0,250)}`);
  const j=JSON.parse(text);
  if(j.errors?.length) throw new Error('Bitquery errors: '+j.errors.map(e=>e.message).join(' | ').slice(0,250));
  return j.data;
}
async function bitqueryMeteoraSignals(){
  if(!cfg.bitquery || !cfg.bitqueryToken) return [];
  const since = new Date(Date.now()-cfg.bitqueryLookbackMin*60000).toISOString();
  const program = 'cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG';
  const signals=[];
  const tradesQuery = `query MeteoraDammTrades($since: DateTime, $program: String, $limit: Int) {
    Solana {
      DEXTrades(
        limit: {count: $limit}
        orderBy: {descending: Block_Time}
        where: {Block: {Time: {since: $since}}, Transaction: {Result: {Success: true}}, Trade: {Dex: {ProgramAddress: {is: $program}}}}
      ) {
        Block { Time }
        Transaction { Signature }
        Trade {
          Buy { Amount Currency { Name Symbol MintAddress Decimals } Account { Address } Price }
          Sell { Amount Currency { Name Symbol MintAddress Decimals } Account { Address } Price }
          Dex { ProtocolName ProgramAddress }
        }
      }
    }
  }`;
  try{
    const d=await bitqueryGraphQL(tradesQuery,{since,program,limit:cfg.bitqueryLimit});
    for(const tr of (d?.Solana?.DEXTrades||[])){
      const b=tr.Trade?.Buy?.Currency?.MintAddress, s=tr.Trade?.Sell?.Currency?.MintAddress;
      const mint=!isStableOrSol(b)?b:(!isStableOrSol(s)?s:null);
      if(mint) signals.push({source:'bitqueryDammTrade', mint, signature:tr.Transaction?.Signature, time:tr.Block?.Time, raw:tr});
    }
  }catch(e){ addAlert('⚠️','Bitquery DAMM trade error',e.message); }
  const poolsQuery = `query MeteoraDammPools($since: DateTime, $program: String, $limit: Int) {
    Solana {
      Instructions(
        limit: {count: $limit}
        orderBy: {descending: Block_Time}
        where: {Block: {Time: {since: $since}}, Transaction: {Result: {Success: true}}, Instruction: {Program: {Method: {is: "EvtInitializePool"}, Address: {is: $program}}}}
      ) {
        Block { Time }
        Transaction { Signature Signer }
        Instruction { Accounts { Address Token { Mint Owner ProgramId } } Program { Method Address AccountNames } }
      }
    }
  }`;
  try{
    const d=await bitqueryGraphQL(poolsQuery,{since,program,limit:cfg.bitqueryLimit});
    for(const ins of (d?.Solana?.Instructions||[])){
      const mints=[...new Set((ins.Instruction?.Accounts||[]).map(a=>a.Token?.Mint).filter(m=>m && !isStableOrSol(m)))];
      for(const mint of mints) signals.push({source:'bitqueryDammPool', mint, signature:ins.Transaction?.Signature, time:ins.Block?.Time, raw:ins});
    }
  }catch(e){ addAlert('⚠️','Bitquery DAMM pool error',e.message); }
  const seen=new Set();
  return signals.filter(x=>x.mint && !seen.has(x.mint) && seen.add(x.mint)).slice(0, cfg.bitqueryLimit);
}
async function pairsFromTokenMint(mint, source){
  try{
    const pairs=await fetchJson(`https://api.dexscreener.com/token-pairs/v1/solana/${mint}`);
    return (Array.isArray(pairs)?pairs:[]).slice(0,3).map(p=>normalizePair(p, source));
  }catch(e){ return []; }
}

function normalizePair(p, source='dex'){
  const c={
    id:`${source}:${p.pairAddress}`,
    source, chain:p.chainId, dexId:p.dexId,
    pairAddress:p.pairAddress, baseMint:p.baseToken?.address, symbol:p.baseToken?.symbol, name:p.baseToken?.name,
    url:p.url, fdv:p.fdv||0, mcap:p.marketCap||p.fdv||0, liq:p.liquidity?.usd||0, vol5:p.volume?.m5||0,
    pc5:p.priceChange?.m5||0, ageMin:pairAgeMin(p), buySell:buySell(p), raw:p
  };
  c.score=scorePair(p, source); c.reasons=[];
  if(c.chain!=='solana') c.reasons.push('not solana');
  if(!c.baseMint || c.baseMint===SOL) c.reasons.push('bad base mint');
  if(c.liq<cfg.minLiq) c.reasons.push('low liquidity');
  if(c.vol5<cfg.minVol5) c.reasons.push('low 5m volume');
  if(c.buySell<cfg.minBuySell) c.reasons.push('weak buy/sell');
  if(c.ageMin>cfg.maxAgeMin) c.reasons.push('too old');
  if(c.mcap>cfg.maxMcap) c.reasons.push('mcap too high');
  if(c.score<cfg.minScore) c.reasons.push('low score');
  c.accepted=c.reasons.length===0; c.decision=c.accepted?'CANDIDATE':'REJECTED';
  return c;
}
async function dexSearch(){
  const out=[];
  for(const term of cfg.terms.slice(0,8)){
    try{ const j=await fetchJson(`https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(term)}`); for(const p of (j.pairs||[]).filter(x=>x.chainId==='solana').slice(0,12)) out.push(normalizePair(p,'dexSearch')); }
    catch(e){ addAlert('⚠️','Dex search error',`${term}: ${e.message}`); }
  }
  try{
    const profiles=await fetchJson('https://api.dexscreener.com/token-profiles/latest/v1');
    const solProfiles=(Array.isArray(profiles)?profiles:[]).filter(x=>x.chainId==='solana'&&x.tokenAddress).slice(0,12);
    for(const pr of solProfiles){
      try{ const pairs=await fetchJson(`https://api.dexscreener.com/token-pairs/v1/solana/${pr.tokenAddress}`); for(const p of (Array.isArray(pairs)?pairs:[]).slice(0,2)) out.push(normalizePair(p,'dexProfile')); }
      catch{}
    }
  } catch(e){ /* profiles endpoint can fail; don't spam */ }
  for(const pair of cfg.watchPairs){
    try{ const j=await fetchJson(`https://api.dexscreener.com/latest/dex/pairs/solana/${pair}`); for(const p of (j.pairs||[])) out.push(normalizePair(p,'watchPair')); }
    catch(e){ addAlert('⚠️','Watch pair error',`${pair}: ${e.message}`); }
  }
  if(cfg.bitquery && cfg.bitqueryToken){
    const sigs = await bitqueryMeteoraSignals();
    if(sigs.length) addAlert('🧲','Bitquery Meteora signals',`${sigs.length} DAMM v2 token signal(s)`);
    for(const sig of sigs){
      const pairs = await pairsFromTokenMint(sig.mint, sig.source);
      for(const c of pairs){ c.bitquery = {source:sig.source, signature:sig.signature, time:sig.time}; c.score=Math.min(100,c.score+10); if(c.score>=cfg.minScore) c.reasons=c.reasons.filter(r=>r!=='low score'); c.accepted=c.reasons.length===0; c.decision=c.accepted?'CANDIDATE':'REJECTED'; out.push(c); }
    }
  }
  const map=new Map();
  for(const c of out) if(c.pairAddress && (!map.has(c.pairAddress) || c.score>map.get(c.pairAddress).score)) map.set(c.pairAddress,c);
  return [...map.values()].sort((a,b)=>b.score-a.score).slice(0,50);
}
async function getHotBalance(){ if(!hotWallet) return null; return await connection.getBalance(hotWallet.publicKey)/LAMPORTS_PER_SOL; }
async function jupQuote(outputMint, solAmount){
  const amount=Math.floor(solAmount*LAMPORTS_PER_SOL);
  const url=new URL(cfg.jupQuote); url.searchParams.set('inputMint',SOL); url.searchParams.set('outputMint',outputMint); url.searchParams.set('amount',String(amount)); url.searchParams.set('slippageBps',String(cfg.slippageBps));
  const headers={}; if(cfg.jupKey) headers['x-api-key']=cfg.jupKey;
  return await fetchJson(url.toString(),{headers});
}
async function executeBuy(c){
  if(state.panic) return {ok:false, reason:'panic'};
  if(cfg.dryRun) return {ok:true, dryRun:true, reason:'dry run', candidate:c.symbol};
  if(!cfg.autoTrading) return {ok:false, reason:'AUTO_TRADING_ENABLED=false'};
  if(!hotWallet) return {ok:false, reason:'missing hot wallet'};
  if(state.positions.length>=cfg.maxOpen) return {ok:false, reason:'max open positions'};
  const bal=await getHotBalance(); if(bal===null || bal-cfg.reserveSol<cfg.maxTradeSol) return {ok:false, reason:`insufficient balance/reserve bal=${bal}`};
  const quote=await jupQuote(c.baseMint,cfg.maxTradeSol);
  const impact=Number(quote.priceImpactPct||0)*100;
  if(impact>cfg.maxImpact) return {ok:false, reason:`price impact ${impact.toFixed(2)}%`};
  const headers={'content-type':'application/json'}; if(cfg.jupKey) headers['x-api-key']=cfg.jupKey;
  const sw=await fetchJson(cfg.jupSwap,{method:'POST',headers,body:JSON.stringify({quoteResponse:quote,userPublicKey:hotWallet.publicKey.toBase58(),wrapAndUnwrapSol:true,dynamicComputeUnitLimit:true,prioritizationFeeLamports:'auto'})});
  if(!sw.swapTransaction) throw new Error('Jupiter did not return swapTransaction');
  const tx=VersionedTransaction.deserialize(Buffer.from(sw.swapTransaction,'base64'));
  tx.sign([hotWallet]);
  const sig=await connection.sendRawTransaction(tx.serialize(),{skipPreflight:false,maxRetries:2});
  state.positions.push({t:new Date().toISOString(), symbol:c.symbol, mint:c.baseMint, pair:c.pairAddress, entrySol:cfg.maxTradeSol, sig, url:c.url});
  state.trades.unshift({t:new Date().toISOString(), action:'BUY', symbol:c.symbol, mint:c.baseMint, sol:cfg.maxTradeSol, sig});
  addAlert('✅','REAL BUY SENT',`${c.symbol} ${cfg.maxTradeSol} SOL\n${sig}`);
  return {ok:true, sig};
}
async function scanOnce(){
  state.lastScan=new Date().toISOString();
  const candidates=cfg.dex ? await dexSearch() : [];
  state.candidates=candidates;
  const top=candidates[0];
  if(top) addAlert(top.accepted?'🧠':'🔎','Scan result',`Top ${top.symbol} score=${top.score} ${top.accepted?'CANDIDATE':'rejected: '+top.reasons.join(', ')}`);
  const candidate=candidates.find(c=>c.accepted);
  if(candidate){
    if(cfg.autoTrading) {
      const r=await executeBuy(candidate).catch(e=>({ok:false,reason:e.message}));
      if(!r.ok) addAlert('⚠️','Trade skipped',`${candidate.symbol}: ${r.reason}`);
      else if(r.dryRun) addAlert('🧪','Dry-run buy',`${candidate.symbol}: would buy ${cfg.maxTradeSol} SOL`);
    } else addAlert('⚠️','Auto off','Candidate found, AUTO_TRADING_ENABLED=false');
  }
  return {ok:true, top, candidate, count:candidates.length};
}
async function walletPoll(){
  if(!cfg.walletWatch || !cfg.watchWallets.length) return {ok:true, skipped:'wallet watch disabled'};
  if(Date.now()<state.rpcBlockedUntil) return {ok:false, skipped:'rpc backoff active'};
  const events=[];
  for(const w of cfg.watchWallets){
    try{
      const pub=new PublicKey(w); const sigs=await connection.getSignaturesForAddress(pub,{limit:8});
      if(!state.seenSigs[w]){ state.seenSigs[w]=sigs[0]?.signature||null; continue; }
      const fresh=[]; for(const s of sigs){ if(s.signature===state.seenSigs[w]) break; fresh.push(s); }
      if(sigs[0]) state.seenSigs[w]=sigs[0].signature;
      for(const s of fresh.reverse()) events.push({t:new Date().toISOString(), wallet:w, sig:s.signature, slot:s.slot, url:`https://solscan.io/tx/${s.signature}`});
    }catch(e){
      if(String(e.message).includes('429')) state.rpcBlockedUntil=Date.now()+cfg.rpcBackoffMs;
      addAlert('⚠️','Wallet poll error',`${w}: ${e.message}`);
    }
  }
  if(events.length){ state.events.unshift(...events); state.events=state.events.slice(0,60); addAlert('👁️','Wallet activity',`${events.length} new tx(s)`); }
  return {ok:true, events};
}
function startLoops(){
  if(state.running) return;
  state.running=true; state.scanTimer=setInterval(()=>scanOnce().catch(e=>addAlert('⚠️','Scan error',e.message)), Math.max(15,cfg.loopSec)*1000); state.loops.scan=true;
  state.walletTimer=setInterval(()=>walletPoll().catch(e=>addAlert('⚠️','Wallet loop error',e.message)), Math.max(30,cfg.watchPollSec)*1000); state.loops.wallet=true;
  scanOnce().catch(e=>addAlert('⚠️','Initial scan error',e.message)); walletPoll().catch(()=>{}); addAlert('🟢','V13 Bitquery Meteora started',`dry=${cfg.dryRun} auto=${cfg.autoTrading} hotWallet=${!!hotWallet}`);
}
function stopLoops(){ clearInterval(state.scanTimer); clearInterval(state.walletTimer); state.scanTimer=null; state.walletTimer=null; state.running=false; state.loops.scan=false; state.loops.wallet=false; addAlert('⏸️','Engine stopped','loops stopped'); }

app.post('/api/login',(req,res)=>{ if(req.body?.password===cfg.password){ res.cookie('sde_session',authToken(),{httpOnly:true,sameSite:'lax'}); return res.json({ok:true}); } res.status(401).json({ok:false,error:'bad password'}); });
app.post('/api/logout',requireAuth,(req,res)=>{ res.clearCookie('sde_session'); res.json({ok:true}); });
app.get('/api/status',requireAuth,async(req,res)=>res.json({ok:true,cfg:{dryRun:cfg.dryRun,autoTrading:cfg.autoTrading,panic:state.panic,maxTradeSol:cfg.maxTradeSol,reserveSol:cfg.reserveSol,maxOpen:cfg.maxOpen,minScore:cfg.minScore,dex:cfg.dex,walletWatch:cfg.walletWatch,watchWallets:cfg.watchWallets.length,bitquery:cfg.bitquery,bitqueryTokenLoaded:!!cfg.bitqueryToken,rpc:cfg.rpcUrl,payoutWallet:cfg.payoutWallet||null,hotWallet:hotWallet?.publicKey.toBase58()||null,hotBalanceSol:await getHotBalance().catch(()=>null)},state:safeState()}));
app.post('/api/start',requireAuth,(req,res)=>{ startLoops(); res.json({ok:true}); });
app.post('/api/stop',requireAuth,(req,res)=>{ stopLoops(); res.json({ok:true}); });
app.post('/api/panic',requireAuth,(req,res)=>{ state.panic=true; stopLoops(); res.json({ok:true,panic:true}); });
app.post('/api/resume',requireAuth,(req,res)=>{ state.panic=false; startLoops(); res.json({ok:true,panic:false}); });
app.post('/api/scan',requireAuth,async(req,res)=>res.json(await scanOnce().catch(e=>({ok:false,error:e.message}))));
app.post('/api/poll-wallets',requireAuth,async(req,res)=>res.json(await walletPoll().catch(e=>({ok:false,error:e.message}))));
app.post('/api/buy',requireAuth,async(req,res)=>{ const c=state.candidates.find(x=>x.id===req.body.id || x.pairAddress===req.body.pairAddress); if(!c) return res.status(404).json({ok:false,error:'candidate not found'}); res.json(await executeBuy(c).catch(e=>({ok:false,error:e.message}))); });
app.post('/api/payout',requireAuth,async(req,res)=>{
  try{ if(cfg.dryRun) return res.json({ok:true,dryRun:true,msg:'would payout above reserve'}); if(!hotWallet) return res.status(400).json({ok:false,error:'missing hot wallet'}); if(!cfg.payoutWallet) return res.status(400).json({ok:false,error:'missing PAYOUT_WALLET'}); const balLamports=await connection.getBalance(hotWallet.publicKey); const reserve=Math.ceil(cfg.reserveSol*LAMPORTS_PER_SOL); const amount=balLamports-reserve; if(amount<=5000) return res.status(400).json({ok:false,error:'nothing above reserve'}); const tx=new Transaction().add(SystemProgram.transfer({fromPubkey:hotWallet.publicKey,toPubkey:new PublicKey(cfg.payoutWallet),lamports:amount})); const sig=await sendAndConfirmTransaction(connection,tx,[hotWallet]); addAlert('💸','Payout sent',`${amount/LAMPORTS_PER_SOL} SOL ${sig}`); res.json({ok:true,sig,amountSol:amount/LAMPORTS_PER_SOL}); }catch(e){ res.status(500).json({ok:false,error:e.message}); }
});

app.get('/health',(req,res)=>res.json({ok:true,app:'SDE V13 Bitquery Meteora'}));
const port=process.env.PORT||8080; app.listen(port,()=>console.log(`Solana Dream Engine V13 Bitquery Meteora running on :${port}`)); if(cfg.autostart) setTimeout(startLoops,500);
