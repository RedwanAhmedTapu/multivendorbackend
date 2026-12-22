import { Router } from 'express';
import { AccountingController } from '../controllers/accounting.controller.ts';
import { AccountingService } from '../services/accounting.services.ts';
import { prisma } from '../config/prisma.ts';
import { authenticateUser, authorizeRoles } from '../middlewares/auth.middleware.ts';
import { blockVendorEmployees } from '../middlewares/permission.middleware.ts';
import { requireFeatureForVendorSide } from '../modules/subscriptions/require-feature.middleware.ts';
import { Decimal } from '@prisma/client/runtime/library';
import { PAYMENT_ENVIRONMENT } from '../config/payment-environment.ts';

const router = Router();
const controller = new AccountingController();
const accountingService = new AccountingService();

// Unified plan gate: a vendor (or vendor staff, who inherit their employer's
// plan) needs the 'accounting' feature on the current subscription; admin-side
// callers pass through. Mounted right after authenticateUser on every route.
const accountingGate = requireFeatureForVendorSide('accounting');

// ============================================
// MIDDLEWARE
// ============================================

// Admin-only middleware.
// S-1 fix (2026-11-07): vendor staff authenticate as role EMPLOYEE **with a
// vendorId** (auth.middleware.ts resolves it from the Employee table). Bare
// authorizeRoles('ADMIN','EMPLOYEE') therefore let ANY vendor's employee
// seed the platform COA, post/reverse vouchers on any entity, and read
// every entity's reports. blockVendorEmployees (the same guard used by the
// courier/admin routers) refuses EMPLOYEE-with-vendorId; admin-side staff
// (EMPLOYEE, vendorId null) keep full access.
const adminOnly = [authorizeRoles('ADMIN', 'EMPLOYEE'), blockVendorEmployees];

// Vendor-only middleware
const vendorOnly = (req: any, res: any, next: any) => {
  // Vendor staff (EMPLOYEE with a vendorId) share the vendor's books.
  if (req.user?.role === 'VENDOR' || (req.user?.role === 'EMPLOYEE' && req.user?.vendorId)) {
    // Ensure vendor can only access their own data
    if (req.query.entityId && req.query.entityId !== req.user.vendorId) {
      return res.status(403).json({ 
        success: false, 
        message: 'Access denied: You can only access your own data' 
      });
    }
    if (req.params.entityId && req.params.entityId !== req.user.vendorId) {
      return res.status(403).json({ 
        success: false, 
        message: 'Access denied: You can only access your own data' 
      });
    }
    const body = (req.body && typeof req.body === 'object' ? req.body : null) as any;
    if (body?.entityId && body.entityId !== req.user.vendorId) {
      return res.status(403).json(
        {
          success: false,
          message: 'Access denied: You can only access your own data'
        }
      );
    }
    next();
  } else {
    res.status(403).json({ 
      success: false, 
      message: 'Access denied: Vendor access required' 
    });
  }
};

// Express 5's `req.query` is a getter that re-parses the URL on EVERY access —
// `req.query.foo = bar` mutates a throwaway object and silently does nothing.
// Shadow it with an own property so controllers see the enforced scope.
const overrideQuery = (req: any, patch: Record<string, string>) => {
  Object.defineProperty(req, 'query', {
    value: { ...(req.query ?? {}), ...patch },
    writable: true,
    configurable: true,
  });
};

// Entity-specific access middleware
// S-1 fix (2026-11-07): an EMPLOYEE with a vendorId is VENDOR STAFF, not
// admin-side — they now take the vendor branch (scoped to their own
// vendorId) instead of the unrestricted admin branch.
const entityAccess = (req: any, res: any, next: any) => {
  const user = req.user;

  if (user.role === 'ADMIN' || (user.role === 'EMPLOYEE' && !user.vendorId)) {
    // Admin / admin-side employee can access all entities
    next();
  } else if (user.role === 'VENDOR' || (user.role === 'EMPLOYEE' && user.vendorId)) {
    // Vendor (or vendor staff) can only access their own entity.
    // req.body is undefined for bodyless requests (GET/DELETE) under
    // Express 5 — guard every access.
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as any;
    const entityId = req.params.entityId || req.query.entityId || body.entityId;

    if (entityId && entityId !== user.vendorId) {
      return res.status(403).json({
        success: false,
        message: 'Access denied: You can only access your own data'
      });
    }

    // Auto-inject vendorId for vendors
    if (req.query.entityType === 'VENDOR' && !req.query.entityId) {
      overrideQuery(req, { entityId: user.vendorId });
    }
    if (body.entityType === 'VENDOR' && !body.entityId && req.body && typeof req.body === 'object') {
      req.body.entityId = user.vendorId;
    }

    next();
  } else {
    res.status(403).json({
      success: false,
      message: 'Access denied: Insufficient permissions'
    });
  }
};

