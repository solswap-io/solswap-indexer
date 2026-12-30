import { PublicKey, type AccountInfo, type ParsedTransactionWithMeta } from '@solana/web3.js'
import { readPubkey, readU16LE, readU64LE, readU128LE } from './bytes'
import type { LiquidityEvent as Event } from './models'
import type { SpotMarket } from './spotMarket'
import { transfers, checkToken } from './spotTrades'
import { programInstructions } from './transactions'

const actions = new Map<number, Event['action']>([[3,'open'], [4,'add'], [5,'remove'], [6,'close'], [8,'claimFees'], [9,'claimRewards'], [10,'fundRewards']])
const invalid = (): never => { throw new Error('incomplete_liquidity_history') }
function bin(data:Uint8Array, offset:number) {
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getInt32(offset,true)
}
function positionKey(program:PublicKey,pool:PublicKey, owner:string, low:number, high:number) {
  const bins = new Uint8Array(8)
  const view = new DataView(bins.buffer)
  view.setInt32(0,low,true)
  view.setInt32(4,high,true)
  return PublicKey.findProgramAddressSync([
    Buffer.from('solswap'),Buffer.from('dlmm'),Buffer.from('position_v1'),pool.toBuffer(),
    new PublicKey(owner).toBuffer(),bins.slice(0,4),bins.slice(4,8),
  ],program)
}

/** Deposit limits are not fills. Count only transfers between the indicated
 * token account and its corresponding pool vault in this exact invocation. */
export function liquidityEvents(tx: ParsedTransactionWithMeta, market: SpotMarket): Event[] {
  const {program,pool,address:spotPool}=market
  const programs=new Set([program.toBase58()])
  if (!tx.meta || tx.meta.err) return []
  const signature = tx.transaction.signatures[0]
  const result:Event[] = []
  for (const {accounts,data,position:ix} of programInstructions(tx,programs)) {
    const action=actions.get(data[0])
    if (!action) continue
    const movement=action==='add'||action==='remove'
    if (action==='fundRewards') {
      if (accounts[3]!==spotPool) continue
      if (data.length!==9 || !signature || !tx.blockTime || !accounts[0] || accounts[8]!==market.baseMint) invalid()
      const supplied=readU64LE(data,1)
      if (!supplied) continue
      const group=transfers(tx,ix)
      const paid=group.filter(t=>t.source===accounts[4]&&t.destination===accounts[5])
        .reduce((sum,t)=>sum+BigInt(t.amount),0n)
      if (paid!==supplied || accounts[6]!==market.reward.toBase58() || accounts[1]!==market.settings.toBase58()) invalid()
      checkToken(tx,accounts[4],market.baseMint,market)
      result.push({id:signature+':'+ix,signature,slot:tx.slot,timestamp:tx.blockTime!,
        wallet:accounts[0],position:null,action,baseRaw:String(paid),quoteRaw:'0',
        sharesRaw:null,lowerBinId:null,upperBinId:null})
      continue
    }
    if (accounts[movement?3:1] !== spotPool) continue
    const wallet=accounts[0],position=accounts[movement?4:2]
    if (!signature || !tx.blockTime || !wallet || !position) invalid()
    const event:Event={id:signature+':'+ix,signature,slot:tx.slot,timestamp:tx.blockTime!,
      wallet,position,action,baseRaw:'0',quoteRaw:'0',sharesRaw:null,lowerBinId:null,upperBinId:null}
    if (action==='open') {
      if (data.length!==9) invalid()
      event.lowerBinId=bin(data,1)
      event.upperBinId=bin(data,5)
      if (event.lowerBinId>event.upperBinId || event.upperBinId-event.lowerBinId>=64 ||
          positionKey(program,pool,wallet,event.lowerBinId,event.upperBinId)[0].toBase58()!==position) invalid()
    } else if (movement) {
      const addition=action==='add'
      if (data.length!==(addition?23:9) || accounts[5]!==market.vaults[0].toBase58() ||
          accounts[6]!==market.vaults[1].toBase58()) invalid()
      const group=transfers(tx,ix)
      const amount=(account:string,vault:string,mint:string) => {
        const [from,to]=addition?[account,vault]:[vault,account]
        checkToken(tx,vault,mint,market)
        checkToken(tx,account,mint,market)
        return group.reduce((n,t)=>n+(t.source===from&&t.destination===to?BigInt(t.amount):0n),0n)
      }
      const base=amount(accounts[1],accounts[5],market.baseMint)
      const quote=amount(accounts[2],accounts[6],market.quoteMint)
      if (base+quote<=0n || (addition && (base>readU64LE(data,1)||quote>readU64LE(data,9)))) invalid()
      event.baseRaw=String(base)
      event.quoteRaw=String(quote)
      if (!addition) event.sharesRaw=String(readU64LE(data,1))
    } else if (action==='claimFees'||action==='claimRewards') {
      if (data.length!==1) invalid()
      const group=transfers(tx,ix)
      const payout=(vault:string,to:string,mint:string) => {
        if (!vault || !to) invalid()
        const rows=group.filter(t=>t.source===vault&&t.destination===to)
        checkToken(tx,vault,mint,market)
        checkToken(tx,to,mint,market)
        return String(rows.reduce((sum,t)=>sum+BigInt(t.amount),0n))
      }
      if (action==='claimFees') {
        if (accounts[5]!==market.fees[0].toBase58() || accounts[6]!==market.fees[1].toBase58()) invalid()
        event.baseRaw=payout(accounts[5],accounts[3],market.baseMint)
        event.quoteRaw=payout(accounts[6],accounts[4],market.quoteMint)
      } else {
        if (accounts[4]!==market.reward.toBase58()) invalid()
        event.baseRaw=payout(accounts[4],accounts[3],market.baseMint)
      }
    } else if (data.length!==1) invalid()
    result.push(event)
  }
  // Close routinely includes both claims. Suppress just those empty housekeeping calls.
  const closed=new Set(result.filter(e=>e.action==='close').map(e=>e.position))
  return result.filter(e=>!(closed.has(e.position) && e.baseRaw==='0' && e.quoteRaw==='0' &&
    (e.action==='claimFees'||e.action==='claimRewards'))).reverse()
}

