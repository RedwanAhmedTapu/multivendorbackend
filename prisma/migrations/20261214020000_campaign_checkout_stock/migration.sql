-- Campaign checkout stock + programme priority.
-- Additive only: new columns with defaults; existing rows unaffected.

-- Atomic sold-at-campaign-price counter per registration.
ALTER TABLE "campaign_registrations"
    ADD COLUMN "soldQuantity" INTEGER NOT NULL DEFAULT 0;

-- Admin-controlled programme ordering (checkout price precedence).
ALTER TABLE "marketing_campaigns"
    ADD COLUMN "priority" INTEGER NOT NULL DEFAULT 0;

-- Links an order line back to the registration that priced it, so cancel /
-- fail paths can restore soldQuantity exactly once.
ALTER TABLE "order_items"
    ADD COLUMN "campaignRegistrationId" TEXT;

CREATE INDEX "order_items_campaignRegistrationId_idx"
    ON "order_items"("campaignRegistrationId");