// PHASE 2 BATCH 1C-7A (D3): vendors are HARD-SCOPED to their own accounting
// entity on the voucher-list and financial-report endpoints — regardless of
// any entityId/entityType the client supplies. An explicit attempt to read a
// non-vendor entity is rejected; otherwise the scope is force-overridden.
// Exported for the security regression tests.
//
// S-1 fix (2026-11-07): vendor staff (EMPLOYEE with a vendorId) are clamped
// exactly like vendors — previously only role === 'VENDOR' was scoped, so
// vendor employees sailed through with admin-like freedom. The clamp now
// also covers req.body (POST routes such as /vouchers/manual/vendor), not
// just req.query.
export const vendorOwnEntityScope = (req: any, res: any, next: any) => {
  const role = String(req.user?.role ?? '').toUpperCase();
  const isVendorSide = role === 'VENDOR' || (role === 'EMPLOYEE' && req.user?.vendorId);
  if (isVendorSide) {
    if (req.query.entityType && req.query.entityType !== 'VENDOR') {
      return res.status(403).json({
        success: false,
        message: 'Access denied: Vendors may only access their own accounting entity'
      });
    }
    if (req.body && typeof req.body === 'object' && req.body.entityType && req.body.entityType !== 'VENDOR') {
      return res.status(403).json({
        success: false,
        message: 'Access denied: Vendors may only access their own accounting entity'
      });
    }
    overrideQuery(req, { entityType: 'VENDOR', entityId: req.user.vendorId });
    if (req.body && typeof req.body === 'object') {
      req.body.entityType = 'VENDOR';
      req.body.entityId = req.user.vendorId;
    }
  }
  next();
};

// ============================================
// CHART OF ACCOUNTS SEEDING (Admin only)
// ============================================

// Seed platform's core COA (idempotent, run once at platform setup)
router.post(
  '/chart-of-accounts/seed/platform',
  authenticateUser,
  accountingGate,
  adminOnly,
  controller.seedPlatformCOA
);

// Seed a vendor's core COA (idempotent, run at vendor onboarding)
router.post(
  '/chart-of-accounts/seed/vendor/:vendorId',
  authenticateUser,
  accountingGate,
  adminOnly,
  controller.seedVendorCOA
);

// ============================================
// CHART OF ACCOUNTS ROUTES
// ============================================

// Create new account — admin books or the caller's own vendor books
// (entity scoping is enforced by entityAccess + vendorOwnEntityScope and,
// authoritatively, by validateEntityAccess inside the service).
router.post(
  '/chart-of-accounts',
  authenticateUser,
  accountingGate,
  entityAccess,
  vendorOwnEntityScope,
  controller.createChartOfAccount
);

// Update account — service-level validateEntityAccess restricts vendors to
// their own entity's accounts.
router.put(
  '/chart-of-accounts/:id',
  authenticateUser,
  accountingGate,
  entityAccess,
  controller.updateChartOfAccount
);

// Delete account — same service-level entity enforcement as update.
router.delete(
  '/chart-of-accounts/:id',
  authenticateUser,
  accountingGate,
  entityAccess,
  controller.deleteChartOfAccount
);

// Get chart of accounts (with entity access control)
router.get(
  '/chart-of-accounts',
  authenticateUser,
  accountingGate,
  entityAccess,
  vendorOwnEntityScope,
  controller.getChartOfAccounts
);

// Get single account details
router.get(
  '/chart-of-accounts/:id',
  authenticateUser,
  accountingGate,
  entityAccess,
  controller.getChartOfAccountById
);

