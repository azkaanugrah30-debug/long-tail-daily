/* Long Tail Daily — Solana market recap generator.
   Static site, no backend. All data comes from the CoinGecko API.
   Without a key it uses the public API (api.coingecko.com, no key required).
   With a saved key it uses the Pro API (pro-api.coingecko.com) with the
   x-cg-pro-api-key header — higher limits plus the Pro-only top gainers
   and losers endpoint. A committed data.json snapshot (produced by
   scripts/fetch-snapshot.py from the Pro API, refreshed ~every 10 min)
   is rendered first when fresh; live fetching then refreshes it in the
   background, so visitors without a key still see fresh data.
   Endpoints used:
   - /onchain/networks/solana/trending_pools  (movers, volume, tokenized stocks)
   - /onchain/networks/solana/new_pools       (notable new pools)
   - /simple/price?ids=solana,bitcoin         (SOL / BTC price + 24h change)
   - /coins/markets?vs_currency=usd&per_page=50 (large-cap movers, sorted client-side)
   - /coins/top_gainers_losers                (Pro key only: top gainers/losers across all coins)
*/
(function () {
  'use strict';

  var API_PUBLIC = 'https://api.coingecko.com/api/v3';
  var API_PRO = 'https://pro-api.coingecko.com/api/v3';
  var CACHE_KEY = 'ltd_cache_v1';
  var CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
  var KEY_STORE = 'ltd_cg_key';
  var NEW_POOL_MIN_VOL_USD = 1000;

  var STABLES = new Set(['usdt', 'usdc', 'dai', 'usde', 'fdusd', 'tusd', 'usd1', 'pyusd', 'usds', 'wbtc', 'steth', 'weeth', 'usdt0']);
  // xStocks-style tokenized equities (symbol ends in "x") + known RWA tickers.
  var RWA_TICKERS = new Set(['TTWO', 'AAPL', 'NVDA', 'TSLA', 'MSFT', 'AMZN', 'GOOGL', 'GOOG', 'META', 'AMD', 'NFLX', 'SPY', 'QQQ', 'GLD', 'MSTR', 'COIN', 'HOOD', 'PLTR']);

  /* ---------- helpers ---------- */
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function num(v) { var n = parseFloat(v); return isNaN(n) ? 0 : n; }
  function fmtUsd(n) {
    n = num(n);
    if (n === 0) return '$0';
    if (n >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (n >= 1e6) return '$' + (n / 1e6).toFixed(2) + 'M';
    if (n >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
    if (n >= 1) return '$' + n.toLocaleString('en-US', { maximumFractionDigits: 2 });
    return '$' + n.toPrecision(3);
  }
  function fmtPrice(n) {
    n = num(n);
    if (n === 0) return '—';
    if (n >= 1000) return '$' + n.toLocaleString('en-US', { maximumFractionDigits: 2 });
    if (n >= 1) return '$' + n.toFixed(2);
    if (n >= 0.01) return '$' + n.toFixed(4);
    return '$' + n.toPrecision(3);
  }
  function fmtPct(n) {
    if (n == null || isNaN(n)) return '—';
    return (n >= 0 ? '+' : '') + num(n).toFixed(2) + '%';
  }
  function fmtInt(n) { return Math.round(num(n)).toLocaleString('en-US'); }
  function fmtAge(iso) {
    var t = Date.parse(iso);
    if (isNaN(t)) return '—';
    var m = Math.max(0, Math.floor((Date.now() - t) / 60000));
    if (m < 1) return 'just now';
    if (m < 60) return m + 'm ago';
    var h = m / 60;
    if (h < 24) return h.toFixed(1).replace(/\.0$/, '') + 'h ago';
    return Math.floor(h / 24) + 'd ago';
  }
  function fmtClock(ts) {
    return new Date(ts).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  }
  function dexLabel(id) {
    if (!id) return '—';
    return id.replace(/-/g, ' ').replace(/\b\w/g, function (c) { return c.toUpperCase(); });
  }
  function poolParts(name) {
    var p = String(name || '').split(' / ');
    return { base: p[0] || name || '—', quote: p[1] || '' };
  }
  function solscanPool(pool) {
    var a = pool && pool.attributes && pool.attributes.address;
    return a ? 'https://solscan.io/account/' + a : 'https://solscan.io/';
  }
  function isTokenizedStock(name) {
    var parts = poolParts(name);
    var syms = [parts.base, parts.quote];
    for (var i = 0; i < syms.length; i++) {
      var s = (syms[i] || '').trim();
      if (/^[A-Z]{2,5}x$/.test(s)) return true;          // NVDAx, AAPLx, …
      if (RWA_TICKERS.has(s.toUpperCase())) return true; // TTWO, …
    }
    return false;
  }

  /* ---------- dates ---------- */
  function renderDates() {
    var now = new Date();
    var wib = now.toLocaleDateString('en-US', { timeZone: 'Asia/Jakarta', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
    var utc = now.toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
    $('recapDate').textContent = 'Recap for ' + wib + ' (WIB) · ' + utc + ' (UTC)';
  }

  /* ---------- API ---------- */
  function getKey() {
    try { return localStorage.getItem(KEY_STORE) || ''; } catch (e) { return ''; }
  }
  // Transient CoinGecko errors (401/429 on the flaky no-key tier) are retried
  // up to 2 extra times with backoff before the request is given up on.
  function sleep(ms) { return new Promise(function (res) { setTimeout(res, ms); }); }
  function apiFetch(path, allowKey) {
    var key = allowKey && getKey();
    var headers = { 'Accept': 'application/json' };
    if (key) headers['x-cg-pro-api-key'] = key;
    var publicHeaders = { 'Accept': 'application/json' };
    var fellBack = false; // true once a rejected Pro key switched us to the public API
    function attempt(n) {
      var usePro = key && !fellBack;
      return fetch((usePro ? API_PRO : API_PUBLIC) + path, { headers: usePro ? headers : publicHeaders }).then(function (r) {
        if (r.ok) return r.json();
        // If our Pro key is rejected, fall back once to the public API without it.
        if (r.status === 401 && key && !fellBack) {
          fellBack = true;
          return attempt(n);
        }
        if ((r.status === 401 || r.status === 429) && n < 2) {
          return sleep(n === 0 ? 1200 : 2400).then(function () { return attempt(n + 1); });
        }
        throw new Error('CoinGecko API error ' + r.status + ' for ' + path);
      });
    }
    return attempt(0);
  }
  function readCache() {
    try {
      var raw = localStorage.getItem(CACHE_KEY);
      if (!raw) return null;
      var c = JSON.parse(raw);
      if (!c || !c.ts || !c.payload) return null;
      return c;
    } catch (e) { return null; }
  }
  function writeCache(payload) {
    try { localStorage.setItem(CACHE_KEY, JSON.stringify({ ts: Date.now(), payload: payload })); } catch (e) { /* storage full/blocked */ }
  }

  // Each endpoint is guarded: one failing request no longer kills the whole
  // page — it resolves to a safe fallback and its name is recorded in
  // data.failed so the status line can say what is missing.
  function fetchAll() {
    var failed = [];
    function guard(name, fallback, p) {
      return p.catch(function () { failed.push(name); return fallback; });
    }
    var requests = [
      guard('trending pools', [], apiFetch('/onchain/networks/solana/trending_pools', true).then(function (j) { return j.data || []; })),
      guard('new pools', [], apiFetch('/onchain/networks/solana/new_pools', true).then(function (j) { return j.data || []; })),
      guard('SOL / BTC prices', {}, apiFetch('/simple/price?ids=solana,bitcoin&vs_currencies=usd&include_24hr_change=true', true)),
      guard('large-cap markets', [], apiFetch('/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=50&page=1&price_change_percentage=24h', true))
    ];
    // Pro-only endpoint: top gainers and losers across all coins. Skipped
    // without a key (it returns 401 on the public API).
    if (getKey()) {
      requests.push(apiFetch('/coins/top_gainers_losers?vs_currency=usd', true).catch(function () { return null; }));
    } else {
      requests.push(Promise.resolve(null));
    }
    return Promise.all(requests).then(function (res) {
      return { trending: res[0], newPools: res[1], prices: res[2], markets: res[3], topGainersLosers: res[4], failed: failed };
    });
  }

  /* ---------- derived data ---------- */
  function poolStats(p) {
    var a = p.attributes || {};
    var chg = a.price_change_percentage || {};
    var vol = a.volume_usd || {};
    var tx = a.transactions || {};
    var tx24 = tx.h24 || {};
    return {
      name: a.name || '—',
      address: a.address || '',
      price: num(a.base_token_price_usd),
      chg24: chg.h24 == null ? null : num(chg.h24),
      vol24: num(vol.h24),
      reserve: num(a.reserve_in_usd),
      fdv: num(a.fdv_usd),
      marketCap: num(a.market_cap_usd),
      createdAt: a.pool_created_at || null,
      dex: (p.relationships && p.relationships.dex && p.relationships.dex.data && p.relationships.dex.data.id) || '',
      buys: num(tx24.buys),
      sells: num(tx24.sells)
    };
  }
  function sortByChg(list, desc) {
    return list.slice().sort(function (a, b) {
      var x = a.chg24 == null ? -Infinity : a.chg24;
      var y = b.chg24 == null ? -Infinity : b.chg24;
      return desc ? y - x : x - y;
    });
  }

  /* ---------- rendering ---------- */
  function setStatus(text, cls) {
    var el = $('statusBar');
    el.textContent = text;
    el.className = 'status' + (cls ? ' ' + cls : '');
  }
  function renderHeader(data) {
    var sol = data.prices.solana || {};
    var btc = data.prices.bitcoin || {};
    var solHtml = 'SOL ' + fmtPrice(sol.usd) + ' <span class="' + (num(sol.usd_24h_change) >= 0 ? 'pct-up' : 'pct-down') + '">' + fmtPct(sol.usd_24h_change) + '</span>';
    var btcHtml = 'BTC ' + fmtPrice(btc.usd) + ' <span class="' + (num(btc.usd_24h_change) >= 0 ? 'pct-up' : 'pct-down') + '">' + fmtPct(btc.usd_24h_change) + '</span>';
    $('solChip').innerHTML = solHtml;
    $('btcChip').innerHTML = btcHtml;
  }
  function moverRow(p, i) {
    var cls = (p.chg24 != null && p.chg24 >= 0) ? 'up' : 'down';
    return '<li><span class="rank">' + (i + 1) + '</span>' +
      '<span class="name"><a href="' + esc(solscanPool({ attributes: { address: p.address } })) + '" target="_blank" rel="noopener">' + esc(p.name) + '</a>' +
      '<span class="meta"><span class="dex">' + esc(dexLabel(p.dex)) + '</span>Vol 24h ' + fmtUsd(p.vol24) +
      (p.reserve ? ' · Reserve ' + fmtUsd(p.reserve) : '') + '</span></span>' +
      '<span class="price">' + fmtPrice(p.price) + '</span>' +
      '<span class="pct ' + cls + '">' + fmtPct(p.chg24) + '</span></li>';
  }
  function renderMovers(data) {
    var pools = data.trending.map(poolStats).filter(function (p) { return p.chg24 != null; });
    var gainers = sortByChg(pools, true).slice(0, 5);
    var losers = sortByChg(pools, false).slice(0, 5);
    $('gainers').innerHTML = gainers.length ? gainers.map(moverRow).join('') : '<li class="loading">No gainers in today&rsquo;s trending list.</li>';
    $('losers').innerHTML = losers.length ? losers.map(moverRow).join('') : '<li class="loading">No losers in today&rsquo;s trending list.</li>';
    return { gainers: gainers, losers: losers };
  }
  function renderVolume(data) {
    var pools = data.trending.map(poolStats);
    var total = pools.reduce(function (s, p) { return s + p.vol24; }, 0);
    $('totalVol').textContent = fmtUsd(total);
    var top = pools.slice().sort(function (a, b) { return b.vol24 - a.vol24; }).slice(0, 5);
    var max = top.length ? top[0].vol24 : 1;
    $('volBars').innerHTML = top.map(function (p) {
      var w = Math.max(2, Math.round(p.vol24 / max * 100));
      return '<div class="vol-row"><span class="vname">' + esc(p.name) + '</span>' +
        '<span class="bar"><span style="width:' + w + '%"></span></span>' +
        '<span class="vvol">' + fmtUsd(p.vol24) + '</span></div>';
    }).join('');
    var buys = pools.reduce(function (s, p) { return s + p.buys; }, 0);
    var sells = pools.reduce(function (s, p) { return s + p.sells; }, 0);
    var ratio = sells ? buys / sells : 0;
    var buyPct = (buys + sells) ? Math.round(buys / (buys + sells) * 100) : 0;
    $('buysSells').innerHTML = '<strong>' + fmtInt(buys) + ' buys</strong> vs <strong>' + fmtInt(sells) + ' sells</strong> across trending pools in 24h — buys are ' +
      ratio.toFixed(2) + '× sells, so the tape leans ' + (ratio >= 1 ? 'bullish' : 'bearish') + '.' +
      '<div class="split-bar"><span class="buys" style="width:' + buyPct + '%"></span></div>' +
      '<div style="font-size:12.5px;color:var(--faint);margin-top:4px">' + buyPct + '% buys · ' + (100 - buyPct) + '% sells</div>';
    return { total: total, buys: buys, sells: sells, ratio: ratio, top: top };
  }
  function renderNewPools(data) {
    var now = Date.now();
    var pools = data.newPools.map(poolStats).filter(function (p) {
      if (!p.createdAt) return false;
      var ageMs = now - Date.parse(p.createdAt);
      return ageMs >= 0 && ageMs <= 24 * 3600 * 1000 && p.vol24 > NEW_POOL_MIN_VOL_USD;
    }).sort(function (a, b) { return b.vol24 - a.vol24; }).slice(0, 8);
    var relaxed = false;
    if (!pools.length) {
      relaxed = true;
      pools = data.newPools.map(poolStats).filter(function (p) { return p.createdAt; })
        .sort(function (a, b) { return b.vol24 - a.vol24; }).slice(0, 5);
    }
    if (!pools.length) {
      $('newPoolList').innerHTML = '<p class="empty-note">No new Solana pools in the last 24h right now — check back after the next refresh.</p>';
      return [];
    }
    var rows = pools.map(function (p) {
      return '<tr><td><a href="' + esc(solscanPool({ attributes: { address: p.address } })) + '" target="_blank" rel="noopener">' + esc(p.name) + '</a><br><span class="dex">' + esc(dexLabel(p.dex)) + '</span></td>' +
        '<td class="num">' + esc(fmtAge(p.createdAt)) + '</td>' +
        '<td class="num">' + fmtPrice(p.price) + '</td>' +
        '<td class="num">' + fmtUsd(p.vol24) + '</td>' +
        '<td class="num">' + (p.reserve ? fmtUsd(p.reserve) : '—') + '</td></tr>';
    }).join('');
    $('newPoolList').innerHTML = (relaxed ? '<p class="section-note">No new pool cleared the $1,000 volume bar yet today — showing the newest pools by 24h volume instead.</p>' : '') +
      '<div class="pool-wrap"><table class="pool-table"><thead><tr><th>Pool</th><th class="num">Age</th><th class="num">Price</th><th class="num">Vol 24h</th><th class="num">Reserve</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
    return pools;
  }
  function renderStocks(data) {
    var fromTrending = data.trending.map(poolStats).filter(function (p) { return isTokenizedStock(p.name); });
    var fromNew = data.newPools.map(poolStats).filter(function (p) { return isTokenizedStock(p.name); });
    var seen = {};
    var stocks = fromTrending.concat(fromNew).filter(function (p) {
      if (seen[p.name]) return false;
      seen[p.name] = true;
      return true;
    }).sort(function (a, b) { return (b.chg24 == null ? -Infinity : b.chg24) - (a.chg24 == null ? -Infinity : a.chg24); }).slice(0, 4);
    if (!stocks.length) {
      $('stockList').innerHTML = '<p class="empty-note">No tokenized-stock pool in today&rsquo;s trending or new lists. Watch for xStocks tickers (NVDAx, AAPLx, TSLAx…) and RWA tickers — when they trend, they show up here.</p>';
      return [];
    }
    $('stockList').innerHTML = '<div class="stock-grid">' + stocks.map(function (p) {
      var cls = (p.chg24 != null && p.chg24 >= 0) ? 'up' : 'down';
      return '<div class="stock-card"><div class="s-name"><a href="' + esc(solscanPool({ attributes: { address: p.address } })) + '" target="_blank" rel="noopener">' + esc(p.name) + '</a></div>' +
        '<div class="s-pct ' + cls + '">' + fmtPct(p.chg24) + ' <span style="font-size:13px;color:var(--muted)">24h</span></div>' +
        '<div class="s-meta">Price ' + fmtPrice(p.price) + ' · Vol 24h ' + fmtUsd(p.vol24) + '<br>DEX ' + esc(dexLabel(p.dex)) + '</div></div>';
    }).join('') + '</div>';
    return stocks;
  }
  function renderBigCaps(data) {
    var coins = (data.markets || []).filter(function (c) {
      return c && c.symbol && !STABLES.has(String(c.symbol).toLowerCase());
    });
    var sorted = coins.slice().sort(function (a, b) { return num(b.price_change_percentage_24h) - num(a.price_change_percentage_24h); });
    var g = sorted.slice(0, 3);
    var l = sorted.slice(-3).reverse();
    function row(c, i) {
      var chg = num(c.price_change_percentage_24h);
      var cls = chg >= 0 ? 'up' : 'down';
      return '<li><span class="rank">' + (i + 1) + '</span><span class="name">' + esc(c.name) + ' <span style="color:var(--faint);font-weight:400">' + esc(String(c.symbol).toUpperCase()) + '</span></span>' +
        '<span class="price">' + fmtPrice(c.current_price) + '</span>' +
        '<span class="pct ' + cls + '">' + fmtPct(chg) + '</span></li>';
    }
    $('bigGainers').innerHTML = g.length ? g.map(row).join('') : '<li class="loading">No data.</li>';
    $('bigLosers').innerHTML = l.length ? l.map(row).join('') : '<li class="loading">No data.</li>';
    return { gainers: g, losers: l };
  }

  /* ---------- auto-written summary ---------- */
  function buildSummary(data, d) {
    var sol = data.prices.solana || {};
    var btc = data.prices.bitcoin || {};
    var solChg = num(sol.usd_24h_change);
    var btcChg = num(btc.usd_24h_change);
    var s = [];
    s.push('Solana (SOL) trades at ' + fmtPrice(sol.usd) + ' (' + fmtPct(sol.usd_24h_change) + ' in 24h) while Bitcoin is at ' +
      fmtPrice(btc.usd) + ' (' + fmtPct(btc.usd_24h_change) + '), so the day is ' +
      (solChg >= 0 ? 'tilted up for SOL' : 'tilted down for SOL') + ' against a ' +
      (btcChg >= 0 ? 'firmer' : 'softer') + ' Bitcoin.');
    if (d.movers.gainers.length) {
      var g = d.movers.gainers[0];
      var second = d.movers.gainers[1] ? ', followed by ' + d.movers.gainers[1].name + ' (' + fmtPct(d.movers.gainers[1].chg24) + ')' : '';
      s.push('The biggest Solana gainer in today\u2019s trending pools is ' + g.name + ' (' + fmtPct(g.chg24) + ')' + second +
        ', while the steepest drop is ' + (d.movers.losers.length ? d.movers.losers[0].name + ' (' + fmtPct(d.movers.losers[0].chg24) + ')' : '—') + '.');
    }
    var tgl = data.topGainersLosers;
    if (tgl && tgl.top_gainers && tgl.top_gainers.length) {
      var tg = tgl.top_gainers[0];
      s.push('Across all coins tracked by CoinGecko, the top gainer is ' + tg.name + ' (' + (tg.symbol || '').toUpperCase() + ', ' + fmtPct(tg.usd_24h_change) + ' in 24h on ' + fmtUsd(tg.usd_24h_vol) + ' of volume).');
    }
    s.push('Trending Solana pools did ' + fmtUsd(d.volume.total) + ' in 24h volume, with ' + fmtInt(d.volume.buys) + ' buys against ' +
      fmtInt(d.volume.sells) + ' sells — a ' + d.volume.ratio.toFixed(2) + '× buy-to-sell ratio, so flow is ' +
      (d.volume.ratio >= 1 ? 'net buying' : 'net selling') + '.');
    if (d.newPools.length) {
      var lead = d.newPools[0];
      s.push(d.newPools.length + ' notable new pool' + (d.newPools.length > 1 ? 's' : '') + ' launched in the last 24 hours with real early volume, led by ' +
        lead.name + ' (' + fmtUsd(lead.vol24) + ' in 24h volume, launched ' + fmtAge(lead.createdAt) + ').');
    } else {
      s.push('No new pool has cleared $1,000 of 24h volume yet today — fresh launches are still finding their first buyers.');
    }
    if (d.stocks.length) {
      var st = d.stocks[0];
      s.push('Tokenized stocks are trading on Solana today: ' + st.name + ' is ' + fmtPct(st.chg24) + ' in 24h on ' + fmtUsd(st.vol24) +
        ' of volume — the long tail of real-world assets, onchain.');
    }
    return s.join(' ');
  }
  function renderStats(data, d) {
    var sol = data.prices.solana || {};
    var cards = [
      { label: 'SOL price', value: fmtPrice(sol.usd) + ' <span class="' + (num(sol.usd_24h_change) >= 0 ? 'pct-up' : 'pct-down') + '">' + fmtPct(sol.usd_24h_change) + '</span>' },
      { label: 'Trending vol 24h', value: fmtUsd(d.volume.total) },
      { label: 'Top gainer 24h', value: d.movers.gainers.length ? esc(d.movers.gainers[0].name.split(' / ')[0]) + ' ' + fmtPct(d.movers.gainers[0].chg24) : '—' },
      { label: 'New pools (24h)', value: String(d.newPools.length) },
      { label: 'Buy / sell ratio', value: d.volume.ratio.toFixed(2) + '×' }
    ];
    $('statRow').innerHTML = cards.map(function (c) {
      return '<div class="stat"><div class="label">' + c.label + '</div><div class="value">' + c.value + '</div></div>';
    }).join('');
  }

  /* ---------- X thread ---------- */
  function buildThread(data, d) {
    var sol = data.prices.solana || {};
    var btc = data.prices.bitcoin || {};
    var dateStr = new Date().toLocaleDateString('en-US', { timeZone: 'Asia/Jakarta', month: 'short', day: 'numeric' });
    var lines = [];
    var g0 = d.movers.gainers[0];
    var g1 = d.movers.gainers[1];
    lines.push('Solana Daily — ' + dateStr + ': SOL ' + fmtPrice(sol.usd) + ' (' + fmtPct(sol.usd_24h_change) + ') · BTC ' + fmtPrice(btc.usd) + ' (' + fmtPct(btc.usd_24h_change) + '). Top gainer: ' + (g0 ? g0.name + ' ' + fmtPct(g0.chg24) : '—') + '. Trending pools did ' + fmtUsd(d.volume.total) + ' in 24h. Thread below');
    var gainers = d.movers.gainers.slice(0, 3).map(function (p, i) { return (i + 1) + '. ' + p.name + ' ' + fmtPct(p.chg24) + ' · ' + fmtUsd(p.vol24) + ' vol'; }).join('\n');
    lines.push('Top gainers (24h) on Solana:\n' + gainers);
    var losers = d.movers.losers.slice(0, 3).map(function (p, i) { return (i + 1) + '. ' + p.name + ' ' + fmtPct(p.chg24) + ' · ' + fmtUsd(p.vol24) + ' vol'; }).join('\n');
    lines.push('Biggest losers (24h):\n' + losers);
    lines.push('Volume: ' + fmtUsd(d.volume.total) + ' across trending pools in 24h. ' + fmtInt(d.volume.buys) + ' buys vs ' + fmtInt(d.volume.sells) + ' sells (' + d.volume.ratio.toFixed(2) + 'x) — flow is ' + (d.volume.ratio >= 1 ? 'net buying' : 'net selling') + '.');
    if (d.newPools.length) {
      var np = d.newPools.slice(0, 3).map(function (p, i) { return (i + 1) + '. ' + p.name + ' · ' + fmtUsd(p.vol24) + ' vol · ' + fmtAge(p.createdAt); }).join('\n');
      lines.push('New pools to watch (launched <24h, $1k+ volume):\n' + np);
    }
    if (d.stocks.length) {
      var st = d.stocks[0];
      lines.push('Long tail: tokenized stocks on Solana — ' + st.name + ' ' + fmtPct(st.chg24) + ' in 24h on ' + fmtUsd(st.vol24) + ' volume. Real-world assets, onchain.');
    }
    lines.push('Full recap with charts: Long Tail Daily — data by CoinGecko API. Not financial advice, DYOR.');
    // Greedy-pack lines into tweets of <=275 chars, reserving room for "n/m " numbering.
    var tweets = [];
    var cur = '';
    lines.forEach(function (line) {
      line.split('\n').forEach(function (part) {
        var chunk = cur ? '\n' + part : part;
        if ((cur + chunk).length <= 275) { cur += chunk; return; }
        if (cur) tweets.push(cur);
        cur = part;
      });
    });
    if (cur) tweets.push(cur);
    var n = tweets.length;
    return tweets.map(function (t, i) { return (i + 1) + '/' + n + ' ' + t; });
  }
  function renderThread(tweets) {
    var out = $('threadOut');
    out.innerHTML = tweets.map(function (t, i) {
      return '<div class="tweet"><div class="t-head"><span class="t-num">Tweet ' + (i + 1) + ' of ' + tweets.length + '</span><span class="t-chars">' + t.length + ' / 280</span></div>' +
        '<div class="t-body">' + esc(t) + '</div>' +
        '<button class="btn t-copy" type="button" data-i="' + i + '">Copy tweet</button></div>';
    }).join('');
    out.querySelectorAll('.t-copy').forEach(function (btn) {
      btn.addEventListener('click', function () {
        copyText(tweets[parseInt(btn.getAttribute('data-i'), 10)], btn);
      });
    });
    $('copyAll').hidden = false;
    $('copyAll').onclick = function () { copyText(tweets.join('\n\n'), $('copyAll')); };
  }
  function copyText(text, btn) {
    function done() {
      if (!btn) return;
      var old = btn.textContent;
      btn.textContent = 'Copied ✓';
      btn.classList.add('copied');
      setTimeout(function () { btn.textContent = old; btn.classList.remove('copied'); }, 1800);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () { fallbackCopy(text); done(); });
    } else { fallbackCopy(text); done(); }
  }
  function fallbackCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (e) { /* ignore */ }
    document.body.removeChild(ta);
  }

  /* ---------- orchestration ---------- */
  var current = null;
  function renderAll(data, fetchedAt, source) {
    current = data;
    renderHeader(data);
    var d = {};
    d.movers = renderMovers(data);
    d.volume = renderVolume(data);
    d.newPools = renderNewPools(data);
    d.stocks = renderStocks(data);
    d.bigCaps = renderBigCaps(data);
    $('summaryText').textContent = buildSummary(data, d);
    renderStats(data, d);
    $('lastUpdated').textContent = 'Last updated: ' + fmtClock(fetchedAt) + ' (local)';
    $('cacheState').textContent = source;
    $('genThread').onclick = function () {
      renderThread(buildThread(data, d));
    };
  }
  // After a successful load, report any sections that failed so the page
  // never looks silently complete. The date line is the retry button.
  function setLoadedStatus(data) {
    if (data.failed && data.failed.length) {
      setStatus('Live data updated ' + fmtClock(Date.now()) + ' · Data: CoinGecko API — ' + data.failed.join(', ') + ' did not load (CoinGecko was busy). Tap the date above to retry.', 'warn');
    } else {
      setStatus('Live data updated ' + fmtClock(Date.now()) + ' · Data: CoinGecko API', 'live');
    }
  }
  // The committed data.json snapshot (refreshed ~every 10 min by
  // scripts/fetch-snapshot.py from the CoinGecko Pro API) is tried first:
  // it lets visitors without a key see fresh data even when the public
  // API is throttling. A snapshot is only used if it is at most 60
  // minutes old and carries the core sections (prices + trending pools).
  var SNAPSHOT_MAX_AGE_MS = 60 * 60 * 1000;
  function fetchSnapshot() {
    return fetch('data.json', { cache: 'no-store' }).then(function (r) {
      if (!r.ok) throw new Error('snapshot HTTP ' + r.status);
      return r.json();
    }).then(function (d) {
      var t = Date.parse(d && d.fetchedAt);
      if (isNaN(t) || Date.now() - t < 0 || Date.now() - t > SNAPSHOT_MAX_AGE_MS) {
        throw new Error('snapshot missing or stale');
      }
      if (!d.prices || !d.prices.solana || typeof d.prices.solana.usd !== 'number') {
        throw new Error('snapshot has no prices');
      }
      if (!Array.isArray(d.trending) || !d.trending.length) {
        throw new Error('snapshot has no trending pools');
      }
      // Normalise optional sections so renderers never see undefined.
      d.newPools = Array.isArray(d.newPools) ? d.newPools : [];
      d.markets = Array.isArray(d.markets) ? d.markets : [];
      if (!Array.isArray(d.failed)) d.failed = [];
      d.fetchedAtMs = t;
      return d;
    });
  }
  function load(opts) {
    opts = opts || {};
    fetchSnapshot().then(function (snap) {
      var at = snap.fetchedAtMs;
      renderAll(snap, at, 'snapshot ' + fmtClock(at));
      setStatus('Showing snapshot from ' + fmtClock(at) + ' — refreshing live data…', 'live');
      fetchAll().then(function (data) {
        // fetchAll never rejects (per-endpoint guards), so a failed
        // refresh is one whose CORE data did not load — in that case keep
        // the snapshot on screen instead of overwriting it with empties.
        var coreFailed = data.failed && (data.failed.indexOf('SOL / BTC prices') !== -1 ||
          data.failed.indexOf('trending pools') !== -1);
        if (coreFailed) {
          setStatus('Live refresh failed — still showing snapshot from ' + fmtClock(at) + '. Data: CoinGecko API', 'warn');
          return;
        }
        writeCache(data);
        renderAll(data, Date.now(), 'live · CoinGecko API');
        setLoadedStatus(data);
      }).catch(function () {
        setStatus('Live refresh failed — still showing snapshot from ' + fmtClock(at) + '. Data: CoinGecko API', 'warn');
      });
    }).catch(function () {
      loadLive(opts);
    });
  }
  function loadLive(opts) {
    opts = opts || {};
    var cached = readCache();
    var fresh = cached && (Date.now() - cached.ts) < CACHE_TTL_MS;
    if (fresh && !opts.force) {
      renderAll(cached.payload, cached.ts, 'cached ' + fmtClock(cached.ts) + ' · refreshing in background');
      setStatus('Showing cached data from ' + fmtClock(cached.ts) + ' — refreshing live data…', 'live');
      fetchAll().then(function (data) {
        writeCache(data);
        renderAll(data, Date.now(), 'live · CoinGecko API');
        setLoadedStatus(data);
      }).catch(function () {
        setStatus('Live refresh failed — still showing cached data from ' + fmtClock(cached.ts) + '. Data: CoinGecko API', 'warn');
      });
      return;
    }
    if (cached && !opts.force) {
      renderAll(cached.payload, cached.ts, 'cached ' + fmtClock(cached.ts));
    }
    setStatus(cached ? 'Refreshing live data from CoinGecko…' : 'Loading live data from CoinGecko…', '');
    fetchAll().then(function (data) {
      writeCache(data);
      renderAll(data, Date.now(), 'live · CoinGecko API');
      setLoadedStatus(data);
    }).catch(function (err) {
      if (cached) {
        renderAll(cached.payload, cached.ts, 'cached ' + fmtClock(cached.ts));
        setStatus('CoinGecko is unreachable right now (' + (err && err.message ? err.message : 'network error') + ') — showing last cached data from ' + fmtClock(cached.ts) + '. Try refreshing in a bit.', 'warn');
      } else {
        setStatus('Could not load CoinGecko data (' + (err && err.message ? err.message : 'network error') + '). Check your connection and reload — the app retries nothing on its own.', 'error');
      }
    });
  }

  /* ---------- API key settings ---------- */
  function refreshKeyStatus() {
    var has = !!getKey();
    $('keyStatus').textContent = has
      ? 'Pro API key saved in this browser — requests go to pro-api.coingecko.com with the x-cg-pro-api-key header, plus the Pro-only top gainers/losers list.'
      : 'No API key saved — using public endpoints.';
    $('apiKeyInput').value = '';
    $('apiKeyInput').placeholder = has ? 'Key saved (hidden) — paste a new one to replace it' : 'CoinGecko API key (optional)';
  }

  renderDates();
  refreshKeyStatus();
  $('saveKey').addEventListener('click', function () {
    var v = $('apiKeyInput').value.trim();
    if (!v) { $('keyStatus').textContent = 'Paste a key first — nothing saved.'; return; }
    try { localStorage.setItem(KEY_STORE, v); } catch (e) { /* ignore */ }
    refreshKeyStatus();
    $('keyStatus').textContent = 'API key saved — refreshing with higher limits…';
    load({ force: true });
  });
  $('clearKey').addEventListener('click', function () {
    try { localStorage.removeItem(KEY_STORE); } catch (e) { /* ignore */ }
    refreshKeyStatus();
    load({ force: true });
  });
  $('recapDate').addEventListener('click', function () { load({ force: true }); });
  load();
})();
