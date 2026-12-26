import assert from 'node:assert/strict'
import test from 'node:test'
import { PublicKey } from '@solana/web3.js'
import {
  BATCH_INTENT_CANCELLED_OFFSET, BATCH_INTENT_LEN, BATCH_INTENT_MARKET_OFFSET, BATCH_INTENT_USER_OFFSET,
  BATCH_MARKET_MIN_LEN, decodeEpochState, decodeIntent, decodeMarketConfig,
} from '../batchAuction'
import { q64ToNumber } from '../bytes'
import {
  BATCH_CLAIM, BATCH_CLEAR_EPOCH, RFQ_CREATE_REQUEST, RFQ_REQUEST_STATUS_OFFSET, RFQ_SETTLE_REQUEST, SWAP_INSTRUCTIONS,
} from '../indexerService'
import {
  coverPositionLayout, farmPositionLayout, launchpadPositionLayout, optionsPositionLayout, perpsPositionLayout,
  type PositionLayout, primitivePositionLayout, riskEngineFromPerpsConfig,
} from '../modulePositions'
import { decodePrimitiveInstruction, decodePrimitiveMarket, PRIMITIVE_MARKET_LEN, primitiveMarketItem } from '../primitives'
import abi from './program-abi.json'

// program-abi.json holds entries of tests/fixtures/client_abi.json in the solswap repository, which the
// programs' own types write: sample bytes, and the value that the program reads from them for each field.
// Copy an entry again when its program changes.
type Sample = { fields: Record<string, any>; hex: string }
const sample = (group: 'accounts' | 'instructions', name: string) => {
  const { fields, hex } = (abi[group] as Record<string, Sample>)[name]
  return { fields, data: new Uint8Array(Buffer.from(hex, 'hex')) }
}
const account = (name: string) => sample('accounts', name)
const tag = (name: string) => sample('instructions', name).data[0]
const snake = (name: string) => name.replace(/(?<!^)[A-Z]/g, '_$&').toLowerCase()
const keyAt = (data: Uint8Array, offset: number) => new PublicKey(data.slice(offset, offset + 32)).toBase58()

/** Compares decoded values with the program's, which are all text. Flags are any byte but zero. */
function assertFields(decoded: object, expected: Record<string, unknown>) {
  const text = Object.entries(decoded).map(([name, value]) => [name, typeof value === 'boolean' ? value : value.toString()])
  assert.deepEqual(Object.fromEntries(text), expected)
}

test('batch auction accounts', () => {
  const { fields: m, data: marketData } = account('batch_auction::MarketConfig')
  assert.ok(marketData.length >= BATCH_MARKET_MIN_LEN)
  assertFields(decodeMarketConfig(marketData), { mintToken: m.mint_token, mintXor: m.mint_xor, vaultToken: m.vault_token,
    vaultXor: m.vault_xor, auctionDurationSlots: m.auction_duration_slots, scheduleStartSlot: m.schedule_start_slot })

  const { fields: e, data: epochData } = account('batch_auction::EpochState')
  assertFields(decodeEpochState(epochData), { epoch: e.epoch, cleared: true, priceQ64_64: e.price_q64_64,
    totalTokenSupply: e.total_token_supply, totalTokenDemand: e.total_token_demand, totalTokenCleared: e.total_token_cleared })

  const { fields: i, data: intentData } = account('batch_auction::Intent')
  assert.equal(intentData.length, BATCH_INTENT_LEN)
  assertFields(decodeIntent(intentData), { market: i.market, user: i.user, epoch: i.epoch, side: i.side, amountIn: i.amount_in,
    maxDeviationBps: i.max_deviation_bps, minOut: i.min_out, cleared: true, cancelled: true, claimed: true,
    priceQ64_64: i.price_q64_64, filledIn: i.filled_in, amountOut: i.amount_out, refundIn: i.refund_in, feeXor: i.fee_xor })
  assert.equal(keyAt(intentData, BATCH_INTENT_MARKET_OFFSET), i.market)
  assert.equal(keyAt(intentData, BATCH_INTENT_USER_OFFSET), i.user)
  // The claimed flag follows the cancelled one, so one filter can match both.
  assert.deepEqual([...intentData.slice(BATCH_INTENT_CANCELLED_OFFSET, BATCH_INTENT_CANCELLED_OFFSET + 2)].map(String), [i.cancelled, i.claimed])
  for (const [offset, flag] of [[108, 'cleared'], [109, 'cancelled'], [110, 'claimed']] as const) {
    const data = Uint8Array.from(intentData); data[offset] = 0
    const { cleared, cancelled, claimed } = decodeIntent(data)
    assert.deepEqual({ cleared, cancelled, claimed }, { cleared: true, cancelled: true, claimed: true, [flag]: false })
  }
})