// ============================================
// VOUCHER ROUTES
// ============================================

// Create manual voucher (Admin)
router.post(
  '/vouchers/manual',
  authenticateUser,
  accountingGate,
  adminOnly,
  controller.createVoucher
);

// Create manual voucher for vendors
router.post(
  '/vouchers/manual/vendor',
  authenticateUser,
  accountingGate,
  entityAccess,
  vendorOwnEntityScope,
  controller.createVoucher
);

// Get single voucher
router.get(
  '/vouchers/:id',
  authenticateUser,
  accountingGate,
  entityAccess,
  controller.getVoucher
);

// List vouchers with filters
router.get(
  '/vouchers',
  authenticateUser,
  accountingGate,
  entityAccess,
  vendorOwnEntityScope,
  controller.getVouchers
);

// Post voucher (make it permanent) — vendors may post their own entity's
// DRAFT vouchers; postVoucher validates entity access on the voucher itself.
router.post(
  '/vouchers/:id/post',
  authenticateUser,
  accountingGate,
  entityAccess,
  controller.postVoucher
);

// Lock voucher (Admin only)
router.post(
  '/vouchers/:id/lock',
  authenticateUser,
  accountingGate,
  adminOnly,
  controller.lockVoucher
);

// Reverse voucher (financial control: ADMIN only — admin-side EMPLOYEE staff
// are excluded). Payout vouchers are refused inside the service as well.
router.post(
  '/vouchers/:id/reverse',
  authenticateUser,
  accountingGate,
  authorizeRoles('ADMIN'),
  controller.reverseVoucher
);

// Cancel voucher — vendors may cancel their own entity's DRAFT vouchers;
// cancelVoucher validates entity access (and refuses auto vouchers).
router.post(
  '/vouchers/:id/cancel',
  authenticateUser,
  accountingGate,
  entityAccess,
  controller.cancelVoucher
);

// ============================================
// VOUCHER APPROVAL WORKFLOW (Admin/Accountant only)
// (spec: fraud-variant chargeback, ADJ-1 — vouchers held as
// approvalStatus=PENDING can ONLY be posted through this route)
// ============================================

// Approve and post a PENDING voucher
router.post(
  '/vouchers/:id/approve',
  authenticateUser,
  accountingGate,
  adminOnly,
  controller.approveAndPostVoucher
);

// Reject a PENDING voucher
router.post(
  '/vouchers/:id/reject',
  authenticateUser,
  accountingGate,
  adminOnly,
  controller.rejectVoucher
);

// ============================================
// AUTO VOUCHER TRIGGERS (System/Admin only)
// ============================================

// Trigger auto voucher creation
router.post(
  '/auto-voucher/:eventType',
  authenticateUser,
  accountingGate,
  adminOnly,
  controller.triggerAutoVoucher
);

// Purchase order confirmed → triggers purchase voucher
router.post('/webhooks/purchase-created', (_req, res) => {
  // This webhook is intentionally disabled.
  //
  // purchaseService.createPurchaseOrder() creates the PURCHASE voucher
  // atomically inside its $transaction (step 6). Calling this route after
  // createPurchaseOrder would create a duplicate voucher.
  //
  // If you ever need to fire accounting entries for a purchase from an
  // external system that bypasses purchaseService, re-enable this route
  // AND fix getAccountId() to search by code instead of name first.
  res.status(410).json({
    success: false,
    message:
      'This webhook is disabled. purchaseService.createPurchaseOrder() ' +
      'posts the purchase voucher atomically. No separate webhook call is needed.',
  });
});

// Purchase payment recorded
router.post('/webhooks/purchase-payment', (_req, res) => {
  // This webhook is intentionally disabled.
  //
  // Payment vouchers are created by:
  //   - purchaseService.createPurchaseOrder() for upfront payments (step 7)
  //   - purchaseService.payPurchaseDue() for subsequent due payments
  //
  // Both functions handle voucher creation atomically. This endpoint is
  // not needed and would create duplicates if called.
  res.status(410).json({
    success: false,
    message:
      'This webhook is disabled. Payment vouchers are created by ' +
      'purchaseService.createPurchaseOrder() and purchaseService.payPurchaseDue().',
  });
});

