import type { Request, Response } from 'express';
import { AccountingService } from '../services/accounting.services.ts';
import { Decimal } from '@prisma/client/runtime/library';
import { prisma } from '../config/prisma.ts';

const accountingService = new AccountingService();

export class AccountingController {
  // ============================================
  // 0. CHART OF ACCOUNTS SEEDING
  // ============================================

  async seedPlatformCOA(req: Request, res: Response) {
    try {
      const userId = (req as any).user?.rawId || (req as any).user?.id || (req as any).user?.userId;

      const created = await accountingService.seedPlatformCOA(userId);

      res.status(201).json({
        success: true,
        message: `Platform COA seeded successfully (${created.length} new accounts)`,
        data: created,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }

  async seedVendorCOA(req: Request, res: Response) {
    try {
      const { vendorId } = req.params;
      const userId = (req as any).user?.rawId || (req as any).user?.id || (req as any).user?.userId;

      const created = await accountingService.seedVendorCOA(vendorId, userId);

      res.status(201).json({
        success: true,
        message: `Vendor COA seeded successfully (${created.length} new accounts)`,
        data: created,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }

  // ============================================
  // 1. CHART OF ACCOUNTS
  // ============================================

  async createChartOfAccount(req: Request, res: Response) {
    try {
      const userId = (req as any).user?.rawId || (req as any).user?.id || (req as any).user?.userId;

      const data = {
        ...req.body,
        userId,
      };

      const coa = await accountingService.createChartOfAccount(data);

      res.status(201).json({
        success: true,
        message: 'Chart of Account created successfully',
        data: coa,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }

  async updateChartOfAccount(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const userId = (req as any).user?.rawId || (req as any).user?.id || (req as any).user?.userId;

      const updated = await accountingService.updateChartOfAccount(id, req.body, userId);

      res.json({
        success: true,
        message: 'Chart of Account updated successfully',
        data: updated,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }

  async deleteChartOfAccount(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const userId = (req as any).user?.rawId || (req as any).user?.id || (req as any).user?.userId;

      const result = await accountingService.deleteChartOfAccount(id, userId);

      res.json({
        success: true,
        message: result.message,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }

  async getChartOfAccounts(req: Request, res: Response) {
    try {
      const { entityType, entityId } = req.query;

      if (!entityType) {
        return res.status(400).json({
          success: false,
          message: 'entityType is required',
        });
      }

      const accounts = await accountingService.getChartOfAccounts(
        entityType as string,
        entityId as string,
        req.query.includeInactive === 'true' || req.query.includeInactive === '1'
      );

      res.json({
        success: true,
        data: accounts,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }

  async getChartOfAccountById(req: Request, res: Response) {
    try {
      const { id } = req.params;

      const account = await accountingService.getChartOfAccountById(id);

      if (!account) {
        return res.status(404).json({
          success: false,
          message: 'Chart of Account not found',
        });
      }

      // S-6 (2026-11-07): by-id reads must not cross entity boundaries —
      // vendor-side identities (VENDOR, or EMPLOYEE with a vendorId) may only
      // read accounts from their own entity's books. Previously this endpoint
      // had no ownership check at all.
      const role = String((req as any).user?.role ?? '').toUpperCase();
      const user = (req as any).user;
      const isVendorSide = role === 'VENDOR' || (role === 'EMPLOYEE' && user?.vendorId);
      if (isVendorSide && !(account.entityType === 'VENDOR' && account.entityId === user.vendorId)) {
        return res.status(403).json({
          success: false,
          message: 'Access denied: You can only access your own data',
        });
      }

      res.json({
        success: true,
        data: account,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }

  // ============================================
  // 2. VOUCHERS
  // ============================================

  async createVoucher(req: Request, res: Response) {
    try {
      const userId = (req as any).user?.rawId || (req as any).user?.id || (req as any).user?.userId;

      const data = {
        ...req.body,
        createdBy: userId,
        // Manual endpoint: isAuto/eventTrigger are system-only flags. Without
        // this a client could spoof isAuto:true to bypass the closed-period
        // guard (and the auto-voucher lock/cancel protections).
        isAuto: false,
        eventTrigger: undefined,
        skipOpenPeriodCheck: undefined,
      };

      const voucher = await accountingService.createVoucher(data);

      res.status(201).json({
        success: true,
        message: 'Voucher created successfully',
        data: voucher,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }

  async getVoucher(req: Request, res: Response) {
    try {
      const { id } = req.params;

      const voucher = await accountingService.getVoucherById(id);

      if (!voucher) {
        return res.status(404).json({
          success: false,
          message: 'Voucher not found',
        });
      }

      // PHASE 2 BATCH 1C-7A (D3): a vendor may only read vouchers belonging
      // to its own entity — platform vouchers (vendorId null) and other
      // vendors' vouchers are denied regardless of how the id was obtained.
      // S-6 (2026-11-07): vendor staff (EMPLOYEE with a vendorId) get the
      // identical restriction — previously only role VENDOR was checked, so
      // vendor employees could read any voucher by id.
      // 11.6: "not yours" answers with the same 404 as "not found" so the
      // response doesn't disclose that the id exists.
      const role = String((req as any).user?.role ?? '').toUpperCase();
      const user = (req as any).user;
      const isVendorSide = role === 'VENDOR' || (role === 'EMPLOYEE' && user?.vendorId);
      if (isVendorSide && voucher.vendorId !== user.vendorId) {
        return res.status(404).json({
          success: false,
          message: 'Voucher not found',
        });
      }

      res.json({
        success: true,
        data: voucher,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }

  async getVouchers(req: Request, res: Response) {
    try {
      const {
        entityType,
        entityId,
        voucherType,
        status,
        startDate,
        endDate,
        referenceType,
        referenceId,
        page,
        limit,
      } = req.query;

      if (!entityType) {
        return res.status(400).json({
          success: false,
          message: 'entityType is required',
        });
      }

      const filters = {
        entityType: entityType as string,
        entityId: entityId as string,
        voucherType: voucherType as string,
        status: status as string,
        startDate: startDate ? new Date(startDate as string) : undefined,
        endDate: endDate ? new Date(endDate as string) : undefined,
        referenceType: referenceType as string,
        referenceId: referenceId as string,
        page: page ? parseInt(page as string) : undefined,
        limit: limit ? parseInt(limit as string) : undefined,
      };

      const result = await accountingService.getVouchers(filters);

      res.json({
        success: true,
        ...result,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }

  async postVoucher(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const userId = (req as any).user?.rawId || (req as any).user?.id || (req as any).user?.userId;

      const voucher = await accountingService.postVoucher(id, userId);

      res.json({
        success: true,
        message: 'Voucher posted successfully',
        data: voucher,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }

  async lockVoucher(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const userId = (req as any).user?.rawId || (req as any).user?.id || (req as any).user?.userId;

      const voucher = await accountingService.lockVoucher(id, userId);

      res.json({
        success: true,
        message: 'Voucher locked successfully',
        data: voucher,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }

  async reverseVoucher(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const { reason } = req.body;
      const userId = (req as any).user?.rawId || (req as any).user?.id || (req as any).user?.userId;

      if (!reason) {
        return res.status(400).json({
          success: false,
          message: 'Reversal reason is required',
        });
      }

      const result = await accountingService.reverseVoucher(id, reason, userId);

      res.json({
        success: true,
        message: 'Voucher reversed successfully',
        data: result,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }

  async cancelVoucher(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const { reason } = req.body;

      const userId = (req as any).user?.rawId || (req as any).user?.id || (req as any).user?.userId;

      if (!reason || reason.trim() === '') {
        throw new Error('Cancel reason is required');
      }

      const voucher = await accountingService.cancelVoucher(
        id,
        reason,
        userId
      );

      res.json({
        success: true,
        message: 'Voucher cancelled successfully',
        data: voucher,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }

  // ============================================
  // 2.1 VOUCHER APPROVAL WORKFLOW
  // (spec: fraud-variant chargeback, ADJ-1 — vouchers held
  // as approvalStatus=PENDING must go through these, not postVoucher)
  // ============================================

  async approveAndPostVoucher(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const userId = (req as any).user?.rawId || (req as any).user?.id || (req as any).user?.userId;

      const voucher = await accountingService.approveAndPostVoucher(id, userId);

      res.json({
        success: true,
        message: 'Voucher approved and posted successfully',
        data: voucher,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }

  async rejectVoucher(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const { reason } = req.body;
      const userId = (req as any).user?.rawId || (req as any).user?.id || (req as any).user?.userId;

      if (!reason || reason.trim() === '') {
        return res.status(400).json({
          success: false,
          message: 'Rejection reason is required',
        });
      }

      const voucher = await accountingService.rejectVoucher(id, userId, reason);

      res.json({
        success: true,
        message: 'Voucher rejected successfully',
        data: voucher,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }

  // ============================================
  // 3. AUTO VOUCHER TRIGGERS
  // ============================================

  async triggerAutoVoucher(req: Request, res: Response) {
    try {
      const { eventType } = req.params;
      const data = req.body;

      const result = await accountingService.createAutoVoucher(eventType, data);

      res.json({
        success: true,
        message: `Auto voucher created for event: ${eventType}`,
        data: result,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }

  // ============================================
  // 4. REPORTS
  // ============================================

  async getTrialBalance(req: Request, res: Response) {
    try {
      const { entityType, entityId, asOf } = req.query;

      if (!entityType) {
        return res.status(400).json({
          success: false,
          message: 'entityType is required',
        });
      }

      const result = await accountingService.getTrialBalance(
        entityType as string,
        entityId as string,
        asOf ? new Date(asOf as string) : undefined
      );

      res.json({
        success: true,
        data: result,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }

  async getProfitAndLoss(req: Request, res: Response) {
    try {
      const { entityType, entityId, startDate, endDate } = req.query;

      if (!entityType) {
        return res.status(400).json({
          success: false,
          message: 'entityType is required',
        });
      }

      const result = await accountingService.getProfitAndLoss(
        entityType as string,
        entityId as string,
        startDate ? new Date(startDate as string) : undefined,
        endDate ? new Date(endDate as string) : undefined
      );

      res.json({
        success: true,
        data: result,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }

  async getBalanceSheet(req: Request, res: Response) {
    try {
      const { entityType, entityId, asOf } = req.query;

      if (!entityType) {
        return res.status(400).json({
          success: false,
          message: 'entityType is required',
        });
      }

      const result = await accountingService.getBalanceSheet(
        entityType as string,
        entityId as string,
        asOf ? new Date(asOf as string) : undefined
      );

      res.json({
        success: true,
        data: result,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }

  async getLedger(req: Request, res: Response) {
    try {
      const {
        accountId,
        entityType,
        entityId,
        startDate,
        endDate,
        page,
        limit,
      } = req.query;

      if (!entityType) {
        return res.status(400).json({
          success: false,
          message: 'entityType is required',
        });
      }

      const filters = {
        accountId: accountId as string,
        entityType: entityType as string,
        entityId: entityId as string,
        startDate: startDate ? new Date(startDate as string) : undefined,
        endDate: endDate ? new Date(endDate as string) : undefined,
        page: page ? parseInt(page as string) : undefined,
        limit: limit ? parseInt(limit as string) : undefined,
      };

      const result = await accountingService.getLedger(filters);

      res.json({
        success: true,
        ...result,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }

  async getVendorPayableReport(req: Request, res: Response) {
    try {
      const { vendorId } = req.query;

      const result = await accountingService.getVendorPayableReport(
        vendorId as string
      );

      res.json({
        success: true,
        data: result,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }

  // ============================================
  // 5. ACCOUNTING PERIODS
  // ============================================

  async createAccountingPeriod(req: Request, res: Response) {
    try {
      const userId = (req as any).user?.rawId || (req as any).user?.id || (req as any).user?.userId;

      const data = {
        ...req.body,
        startDate: new Date(req.body.startDate),
        endDate: new Date(req.body.endDate),
        userId,
      };

      const period = await accountingService.createAccountingPeriod(data);

      res.status(201).json({
        success: true,
        message: 'Accounting period created successfully',
        data: period,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }

  async closeAccountingPeriod(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const userId = (req as any).user?.rawId || (req as any).user?.id || (req as any).user?.userId;

      const period = await accountingService.closeAccountingPeriod(id, userId);

      res.json({
        success: true,
        message: 'Accounting period closed successfully',
        data: period,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }

  // ============================================
  // 6. AUDIT LOGS
  // ============================================

  async getAuditLogs(req: Request, res: Response) {
    try {
      const {
        entityName,
        entityId,
        action,
        userId,
        startDate,
        endDate,
        page,
        limit,
      } = req.query;

      const filters = {
        entityName: entityName as string,
        entityId: entityId as string,
        action: action as string,
        userId: userId as string,
        startDate: startDate ? new Date(startDate as string) : undefined,
        endDate: endDate ? new Date(endDate as string) : undefined,
        page: page ? parseInt(page as string) : undefined,
        limit: limit ? parseInt(limit as string) : undefined,
      };

      const result = await accountingService.getAuditLogs(filters);

      res.json({
        success: true,
        ...result,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }

  // ============================================
  // 7. RECONCILIATION (Phase 10 — §10.1-10.4)
  // (spec: reconciliation batch job runs these before every
  // settlement bank transfer; also useful as manual audit endpoints)
  // ============================================

  async getDriftReport(req: Request, res: Response) {
    try {
      const result = await accountingService.getDriftReport();

      res.json({
        success: true,
        data: result,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }

  async getOrphanedVouchers(req: Request, res: Response) {
    try {
      const result = await accountingService.getOrphanedVouchers();

      res.json({
        success: true,
        data: result,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }

  async getUnreversedRefunds(req: Request, res: Response) {
    try {
      const result = await accountingService.getUnreversedRefunds();

      res.json({
        success: true,
        data: result,
      });
    } catch (error: any) {
      res.status(400).json({
        success: false,
        message: error.message,
      });
    }
  }

  // Branding for printed accounting documents. Entity details are derived
  // ONLY from the authenticated user (req.user.vendorId) — a vendor or vendor
  // staff member can never fetch another store's details. Platform details
  // come from the active FooterSettings row (same source as the storefront
  // footer); every field may be empty and the print template hides blanks.
  async getPrintProfile(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const isVendorSide = !!user?.vendorId;

      const [platform, vendor] = await Promise.all([
        prisma.footerSettings.findFirst({
          where: { isActive: true },
          select: {
            companyName: true, logoUrl: true, address: true, email: true,
            phone1: true, phone2: true, dbidNumber: true, tradeLicense: true,
          },
        }),
        isVendorSide
          ? prisma.vendor.findUnique({
              where: { id: user.vendorId },
              select: {
                storeName: true, avatar: true, email: true,
                user: { select: { name: true, email: true, phone: true } },
                personalInfo: { select: { taxIdNumber: true, businessRegNo: true, companyName: true } },
                pickupAddress: { select: { detailsAddress: true, city: true, zone: true, area: true } },
              },
            })
          : Promise.resolve(null),
      ]);

      const addr = vendor?.pickupAddress;
      const entityAddress = addr
        ? [addr.detailsAddress, addr.area, addr.zone, addr.city].filter(Boolean).join(", ")
        : null;

      res.json({
        success: true,
        data: {
          entityType: isVendorSide ? "VENDOR" : "ADMIN",
          entity: vendor
            ? {
                name: vendor.storeName || vendor.user?.name || vendor.user?.email || vendor.user?.phone || vendor.email || null,
                legalName: vendor.personalInfo?.companyName ?? null,
                logoUrl: vendor.avatar ?? null,
                address: entityAddress || null,
                phone: vendor.user?.phone ?? null,
                email: vendor.user?.email ?? vendor.email ?? null,
                taxId: vendor.personalInfo?.taxIdNumber ?? null,
                registrationNo: vendor.personalInfo?.businessRegNo ?? null,
              }
            : null,
          platform: platform
            ? {
                name: platform.companyName,
                logoUrl: platform.logoUrl,
                address: platform.address,
                email: platform.email,
                phone: [platform.phone1, platform.phone2].filter(Boolean).join(" / ") || null,
                dbidNumber: platform.dbidNumber || null,
                tradeLicense: platform.tradeLicense || null,
              }
            : null,
        },
      });
    } catch (error: any) {
      res.status(400).json({ success: false, message: error.message });
    }
  }
}