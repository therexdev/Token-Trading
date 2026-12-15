const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

function load(file, resolve = () => ({})) {
  const source = fs.readFileSync(path.join(__dirname, '../src', file), 'utf8')
    .replaceAll('import.meta.env', '({})');
  const code = ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS
  } }).outputText;
  const context = { exports: {}, require: resolve, localStorage: {
    getItem: () => JSON.stringify({ community: { symbol: 'ABC', decimals: 8 } }),
    setItem() {},
  } };
  vm.runInNewContext(code, context);
  return context.exports;
}

const tokens = load('config/tokens.ts');
const { tokenBySymbol, defaultMarket, isCancelOnly } = tokens;
const koin = tokenBySymbol('KOIN'), vhp = tokenBySymbol('VHP');
const closed = ['vUSDT', 'vUSDC', 'vETH'].map(tokenBySymbol);
const listing = (marketId, baseToken, quoteToken) => ({ marketId, baseToken, quoteToken });
function setup(markets) {
  const operations = [];
  const client = load('lib/koinos.ts', name => {
    if (name === '../config/tokens') return tokens;
    if (name === './rpcProvider') return { createProvider: () => ({ getAccountRc: async () => '2000000000' }) };
    if (name === './sessionKey') return { getSessionSigner: () => ({ getAddress: () => 'owner' }) };
    if (name === './bioWallet') return { getBioSigner: () => null };
    if (name === 'koilib') return {
      Contract: class {
        functions = { get_markets: async () => ({ result: { markets } }), cancel_order: 'cancel_order' };
      },
      Transaction: class {
        transaction = { id: 'fixture' };
        async pushOperation(op, args) { operations.push([op, args]); }
        async send() { return {}; }
      }
    };
    return {};
  });
  return { client, operations };
}

test('filter both pair directions before discovery, keep IDs for duplicate checks and cancellation', async () => {
  const pairs = [
    listing(7, koin.address, closed[0].address), listing(14, vhp.address, koin.address),
    listing(18, 'community', koin.address), listing(21, 'community', closed[1].address),
    listing(51, koin.address, closed[2].address), listing(52, closed[0].address, koin.address),
    listing(53, closed[1].address, closed[2].address), listing(54, closed[2].address, 'community'),
    listing(55, tokens.RETIRED_ADDRESSES[0], closed[0].address),
  ];
  const snapshot = await setup(pairs).client.fetchMarkets();
  assert.equal(snapshot.allPairs.length, pairs.length);
  assert.deepEqual(Array.from(snapshot.markets, m => m.marketId), [14, 18, 7]);
  assert.deepEqual(Array.from(snapshot.tokens, t => t.symbol), ['KOIN', 'VHP', 'ABC']);
  assert.deepEqual(Array.from(snapshot.markets, isCancelOnly), [false, false, true]);
  assert.equal(defaultMarket([...snapshot.markets].reverse()).marketId, 14);
  assert.equal(defaultMarket(snapshot.markets.slice(1).reverse()).marketId, 18);
});

test('reject new listings and orders before any approval, while keeping cancel_order callable', async () => {
  const { client, operations } = setup([]);
  for (const asset of closed) {
    for (const [base, quote] of [[koin, asset], [asset, koin]]) {
      await assert.rejects(client.createMarket('owner', base.address, quote.address, 1n), /closed/);
      for (const side of [0, 1]) for (const flags of [0, 1, 2]) {
        await assert.rejects(client.placeOrder({ market: { base, quote }, owner: 'owner',
          side, flags, quantity: 100n, price: 100000000n, escrowAmount: 100n }), /closed/);
      }
    }
  }
  assert.equal(operations.length, 0);
  await client.cancelOrder('owner', 22n);
  assert.equal(operations.length, 1);
  assert.equal(operations[0][0], 'cancel_order');
  assert.equal(operations[0][1].orderId, '22');
  assert.doesNotThrow(() => tokens.requireActivePair(vhp.address, koin.address));
});
