import assert from 'node:assert/strict';
import { calculateTotal } from './src/pricing.js';

// 原价 120，会员 0.9 折 -> 108，再减 5 元券 -> 103
const r1 = calculateTotal({
  items: [{ sku: 'A', price: 60, qty: 2 }],
  member: { tier: 'normal', discount: 0.9 },
  coupon: { type: 'fixed', value: 5 },
});
assert.deepEqual(r1, { subtotal: 120, memberCut: 12, couponCut: 5, total: 103 });

// 满 100 减 20：门槛按会员折后价 108 判断，通过
const r2 = calculateTotal({
  items: [{ sku: 'B', price: 120, qty: 1 }],
  member: { tier: 'normal', discount: 0.9 },
  coupon: { type: 'threshold', minSpend: 100, off: 20 },
});
assert.equal(r2.total, 88);

// VIP 券抵扣不封顶（60 元 > 50 元上限）
const r3 = calculateTotal({
  items: [{ sku: 'C', price: 100, qty: 1 }],
  member: { tier: 'vip', discount: 1 },
  coupon: { type: 'fixed', value: 60 },
});
assert.equal(r3.total, 40);

// 数量非法必须抛错
assert.throws(() => calculateTotal({ items: [{ sku: 'A', price: 10, qty: 0 }] }), /ERR_QTY/);

console.log('checkout: 4 passed');

// 新客券：首单且会员折后价 90 >= 80 -> 减 15，应付 75
const r5 = calculateTotal({
  items: [{ sku: 'D', price: 100, qty: 1 }],
  member: { tier: 'normal', discount: 0.9 },
  coupon: { type: 'newcomer' },
  isFirstOrder: true,
});
assert.deepEqual(r5, { subtotal: 100, memberCut: 10, couponCut: 15, total: 75 });

// 新客券：非首单不生效
const r6 = calculateTotal({
  items: [{ sku: 'D', price: 100, qty: 1 }],
  coupon: { type: 'newcomer' },
  isFirstOrder: false,
});
assert.equal(r6.couponCut, 0);
assert.equal(r6.total, 100);

// 新客券门槛与其它满减券同口径：按会员折后价 76.5 判断，虽原价 85 >= 80 但不满足
const r7 = calculateTotal({
  items: [{ sku: 'E', price: 85, qty: 1 }],
  member: { tier: 'normal', discount: 0.9 },
  coupon: { type: 'newcomer' },
  isFirstOrder: true,
});
assert.equal(r7.couponCut, 0);
assert.equal(r7.total, 76.5);

console.log('checkout: newcomer 3 passed');