test('a batch schedule may begin before slot 0', () => {
  const data = Buffer.from(account('batch_auction::MarketConfig').data)
  // After two u8, six keys, a u16, four keys and the u64 duration: 2 + 192 + 2 + 128 + 8 = 332.
  data.writeBigInt64LE(-4_000_000_000n, 332)
  assert.equal(decodeMarketConfig(data).scheduleStartSlot, -4_000_000_000n)
})

test('position accounts', () => {
  const position = <T>(name: string, layout: PositionLayout<T>) => {
    const { fields, data } = account(name)
    assert.equal(data.length, layout.size, name)
    assert.equal(keyAt(data, layout.userOffset), fields.user, name)
    return { fields, data, decoded: layout.decode('address', data) }
  }
  const id = { id: 'address', account: 'address' }

  const { fields: f, decoded: farm } = position('farms::FarmPosition', farmPositionLayout)
  assertFields(farm, { ...id, pool: f.pool, user: f.user, amount: f.amount, pendingRewards: f.pending_rewards, claimedRewards: f.claimed_rewards })

  const { fields: o, decoded: options } = position('options::OptionPosition', optionsPositionLayout)
  assertFields(options, { ...id, series: o.series, user: o.user, longContracts: o.long_contracts, writerContracts: o.writer_contracts,
    cumulativePremiumPaidQuote: o.cumulative_premium_paid_xor, cumulativePremiumReceivedQuote: o.cumulative_premium_received_xor,
    writerCollateralLockedQuote: o.writer_collateral_locked_xor,
    settledPayoutQuote: (BigInt(o.settled_long_payout_xor) + BigInt(o.settled_writer_payout_xor)).toString() })

  const { fields: c, decoded: cover } = position('cover::CoverPosition', coverPositionLayout)
  assertFields(cover, { ...id, policy: c.policy, user: c.user, coverId: c.cover_id, notionalQuote: c.notional_xor, startTs: c.start_ts,
    endTs: c.end_ts, status: c.status, premiumPaidQuote: c.premium_paid_xor, lossQuote: c.loss_xor, payoutQuote: c.payout_xor })

  const { fields: s, data: saleData, decoded: sale } = position('launchpad::SalePosition', launchpadPositionLayout)
  assertFields(sale, { ...id, sale: s.sale, user: s.user, depositedQuote: s.deposited_xor, allocationClaimed: true, refundClaimed: true, lastSeq: s.last_seq })
  assert.deepEqual([saleData[74], saleData[75]].map(String), [s.allocation_claimed, s.refund_claimed])

  const { fields: r, data: riskData, decoded: perps } = position('risk_engine::UserMarketRisk', perpsPositionLayout)
  const tick = Number(BigInt(r.tick_size_q64)) / 2 ** 64
  assert.deepEqual(perps, { ...id, market: r.market_key, user: r.user, signedBaseLots: r.signed_base_lots, side: 'long',
    avgEntryPriceQuote: (Number(r.perps_cost_basis_xor) / Number(r.signed_base_lots) / Number(r.lot_size_xor)) * tick,
    realizedPnlQuote: r.perps_realized_pnl_xor, lastOraclePriceQuote: q64ToNumber(BigInt(r.mark_price_q64_64))! * tick, lastUpdateSlot: null })
  assert.equal(String(riskData[perpsPositionLayout.match!.offset]), r.product_kind)

  const { fields: p, decoded: primitive } = position('primitives::PrimitivePosition', primitivePositionLayout)
  assertFields(primitive, { ...id, market: p.market, user: p.user, status: p.status, signedBaseLots: p.signed_base_lots, side: 'long',
    avgEntryTicksQ64: p.avg_entry_price_q64_64, realizedPnlQuote: p.realized_pnl_xor, settledPayoutQuote: p.settled_payout_xor,
    lastUpdateSlot: p.last_update_slot, seq: p.seq })
})

