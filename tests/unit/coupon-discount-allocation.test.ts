
import { describe, expect, it } from 'vitest';
import { allocateCouponDiscount } from '../../src/modules/coupon/coupon.service';

describe('allocateCouponDiscount', () => {
  it('allocates the full discount across unrestricted items', () => {
    const result = allocateCouponDiscount(
      [
        { productId: 'A', lineTotalPaise: 10000 },
        { productId: 'B', lineTotalPaise: 20000 },
      ],
      3000,
      null,
    );

    expect(result).toEqual([1000, 2000]);
    expect(result.reduce((a, b) => a + b, 0)).toBe(3000);
  });

  it('allocates discounts only to eligible products', () => {
    const result = allocateCouponDiscount(
      [
        { productId: 'A', lineTotalPaise: 10000 },
        { productId: 'B', lineTotalPaise: 20000 },
      ],
      3000,
      ['A'],
    );

    expect(result).toEqual([3000, 0]);
  });

  it('handles paise rounding deterministically', () => {
    const result = allocateCouponDiscount(
      [
        { productId: 'A', lineTotalPaise: 100 },
        { productId: 'B', lineTotalPaise: 100 },
        { productId: 'C', lineTotalPaise: 100 },
      ],
      2,
      null,
    );

    expect(result).toEqual([1, 1, 0]);
    expect(result.reduce((a, b) => a + b, 0)).toBe(2);
  });

  it('returns zero allocations for a free-shipping coupon', () => {
    const result = allocateCouponDiscount(
      [
        { productId: 'A', lineTotalPaise: 10000 },
        { productId: 'B', lineTotalPaise: 20000 },
      ],
      0,
      null,
    );

    expect(result).toEqual([0, 0]);
  });

  it('rejects discounts exceeding eligible merchandise value', () => {
    expect(() =>
      allocateCouponDiscount(
        [{ productId: 'A', lineTotalPaise: 1000 }],
        1001,
        null,
      ),
    ).toThrow('Coupon discount exceeds eligible item subtotal');
  });
});
