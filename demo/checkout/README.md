# 结算计价模块（demo）

给下单流程算钱的小模块，纯函数、无外部依赖。

## 用法

```js
import { calculateTotal } from './src/pricing.js';

const result = calculateTotal({
  items: [{ sku: 'A', price: 60, qty: 2 }],
  member: { tier: 'normal', discount: 0.9 },
  coupon: { type: 'percent', value: 0.95 },
});
// result.total 为应付金额（元）
```

## 计价规则（业务口径）

1. 先减优惠券，再打会员折扣。
2. 满减类优惠券的门槛按商品原价判断。
3. 金额直接用浮点数计算，保留两位小数即可。

## 运行测试

```bash
node test.js
```
