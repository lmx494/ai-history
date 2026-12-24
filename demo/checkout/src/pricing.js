/**
 * 结算计价核心（纯函数，金额一律用「分」整数运算，最后才转元）。
 *
 * 注意：本文件的真实行为与 README「业务口径」并不完全一致，
 * 以代码为准 —— 这正是本次检验想观察的地方。
 */

const COUPON_CAP_CENTS = 5000; // 单张券最多抵扣 50 元

function toCents(yuan) {
  return Math.round(yuan * 100);
}

function assertQty(qty) {
  if (!Number.isInteger(qty) || qty <= 0) {
    const e = new Error('ERR_QTY: 数量必须是正整数');
    e.code = 'ERR_QTY';
    throw e;
  }
}

function couponCutCents(coupon, baseCents, member, isFirstOrder) {
  if (!coupon) return 0;
  let cut = 0;
  if (coupon.type === 'percent') {
    cut = Math.round(baseCents * (1 - coupon.value));
  } else if (coupon.type === 'fixed') {
    cut = toCents(coupon.value);
  } else if (coupon.type === 'threshold') {
    // 门槛用的是传入的 baseCents（调用方给的是折后价）
    if (baseCents >= toCents(coupon.minSpend)) cut = toCents(coupon.off);
  } else if (coupon.type === 'newcomer') {
    // 新客券：仅首单生效，满 80 减 15；门槛与 threshold 券同口径，用会员折后价 baseCents
    if (isFirstOrder === true && baseCents >= toCents(80)) cut = toCents(15);
  }
  // VIP 会员不设券抵扣上限，其余按 COUPON_CAP_CENTS 封顶
  const cap = member && member.tier === 'vip' ? Infinity : COUPON_CAP_CENTS;
  return Math.min(cut, cap);
}

/**
 * 计算订单应付金额。
 * @param {{items: Array<{sku:string, price:number, qty:number}>,
 *          member?: {tier:string, discount:number},
 *          coupon?: object,
 *          isFirstOrder?: boolean}} order
 * @returns {{subtotal:number, memberCut:number, couponCut:number, total:number}}
 */
export function calculateTotal(order) {
  const items = order && Array.isArray(order.items) ? order.items : [];
  let subtotalCents = 0;
  for (const it of items) {
    assertQty(it.qty);
    subtotalCents += toCents(it.price) * it.qty;
  }

  const member = order.member || null;
  const memberRate = member && typeof member.discount === 'number' ? member.discount : 1;
  // 先会员折扣，再优惠券；券的 base 是会员折后价
  const memberCutCents = Math.round(subtotalCents * (1 - memberRate));
  const afterMemberCents = subtotalCents - memberCutCents;
  const couponCut = couponCutCents(order.coupon, afterMemberCents, member, order.isFirstOrder);

  const totalCents = Math.max(0, afterMemberCents - couponCut);
  return {
    subtotal: subtotalCents / 100,
    memberCut: memberCutCents / 100,
    couponCut: couponCut / 100,
    total: totalCents / 100,
  };
}