function current(program:PublicKey,pool:PublicKey,key:string,account:AccountInfo<Buffer>) {
  const data=account.data
  if (!account.owner.equals(program)||account.executable||data.length!==954||
      data[0]!==2||!readPubkey(data,2).equals(pool)||data[946]!==0) invalid()
  const wallet=readPubkey(data,34).toBase58(),lowerBinId=bin(data,66),upperBinId=bin(data,70)
  const [derived,bump]=positionKey(program,pool,wallet,lowerBinId,upperBinId)
  const width=upperBinId-lowerBinId+1
  if (key!==derived.toBase58()||bump!==data[1]||width<1||width>64||readU16LE(data,170)!==width) invalid()
  return {position:key,wallet,lowerBinId,upperBinId,sharesRaw:String(readU64LE(data,74)),
    depositedBaseRaw:String(readU64LE(data,82)),depositedQuoteRaw:String(readU64LE(data,90))}
}
type Account = AccountInfo<Buffer> | null
const startBin=(id:number)=>Math.floor(id/16)*16
export function positionArrays(keys:string[],accounts:Account[],market:SpotMarket) {
  const {pool,program}=market
  const starts=new Set<number>()
  accounts.forEach((acc,i)=>{
    if (!acc) return
    const pos=current(program,pool,keys[i],acc)
    for(let start=startBin(pos.lowerBinId);start<=pos.upperBinId;start+=16) starts.add(start)
  })
  return [...starts].map(start=>{
    const bytes=new Uint8Array(4)
    new DataView(bytes.buffer).setInt32(0,start,true)
    const [key,bump]=PublicKey.findProgramAddressSync([Buffer.from('solswap'),Buffer.from('dlmm'),
      Buffer.from('bin_array'),pool.toBuffer(),bytes],program)
    return {start,key,bump}
  })
}