// Stock movement events (adjustment / damage / transfer / sell_damage)
// A single endpoint dispatches based on movementType
router.post(
  '/webhooks/stock-movement',
  authenticateUser,
  accountingGate,
  adminOnly,
  async (req: any, res: any) => {
    try {
      const { movementType, ...rest } = req.body;

      const eventMap: Record<string, string> = {
        ADJUSTMENT:  'STOCK_ADJUSTMENT',
        DAMAGE:      'DAMAGE_RECORDED',
        TRANSFER:    'STOCK_TRANSFER',
        SELL_DAMAGE: 'DAMAGE_STOCK_SOLD',
      };

      const eventType = eventMap[movementType];
      if (!eventType) {
        return res.status(400).json({ success: false, message: `No accounting event for movement type: ${movementType}` });
      }

      const result = await controller.triggerAutoVoucher(
        {
          params: { eventType },
          body: {
            ...rest,
            avgCost: rest.avgCost ? new Decimal(rest.avgCost) : undefined,
            saleAmount: rest.saleAmount ? new Decimal(rest.saleAmount) : undefined,
            logisticsCost: rest.logisticsCost ? new Decimal(rest.logisticsCost) : undefined,
          },
        } as any,
        res
      );
    } catch (error: any) {
      res.status(400).json({ success: false, message: error.message });
    }
  }
);

// Webhook endpoint for order confirmation
router.post(
  '/webhooks/order-confirmed',
  authenticateUser,
  accountingGate,
  adminOnly,
  async (req: any, res: any) => {
    try {
      const { orderId, vendorId, customerId, amount, commissionRate } = req.body;
      
      const commissionAmount = new Decimal(amount).times(commissionRate).div(100);
      const netAmount = new Decimal(amount).minus(commissionAmount);

      const result = await controller.triggerAutoVoucher(
        { params: { eventType: 'ORDER_CONFIRMED' }, body: {
          orderId,
          vendorId,
          customerId,
          amount: new Decimal(amount),
          commissionRate: new Decimal(commissionRate),
          commissionAmount,
          netAmount,
        }} as any,
        res
      );
    } catch (error: any) {
      res.status(400).json({ success: false, message: error.message });
    }
  }
);

// Webhook endpoint for payment received
router.post(
  '/webhooks/payment-received',
  authenticateUser,
  accountingGate,
  adminOnly,
  async (req: any, res: any) => {
    try {
      const result = await controller.triggerAutoVoucher(
        { params: { eventType: 'PAYMENT_RECEIVED' }, body: req.body } as any,
        res
      );
    } catch (error: any) {
      res.status(400).json({ success: false, message: error.message });
    }
  }
);

// ============================================
// REPORTING ROUTES
// ============================================

// Trial Balance
router.get(
  '/reports/trial-balance',
  authenticateUser,
  accountingGate,
  entityAccess,
  vendorOwnEntityScope,
  controller.getTrialBalance
);

// Profit & Loss Statement
router.get(
  '/reports/profit-loss',
  authenticateUser,
  accountingGate,
  entityAccess,
  vendorOwnEntityScope,
  controller.getProfitAndLoss
);

// Balance Sheet
router.get(
  '/reports/balance-sheet',
  authenticateUser,
  accountingGate,
  entityAccess,
  vendorOwnEntityScope,
  controller.getBalanceSheet
);

// General Ledger
router.get(
  '/reports/ledger',
  authenticateUser,
  accountingGate,
  entityAccess,
  vendorOwnEntityScope,
  controller.getLedger
);

// Branding profile for printed accounting documents — entity details are
// derived from the authenticated user only (never client-supplied ids).
router.get(
  '/print-profile',
  authenticateUser,
  accountingGate,
  controller.getPrintProfile
);

// Vendor Payable Report (Admin only)
router.get(
  '/reports/vendor-payables',
  authenticateUser,
  accountingGate,
  adminOnly,
  controller.getVendorPayableReport
);

