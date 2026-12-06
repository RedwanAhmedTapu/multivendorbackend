-- 30-minute online payment window.
--
-- ADDITIVE ONLY. Nullable column: existing rows keep NULL (no deadline
-- enforced for orders placed before the window existed; COD orders never
-- get one). New online orders are stamped at creation.
ALTER TABLE "orders" ADD COLUMN "paymentDeadlineAt" TIMESTAMP(3);
