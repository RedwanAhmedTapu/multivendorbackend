-- ad_campaigns_money_chk predates the FIXED_DURATION billing model: it
-- required dailyBudget > 0 AND bidCpc > 0 for EVERY row, so any fixed-duration
-- campaign (which legitimately stores 0 in both CPC fields — pricing lives on
-- AdPackage.price) violated the constraint on insert.
--
-- New rule: the CPC money legs apply only to CPC campaigns; every row still
-- requires non-negative spend and a valid date window.
ALTER TABLE "ad_campaigns" DROP CONSTRAINT "ad_campaigns_money_chk";
ALTER TABLE "ad_campaigns" ADD CONSTRAINT "ad_campaigns_money_chk" CHECK (
  "spentToday" >= 0
  AND ("endAt" IS NULL OR "startAt" < "endAt")
  AND ("billingModel" <> 'CPC'::"AdBillingModel" OR ("dailyBudget" > 0 AND "bidCpc" > 0))
);