// Q64 growth only includes SS posted by the most recent pool update. The
// remaining stream is neither pending in the position nor paid to this wallet.
function earnings(position:Buffer,arrays:Map<number,Buffer>) {
  const growth=[0n,0n,0n]
  let counted=0n
  for(let i=0;i<readU16LE(position,170);i++) {
    const shares=readU64LE(position,182+12*i)
    if (!shares) continue
    counted+=shares
    const id=bin(position,178+12*i),start=startBin(id),offset=id-start
    const data=arrays.get(start)
    if (!data || data.length!==1254) return invalid()
    if (bin(data,38+28*offset)!==id || id!==bin(position,66)+i || shares>readU64LE(data,58+28*offset)) invalid()
    for(let k=0;k<3;k++)growth[k]+=shares*readU128LE(data,486+48*offset+16*k)
  }
  if(counted!==readU64LE(position,74)) invalid()
  const [feeBaseRaw,feeQuoteRaw,rewardSsRaw]=growth.map((v,k)=>{
    const delta=BigInt.asUintN(128,v-readU128LE(position,98+16*k))
    const earned=readU64LE(position,146+8*k)+(delta>>64n)
    if (earned>=(1n<<64n)) invalid()
    return String(earned)
  })
  return {feeBaseRaw,feeQuoteRaw,rewardSsRaw}
}

// An open instruction is validated against the DLMM program, pool, wallet and
// both signed bin ids in liquidityEvents. A reopened PDA has the same range.
export function applyOpenRanges(events:Event[], history:Event[]) {
  const opens=new Map(history.filter(e=>e.action==='open').map(e=>[e.position,e]))
  for (const e of events) {
    if (!e.position) continue
    const open=opens.get(e.position)
    if (!open) continue
    if (open.wallet!==e.wallet || (e.lowerBinId!==null &&
        (e.lowerBinId!==open.lowerBinId || e.upperBinId!==open.upperBinId))) invalid()
    e.lowerBinId=open.lowerBinId
    e.upperBinId=open.upperBinId
  }
}

export function liquidityState(events:Event[],keys:string[],accounts:Account[],spec:ReturnType<typeof positionArrays>,market:SpotMarket) {
  const {pool,program}=market
  const account=accounts[0],rest=accounts.slice(1,1+keys.length)
  if (!account||accounts.length!==1+keys.length+spec.length) return invalid()
  const arrays=new Map<number,Buffer>()
  spec.forEach(({start,bump},i)=>{
    const a=accounts[1+keys.length+i]
    if (!a) return
    if (!a.owner.equals(program)||a.executable||a.data.length!==1254||a.data[0]!==2||
        a.data[1]!==bump||!readPubkey(a.data,2).equals(pool)||bin(a.data,34)!==start) invalid()
    arrays.set(start,a.data)
  })
  const positions=rest.flatMap((info,i)=>info?[{...current(program,pool,keys[i],info),...earnings(info.data,arrays)}]:[])
  const known=new Map(positions.map(p=>[p.position,p]))
  applyOpenRanges(events,events)
  const active=bin(account.data,362)
  const candidates=new Map<string,string>()
  for (const event of events) {
    if (!event.position) continue
    const state=known.get(event.position)
    if (state) {
      if (event.wallet!==state.wallet) invalid()
      event.lowerBinId=state.lowerBinId
      event.upperBinId=state.upperBinId
    } else if (event.lowerBinId===null) {
      // Closing a position removes its account. The active bin is only a
      // candidate: require the exact canonical PDA, never infer from price.
      if (!candidates.has(event.wallet)) {
        candidates.set(event.wallet,positionKey(program,pool,event.wallet,active,active)[0].toBase58())
      }
      if (candidates.get(event.wallet)===event.position) {
        event.lowerBinId=active
        event.upperBinId=active
      }
    }
  }
  // This v3 pool stores the sum of each bin at its own price in quote
  // atomic units. Only position accounts and removals give a share count.
  return {positions,pool:{reserveBaseRaw:String(readU64LE(account.data,374)),reserveQuoteRaw:String(readU64LE(account.data,382)),
    binValueQuoteRaw:String(readU64LE(account.data,366)),activeBinId:active}}
}