// Account-specific ledger report
router.get(
  '/reports/account-ledger/:accountId',
  authenticateUser,
  accountingGate,
  entityAccess,
  vendorOwnEntityScope,
  async (req, res) => {
    const { accountId } = req.params;
    const { startDate, endDate, page, limit } = req.query;
    
    req.query.accountId = accountId;
    
    await controller.getLedger(req, res);
  }
);

// ============================================
// ACCOUNTING PERIOD ROUTES
// (vendors may create/close periods on their own books — the service
// validates entity access; period closing is bookkeeping-only, posting is
// not period-gated)
// ============================================

// Create accounting period
router.post(
  '/accounting-periods',
  authenticateUser,
  accountingGate,
  entityAccess,
  vendorOwnEntityScope,
  controller.createAccountingPeriod
);

// Close accounting period
router.post(
  '/accounting-periods/:id/close',
  authenticateUser,
  accountingGate,
  entityAccess,
  controller.closeAccountingPeriod
);

// Get accounting periods
router.get(
  '/accounting-periods',
  authenticateUser,
  accountingGate,
  entityAccess,
  vendorOwnEntityScope,
  async (req, res) => {
    try {
      const { entityType, entityId } = req.query;
      
      const periods = await prisma.accountingPeriod.findMany({
        where: {
          entityType: entityType as string,
          entityId: (entityId as string) || null,
        },
        orderBy: [{ startDate: 'desc' }],
      });

      res.json({
        success: true,
        data: periods,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }
);

// ============================================
// AUDIT LOGS (Admin only)
// ============================================

router.get(
  '/audit-logs',
  authenticateUser,
  accountingGate,
  adminOnly,
  controller.getAuditLogs
);

// ============================================
// RECONCILIATION ROUTES (Admin only)
// (spec Phase 10 — §10.1-10.4: drift detection, orphaned vouchers,
// unreversed refunds. These back the settlement batch hard-stop and
// should also be wired into a scheduled reconciliation job.)
// ============================================

router.get(
  '/reconciliation/drift',
  authenticateUser,
  accountingGate,
  adminOnly,
  controller.getDriftReport
);

router.get(
  '/reconciliation/orphaned-vouchers',
  authenticateUser,
  accountingGate,
  adminOnly,
  controller.getOrphanedVouchers
);

router.get(
  '/reconciliation/unreversed-refunds',
  authenticateUser,
  accountingGate,
  adminOnly,
  controller.getUnreversedRefunds
);

// ============================================
// VENDOR-SPECIFIC ROUTES
// ============================================

// Vendor dashboard summary
router.get(
  '/vendor/dashboard',
  authenticateUser,
  accountingGate,
  vendorOnly,
  async (req: any, res: any) => {
    try {
      const vendorId = req.user.vendorId;

      // Get trial balance for vendor
      const trialBalanceReq = { 
        query: { 
          entityType: 'VENDOR', 
          entityId: vendorId 
        } 
      };
      
      // Get profit & loss for current month
      const startOfMonth = new Date();
      startOfMonth.setDate(1);
      startOfMonth.setHours(0, 0, 0, 0);

      const plReq = {
        query: {
          entityType: 'VENDOR',
          entityId: vendorId,
          startDate: startOfMonth.toISOString(),
          endDate: new Date().toISOString(),
        },
      };

      // Get balance sheet
      const bsReq = {
        query: {
          entityType: 'VENDOR',
          entityId: vendorId,
        },
      };

      // Execute reports in parallel
      const [trialBalance, profitLoss, balanceSheet] = await Promise.all([
        new Promise((resolve) => {
          const mockRes = {
            json: (data: any) => resolve(data.data),
            status: () => mockRes,
          };
          controller.getTrialBalance(trialBalanceReq as any, mockRes as any);
        }),
        new Promise((resolve) => {
          const mockRes = {
            json: (data: any) => resolve(data.data),
            status: () => mockRes,
          };
          controller.getProfitAndLoss(plReq as any, mockRes as any);
        }),
        new Promise((resolve) => {
          const mockRes = {
            json: (data: any) => resolve(data.data),
            status: () => mockRes,
          };
          controller.getBalanceSheet(bsReq as any, mockRes as any);
        }),
      ]);

      res.json({
        success: true,
        data: {
          trialBalance,
          profitLoss,
          balanceSheet,
        },
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }
);

// Vendor sales summary
router.get(
  '/vendor/sales-summary',
  authenticateUser,
  accountingGate,
  vendorOnly,
  async (req: any, res: any) => {
    try {
      const vendorId = req.user.vendorId;
      const { startDate, endDate } = req.query;

      // Get sales vouchers
      const vouchers = await prisma.voucher.findMany({
        where: {
          entityType: 'VENDOR',
          entityId: vendorId,
          voucherType: 'SALES',
          status: 'POSTED',
          voucherDate: {
            gte: startDate ? new Date(startDate as string) : undefined,
            lte: endDate ? new Date(endDate as string) : undefined,
          },
        },
        include: {
          ledgerEntries: {
            include: {
              account: true,
            },
          },
        },
        orderBy: [{ voucherDate: 'desc' }],
      });

      const totalSales = vouchers.reduce((sum, v) => {
        return sum.plus(v.totalDebit);
      }, new Decimal(0));

      res.json({
        success: true,
        data: {
          totalSales: totalSales.toString(),
          voucherCount: vouchers.length,
          vouchers,
        },
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }
);

// Vendor payable details
router.get(
  '/vendor/payables',
  authenticateUser,
  accountingGate,
  vendorOnly,
  async (req: any, res: any) => {
    try {
      const vendorId = req.user.vendorId;

      const payable = await prisma.vendorPayable.findUnique({
        where: { vendorId },
      });

      // Get recent payouts
      const payouts = await prisma.voucher.findMany({
        where: {
          entityType: 'VENDOR',
          entityId: vendorId,
          voucherType: 'RECEIPT',
          status: 'POSTED',
        },
        orderBy: [{ voucherDate: 'desc' }],
        take: 10,
        include: {
          ledgerEntries: {
            include: {
              account: true,
            },
          },
        },
      });

      res.json({
        success: true,
        data: {
          summary: payable,
          recentPayouts: payouts,
        },
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }
);

// Vendor commission summary
router.get(
  '/vendor/commissions',
  authenticateUser,
  accountingGate,
  vendorOnly,
  async (req: any, res: any) => {
    try {
      const vendorId = req.user.vendorId;
      const { status, startDate, endDate } = req.query;

      const where: any = { vendorId };
      
      if (status) where.status = status;
      
      if (startDate || endDate) {
        where.createdAt = {};
        if (startDate) where.createdAt.gte = new Date(startDate as string);
        if (endDate) where.createdAt.lte = new Date(endDate as string);
      }

      const commissions = await prisma.commissionRecord.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }],
        take: 50,
      });

      const totalCommission = commissions.reduce((sum, c) => {
        return sum.plus(c.commissionAmount);
      }, new Decimal(0));

      res.json({
        success: true,
        data: {
          totalCommission: totalCommission.toString(),
          commissionCount: commissions.length,
          commissions,
        },
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }
);

// ============================================
// ADMIN DASHBOARD ROUTES
// ============================================

// K4 Phase 2b — CommissionRecord reversal reconciliation.
// For every POSTED platform RETURN voucher: compares the voucher's
// commissionBase (per-item breakdown persisted in lineItemDetails) against
// the total CommissionRecord reversal amount written for that voucher.
// difference = unreconciled commission (snapshot-mismatch exceptions,
// legacy orders without recognized records, or rounding leftovers).
router.get(
  '/admin/commissions/reconciliation',
  authenticateUser,
  accountingGate,
  ...adminOnly,
  async (req: any, res: any) => {
    try {
      const vouchers = await prisma.voucher.findMany({
        where: { eventTrigger: 'RETURNED', entityType: 'ADMIN', status: 'POSTED' },
        orderBy: { createdAt: 'desc' },
        take: 200,
        select: { id: true, orderId: true, vendorId: true, createdAt: true, lineItemDetails: true },
      });
      const voucherIds = vouchers.map((v) => v.id);
      const reversals = voucherIds.length
        ? await prisma.commissionRecord.findMany({
            where: { voucherId: { in: voucherIds }, status: 'REVERSED' },
            select: { voucherId: true, commissionAmount: true, orderItemId: true },
          })
        : [];
      const byVoucher = new Map<string, { total: Decimal; items: Set<string> }>();
      for (const r of reversals) {
        if (!r.voucherId) continue;
        const cur = byVoucher.get(r.voucherId) ?? { total: new Decimal(0), items: new Set<string>() };
        cur.total = cur.total.plus(new Decimal(r.commissionAmount?.toString?.() ?? r.commissionAmount ?? 0).abs());
        if (r.orderItemId) cur.items.add(r.orderItemId);
        byVoucher.set(r.voucherId, cur);
      }
      const rows = vouchers.map((v) => {
        const perItem = (v.lineItemDetails as any)?.commissionReversal;
        const hasSnapshot = Array.isArray(perItem) && perItem.length > 0;
        const voucherBase = hasSnapshot
          ? perItem.reduce((t: Decimal, p: any) => t.plus(new Decimal(p.commission ?? 0)), new Decimal(0)).toDecimalPlaces(2)
          : null;
        const rev = byVoucher.get(v.id);
        const reversedTotal = rev?.total ?? new Decimal(0);
        const difference = voucherBase === null ? null : voucherBase.minus(reversedTotal);
        const reconciliationStatus = !hasSnapshot
          ? 'NO_SNAPSHOT'
          : !rev || reversedTotal.isZero()
            ? 'UNWRITTEN'
            : difference!.abs().lessThan(new Decimal('0.005'))
              ? 'RECONCILED'
              : 'EXCEPTION';
        return {
          voucherId: v.id,
          orderId: v.orderId,
          vendorId: v.vendorId,
          voucherDate: v.createdAt,
          voucherCommissionBase: voucherBase?.toString() ?? null,
          commissionRecordReversalTotal: reversedTotal.toString(),
          difference: difference?.toString() ?? null,
          reconciliationStatus,
          reversedOrderItemIds: rev ? [...rev.items] : [],
        };
      });
      res.json({
        success: true,
        data: {
          vouchers: rows,
          summary: {
            total: rows.length,
            reconciled: rows.filter((r) => r.reconciliationStatus === 'RECONCILED').length,
            exception: rows.filter((r) => r.reconciliationStatus === 'EXCEPTION').length,
            unwritten: rows.filter((r) => r.reconciliationStatus === 'UNWRITTEN').length,
            noSnapshot: rows.filter((r) => r.reconciliationStatus === 'NO_SNAPSHOT').length,
          },
        },
      });
    } catch (error: any) {
      res.status(400).json({ success: false, message: error.message });
    }
  }
);

router.get(
  '/admin/dashboard',
  authenticateUser,
  accountingGate,
  adminOnly,
  async (req: any, res: any) => {
    try {
      // Platform balance sheet
      const bsReq = {
        query: { entityType: 'ADMIN' },
      };

      const balanceSheet = await new Promise((resolve) => {
        const mockRes = {
          json: (data: any) => resolve(data.data),
          status: () => mockRes,
        };
        controller.getBalanceSheet(bsReq as any, mockRes as any);
      });

      // Vendor payables summary
      const vendorPayables = await prisma.vendorPayable.findMany({
        orderBy: [{ balance: 'desc' }],
        take: 10,
      });

      const totalVendorPayables = vendorPayables.reduce((sum, vp) => {
        return sum.plus(vp.balance);
      }, new Decimal(0));

      // Recent transactions
      const recentVouchers = await prisma.voucher.findMany({
        where: {
          entityType: 'ADMIN',
          status: 'POSTED',
        },
        orderBy: [{ createdAt: 'desc' }],
        take: 20,
        include: {
          ledgerEntries: {
            include: {
              account: true,
            },
          },
        },
      });

      // Settlement status
      const pendingSettlements = await prisma.settlementBatch.findMany({
        where: {
          status: 'PENDING',
        },
        orderBy: [{ settlementDate: 'asc' }],
      });

      // Commission summary
      const totalCommissions = await prisma.commissionRecord.aggregate({
        _sum: {
          commissionAmount: true,
        },
        where: {
          status: 'RECOGNIZED',
        },
      });

      res.json({
        success: true,
        data: {
          platformSummary: balanceSheet,
          vendorPayables: {
            totalBalance: totalVendorPayables.toString(),
            vendorCount: vendorPayables.length,
            topVendors: vendorPayables,
          },
          recentTransactions: recentVouchers,
          pendingSettlements,
          commissionSummary: {
            totalCommissions: totalCommissions._sum.commissionAmount?.toString() || '0',
          },
        },
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }
);

// Admin overview dashboard — consolidated ADMIN-book metrics (KPIs, monthly
// trends, commission/AIT, payout paid-vs-pending, position, recent activity).
// Read-only; all entity scoping is implicit (ADMIN books only, adminOnly gate).
router.get(
  '/admin/overview',
  authenticateUser,
  accountingGate,
  adminOnly,
  async (req: any, res: any) => {
    try {
      const { startDate, endDate } = req.query;
      const start = startDate ? new Date(startDate as string) : undefined;
      const end = endDate ? new Date(endDate as string) : undefined;
      if ((start && isNaN(start.getTime())) || (end && isNaN(end.getTime()))) {
        return res.status(400).json({ success: false, message: 'Invalid date range' });
      }
      const data = await accountingService.getAdminOverview(start, end);
      res.json({ success: true, data });
    } catch (error: any) {
      res.status(400).json({ success: false, message: error.message });
    }
  }
);

// Admin - All vendor payables detailed
router.get(
  '/admin/vendor-payables/detailed',
  authenticateUser,
  accountingGate,
  adminOnly,
  async (req: any, res: any) => {
    try {
      const vendorPayables = await prisma.vendorPayable.findMany({
        orderBy: [{ balance: 'desc' }],
      });

      // Get detailed transactions for each vendor
      const detailed = await Promise.all(
        vendorPayables.map(async (vp) => {
          const recentVouchers = await prisma.voucher.findMany({
            where: {
              OR: [
                { entityType: 'VENDOR', entityId: vp.vendorId },
                {
                  AND: [
                    { entityType: 'ADMIN' },
                    {
                      ledgerEntries: {
                        some: {
                          account: {
                            name: { contains: `Vendor Payable - ${vp.vendorId}` },
                          },
                        },
                      },
                    },
                  ],
                },
              ],
              status: 'POSTED',
            },
            orderBy: [{ voucherDate: 'desc' }],
            take: 5,
          });

          return {
            ...vp,
            recentVouchers,
          };
        })
      );

      res.json({
        success: true,
        data: detailed,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }
);

// Admin - Settlement reconciliation
router.get(
  '/admin/settlements',
  authenticateUser,
  accountingGate,
  adminOnly,
  async (req: any, res: any) => {
    try {
      const { status } = req.query;
      
      const where: any = {};
      if (status) where.status = status;

      const settlements = await prisma.settlementBatch.findMany({
        where,
        orderBy: [{ settlementDate: 'desc' }],
        take: 50,
      });

      res.json({
        success: true,
        data: settlements,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }
);

// ============================================
// UTILITY ROUTES
// ============================================

// Health check (public — no auth needed)
router.get('/health', (req, res) => {
  res.json({
    success: true,
    message: 'Accounting service is running',
    paymentEnvironment: PAYMENT_ENVIRONMENT,
    timestamp: new Date().toISOString(),
  });
});

// Get accounting statistics
router.get(
  '/statistics',
  authenticateUser,
  accountingGate,
  entityAccess,
  vendorOwnEntityScope,
  async (req, res) => {
    try {
      const { entityType, entityId } = req.query;

      const voucherCount = await prisma.voucher.count({
        where: {
          entityType: entityType as string,
          entityId: (entityId as string) || null,
        },
      });

      const accountCount = await prisma.chartOfAccount.count({
        where: {
          entityType: entityType as string,
          entityId: (entityId as string) || null,
          isActive: true,
        },
      });

      const ledgerEntryCount = await prisma.ledgerEntry.count({
        where: {
          entityType: entityType as string,
          entityId: (entityId as string) || null,
        },
      });

      res.json({
        success: true,
        data: {
          voucherCount,
          accountCount,
          ledgerEntryCount,
        },
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }
);

export default router;