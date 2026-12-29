export const MAX_TOKEN_AMOUNT = 0xffff_ffff_ffff_ffffn
const MAX_TOKEN_DIGITS = MAX_TOKEN_AMOUNT.toString()

// Solana reports raw SPL amounts as canonical, unsigned 64-bit decimal strings.
// Compare equal-length digit strings directly for display-only callers.
export function tokenDigits(value: unknown): string {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(value) ||
      (value.length === MAX_TOKEN_DIGITS.length && value > MAX_TOKEN_DIGITS)) {
    throw new Error('invalid_solana_token_amount')
  }
  return value
}

export function parseTokenUnits(value: unknown): bigint {
  return BigInt(tokenDigits(value))
}

// Only for analytics that ultimately need a number. Two unsigned amounts
// with at most 15 digits and their difference all fit exactly in 53 bits.
export function tokenUnitDelta(before: unknown, after: unknown): number {
  const pre = tokenDigits(before)
  const post = tokenDigits(after)
  if (pre.length <= 15 && post.length <= 15) return Number(post) - Number(pre)
  return Number(BigInt(post) - BigInt(pre))
}