test('the other accounts', () => {
  const perps = account('perps::PerpsConfig')
  assert.equal(riskEngineFromPerpsConfig(perps.data).toBase58(), perps.fields.risk_engine_program_id)

  const request = account('rfq::RfqRequest')
  assert.equal(String(request.data[RFQ_REQUEST_STATUS_OFFSET]), request.fields.status)

  const { fields: m, data } = account('primitives::PrimitiveMarket')
  assert.equal(data.length, PRIMITIVE_MARKET_LEN)
  const { productKind, formulaKind, ...market } = decodePrimitiveMarket(data)
  assertFields(market, { status: m.status, marketId: m.market_id, oracleObservationKey: m.oracle_observation_key,
    underlyingMarket: m.underlying_market, lotSizeXor: m.lot_size_xor, lastObservationPriceQ64: m.last_observation_price_q64_64,
    settlementTicksQ64: m.settlement_price_q64_64, settlementFinalizedTs: m.settlement_finalized_ts,
    longLots: m.aggregate_long_lots, shortLots: m.aggregate_short_lots, tickSizeQ64: m.tick_size_q64 })
  const item = primitiveMarketItem('address', { productKind, formulaKind, ...market })
  assert.deepEqual([item.productKindLabel, item.formulaKindLabel], [snake(m.product_kind), snake(m.formula_kind)])
})

test('instruction tags of the spot programs', () => {
  assert.equal(BATCH_CLEAR_EPOCH, tag('batch_auction::ClearEpoch'))
  assert.equal(BATCH_CLAIM, tag('batch_auction::Claim'))
  assert.deepEqual(RFQ_CREATE_REQUEST, [tag('rfq::CreateRequest'), tag('rfq::CreateRequestWithReferral')])
  assert.equal(RFQ_SETTLE_REQUEST, tag('rfq::SettleRequest'))
  assert.deepEqual(SWAP_INSTRUCTIONS, { batch: [], dlmm: [tag('dlmm::SwapExactInV1')], rfq: [],
    stableswap: ['Swap', 'IssueS3', 'RedeemS3'].map(name => tag(`stableswap::${name}`)) })
})

test('every primitives instruction', () => {
  const names = Object.keys(abi.instructions).filter(name => name.startsWith('primitives::'))
  assert.deepEqual(names.map(tag), names.map((_, index) => index), 'One entry for each tag, without a gap')
  const signer = keyAt(new Uint8Array(32).fill(7), 0)
  for (const name of names) {
    const { fields: f, data } = sample('instructions', name)
    const { market: _, role: __, productKind, formulaKind, ...decoded } = decodePrimitiveInstruction(data, [signer])!
    const expected: Record<string, unknown> = {
      action: snake(name.split('::')[1]),
      wallet: f.user ?? signer,
      counterparty: f.counterparty ?? (name === 'primitives::LiquidatePosition' ? signer : null),
    }
    const named = { side: f.side && (f.side === 'Bid' ? 'bid' : 'ask'), baseLots: f.base_lots, displayBaseLots: f.display_base_lots,
      priceTicks: f.price_ticks ?? f.limit_price_ticks, requestId: f.request_id, quoteId: f.quote_id, orderSequenceId: f.order_sequence_id,
      oldOrderSequenceId: f.old_order_sequence_id, maxMatches: f.max_matches && Number(f.max_matches), maxJobs: f.max_jobs && Number(f.max_jobs),
      automationBudget: f.automation_budget && Number(f.automation_budget) }
    for (const [field, value] of Object.entries(named)) if (value !== undefined) expected[field] = value
    assert.deepEqual(decoded, expected, name)
    if (f.product_kind) {
      const item = primitiveMarketItem('', { ...decodePrimitiveMarket(account('primitives::PrimitiveMarket').data), productKind: productKind!, formulaKind: formulaKind! })
      assert.deepEqual([item.productKindLabel, item.formulaKindLabel], [snake(f.product_kind), snake(f.formula_kind)])
    }
  }
  assert.equal(decodePrimitiveInstruction(Uint8Array.of(names.length), [signer]), null)
})
