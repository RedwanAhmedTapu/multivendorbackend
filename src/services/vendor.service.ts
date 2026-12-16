// services/vendor.service.ts
import {
  PrismaClient,
  Prisma,
  VendorStatus,
  PayoutStatus,
  OrderStatus,
  DocumentType,
  DocumentVerificationStatus,
  SubscriptionPlan,
  VerificationStatus,
  AccountType,
  BusinessType,
} from "@prisma/client";
import { AccountClass, AccountTypeInAccounting, AccountGroup, AccountNature } from "@prisma/client";
import bcrypt from "bcryptjs";
import type {
  CreateVendorRequest,
  UpdateVendorProfileRequest,
  VendorCommissionRequest,
  VendorPayoutRequest,
  VendorMonthlyChargeRequest,
  VendorOfferRequest,
  VendorFlagRequest,
  VendorFilterQuery,
  VendorWithDetails,
  VendorPerformanceMetrics,
  PayoutSummary,
  FraudDetectionResult,
  BulkCommissionUpdateRequest,
  BulkMonthlyChargeRequest,
  VendorExportOptions,
  VendorPersonalInfoRequest,
  VendorAddressRequest,
  VendorDocumentRequest,
  VendorSubscriptionRequest,
  VendorOnboardingStatus,
  VendorVerificationRequest,
  CompleteVendorProfile,
} from "@/types/vendor.types.ts";
import { deleteFromR2 } from "../lib/cloudflare-r2.ts";
import { PLATFORM_ACCOUNTS, VENDOR_ACCOUNT_TEMPLATE } from "../constants/chartOfAccountTemplates.ts";
import {
  documentRequiresExpiry,
  parseOptionalDate,
} from "../constants/vendor-documents.ts";
import { invalidateVendorProductCaches } from "../config/cache.ts";
import { publishedReviewFilter } from "../modules/product-module/services/product/review-moderation.scope.ts";
import { posSubscriptionService } from "./pos-subscription.service.ts";
import { subscriptionService } from "../modules/subscriptions/subscription.service.ts";
import { notifyAdmins, notifyVendor } from "../lib/notify.ts";
import {
  applyBulkCommission,
  setVendorCommission,
} from "../modules/commission/commission.service.ts";
const prisma = new PrismaClient();

/** Test hook (same pattern as orderServiceDb / paymentServiceDb): this module's own client. */
export const vendorServiceDb = prisma;

/** Asia/Dhaka is a fixed UTC+6 offset (no DST), so quarter bounds are offset math. */
const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;

/**
 * Resolve a `YYYY-Qn` label (default: the current Dhaka quarter) to [from, to)
 * UTC instants. `to` is exclusive so `gte/lt` never double-counts a boundary row.
 */
export function resolveDhakaQuarter(quarter?: string, now: Date = new Date()) {
  const raw = typeof quarter === "string" ? quarter.trim() : "";
  const match = raw ? /^(\d{4})-q([1-4])$/i.exec(raw) : null;
  if (raw && !match) {
    throw Object.assign(new Error("quarter must be in the format YYYY-Q1…Q4"), {
      statusCode: 400,
    });
  }
  const dhakaNow = new Date(now.getTime() + DHAKA_OFFSET_MS);
  const year = match ? Number(match[1]) : dhakaNow.getUTCFullYear();
  const q = match ? Number(match[2]) : Math.floor(dhakaNow.getUTCMonth() / 3) + 1;
  return {
    key: `${year}-Q${q}`,
    from: new Date(Date.UTC(year, (q - 1) * 3, 1) - DHAKA_OFFSET_MS),
    to: new Date(Date.UTC(year, q * 3, 1) - DHAKA_OFFSET_MS),
  };
}

/**
 * Phase 1 S3/P3: a vendor status change alters which products are public
 * (only ACTIVE vendors' products are), so drop the cached public views of
 * this vendor's products. Runs after the status write commits; best-effort —
 * a cache failure never fails the status change (entries expire in ≤5 min).
 */
export async function invalidateVendorPublicCaches(vendorId: string) {
  try {
    const products = await prisma.product.findMany({
      where: { vendorId },
      select: { id: true, slug: true },
    });
    await invalidateVendorProductCaches(vendorId, products);
  } catch (err) {
    console.warn(`[cache] vendor ${vendorId} product cache invalidation failed:`, (err as Error).message);
  }
}

export class VendorService {
  


  // ================================
  // CHART OF ACCOUNTS — created once, only when a vendor is approved/verified.
  // Idempotent: safe to call from multiple approval paths without duplicating.
  // ================================

  private async ensureVendorChartOfAccounts(vendorId: string, tx: any = prisma) {
    for (const acc of VENDOR_ACCOUNT_TEMPLATE) {
      const existing = await tx.chartOfAccount.findFirst({
        where: { code: acc.code, entityType: "VENDOR", entityId: vendorId },
      });
      if (existing) continue;

      await tx.chartOfAccount.create({
        data: {
          code: acc.code,
          name: acc.name,
          accountClass: acc.accountClass,
          accountType: acc.accountType,
          group: acc.group,
          nature: acc.nature,
          entityType: "VENDOR",
          entityId: vendorId,
          isSystem: true,
          isActive: true,
          canDelete: false,
          description: `Auto-created on vendor approval: ${acc.name}`,
        },
      });
    }
  }
// ================================
  // VENDOR CRUD OPERATIONS
  // ================================
  async createVendor(data: CreateVendorRequest) {
    const hashedPassword = await bcrypt.hash(data.password, 10);

    const vendor = await prisma.$transaction(async (tx) => {
      // Create user first
      const user = await tx.user.create({
        data: {
          email: data.email,
          phone: data.phone,
          password: hashedPassword,
          role: "VENDOR",
        },
      });

      // Create vendor with all related records
      const vendor = await tx.vendor.create({
        data: {
          storeName: data.storeName,
          avatar: data.avatar,
          accountType: data.accountType || AccountType.INDIVIDUAL,
          user: {
            connect: { id: user.id },
          },
          // Initialize related records
          personalInfo: data.personalInfo
            ? {
                create: {
                  idNumber: data.personalInfo.idNumber,
                  idName: data.personalInfo.idName,
                  companyName: data.personalInfo.companyName,
                  businessRegNo: data.personalInfo.businessRegNo,
                  taxIdNumber: data.personalInfo.taxIdNumber,
                },
              }
            : undefined,
          pickupAddress: data.address
            ? {
                create: {
                  detailsAddress: data.address.detailsAddress,
                  city: data.address.city,
                  zone: data.address.zone,
                  area: data.address.area,
                },
              }
            : undefined,
          settings: {
            create: {
              emailNotifications: true,
            },
          },
          subscription: {
            create: {
              planType: SubscriptionPlan.FREE,
              isActive: true,
            },
          },
          onboarding: {
            create: {
              personalInfoComplete: !!data.personalInfo,
              addressComplete: !!data.address,
              bankInfoComplete: false,
              documentsComplete: false,
              overallComplete: false,
            },
          },
        },
        include: {
          user: {
            select: {
              id: true,
              email: true,
              phone: true,
              isActive: true,
              isVerified: true,
            },
          },
          personalInfo: true,
          pickupAddress: true,
          settings: true,
          subscription: true,
          onboarding: true,
        },
      });

      // Initialize performance record
      await tx.vendorPerformance.create({
        data: {
          vendorId: vendor.id,
        },
      });

      return vendor;
    });

    // New vendor application — owner-level admin alert (no staff fan-out).
    notifyAdmins({
      type: "SYSTEM",
      title: "New vendor application",
      message: `${vendor.storeName} just signed up and is going through onboarding.`,
      actionUrl: "/admin-dashboard/vendormanage/vendor-approval",
      dedupeKey: `vendor-application:${vendor.id}`,
    }).catch((err) => console.error("vendor-application notification failed:", err));

    return vendor;
  }
  async getVendorById(id: string): Promise<VendorWithDetails | null> {
    try {
      return await prisma.vendor.findUnique({
        where: { id },
        include: {
          // Essential user info
          user: {
            select: {
              id: true,
              email: true,
              phone: true,
              isActive: true,
              isVerified: true,
            },
          },
          // Basic vendor info
          personalInfo: true,
          settings: true,
         commissions: {
          select: {
            id: true,
            categoryId: true,
            rate: true,
            category: {
              select: {
                name: true,  
              },
            },
          },
        },

          // Counts only (no full relations)
          _count: {
            select: {
              products: true,
              orders: true,
              flags: true,
              employees: true,
              documents: true,
              followers: true,
              commissions: true,
              payouts: true,
              adCampaigns: true,
            },
          },
        },
      });
    } catch (error) {
      console.error("Error fetching vendor:", error);
      throw error;
    }
  }

  async getVendors(filters: VendorFilterQuery) {
    const {
      status,
      verificationStatus,
      accountType, 
      search,
      commissionMin,
      commissionMax,
      createdFrom,
      createdTo,
      planType,
      payoutCycle,
      page = 1,
      limit = 10,
      sortBy = "createdAt",
      sortOrder = "desc",
    } = filters;

    const skip = (page - 1) * limit;

    const where: Prisma.VendorWhereInput = {
      ...(status && { status }),
      ...(verificationStatus && { verificationStatus }),
      ...(accountType && { accountType }), // CHANGED: from sellerType to accountType
      ...(search && {
        OR: [
          { storeName: { contains: search, mode: "insensitive" } },
          { user: { email: { contains: search, mode: "insensitive" } } },
          // REMOVED: personalInfo firstName/lastName searches since they're no longer in the schema
          // ADDED: Search in new personal info fields
          {
            personalInfo: { idName: { contains: search, mode: "insensitive" } },
          },
          {
            personalInfo: {
              companyName: { contains: search, mode: "insensitive" },
            },
          },
          {
            personalInfo: {
              businessRegNo: { contains: search, mode: "insensitive" },
            },
          },
        ],
      }),
      // One object: separate spreads would overwrite the same
      // `currentCommissionRate` key, silently dropping the min bound.
      ...((commissionMin !== undefined || commissionMax !== undefined) && {
        currentCommissionRate: {
          ...(commissionMin !== undefined && { gte: commissionMin }),
          ...(commissionMax !== undefined && { lte: commissionMax }),
        },
      }),
      ...(createdFrom && { createdAt: { gte: createdFrom } }),
      ...(createdTo && { createdAt: { lte: createdTo } }),
      // "NONE" is an explicit filter (no relation row), not "no filter".
      ...(planType === "NONE"
        ? { subscription: { is: null } }
        : planType
          ? { subscription: { planType } }
          : {}),
      ...(payoutCycle === "NONE"
        ? { payoutRule: { is: null } }
        : payoutCycle
          ? { payoutRule: { cycle: payoutCycle } }
          : {}),
    };

    const [vendors, total] = await Promise.all([
      prisma.vendor.findMany({
        where,
        skip,
        take: limit,
        orderBy: { [sortBy]: sortOrder },
        include: {
          user: {
            select: {
              id: true,
              email: true,
              phone: true,
              isActive: true,
              isVerified: true,
              // Latest successful sign-in — powers the directory's
              // "Last logged in" column. LoginHistory rows also record
              // failures, so success is filtered explicitly.
              loginHistory: {
                where: { success: true },
                orderBy: { loginAt: "desc" },
                take: 1,
                select: { loginAt: true },
              },
            },
          },
          // Most recent marketplace order — the only other timestamped
          // vendor activity the schema records (there is no session/heartbeat
          // model, so "last active" can only be derived from login + orders).
          orders: {
            orderBy: { createdAt: "desc" },
            take: 1,
            select: { createdAt: true },
          },
          personalInfo: true,
         paymentAccounts: { include: { bankBranch: { include: { bank: true } } } },
          documents: {
            // ADDED: Include documents array
            take: 5, // Limit to recent documents
            orderBy: { createdAt: "desc" },
          },
          pickupAddress: true,
          subscription: true,
          performance: true,
          onboarding: true,
          _count: {
            select: {
              products: true,
              orders: true,
              flags: true,
              documents: true, // ADDED: Count of documents
            },
          },
        },
      }),
      prisma.vendor.count({ where }),
    ]);

    return {
      data: vendors,
      pagination: {
        total,
        page,
        limit,
        pages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Platform-wide quarterly figures for the vendor directory KPIs.
   *
   * GMV = Σ VendorOrder.subtotal for DELIVERED rows bucketed by deliveredAt
   * (the same definition VendorPerformance/grossRevenue use). Platform take =
   * net credit minus debit on the ADMIN "Platform Commission Income" ledger
   * account, so returns and reversals net out and commission VAT stays out
   * (VAT posts to "Output Tax Payable", a different account).
   *
   * LedgerEntry rows are written only when a voucher is posted (drafts live in
   * voucherDraftEntry), so no voucher-status join is needed here.
   *
   * `coverage` is returned so the UI can distinguish "genuinely ৳0" from
   * "no data in this quarter" instead of presenting an empty ledger as revenue.
   */
  async getQuarterInsights(quarter?: string) {
    const range = resolveDhakaQuarter(quarter);
    const commissionCode = PLATFORM_ACCOUNTS.find((a) => a.name === "Platform Commission Income")!.code;

    const [gmv, commissionAccount] = await Promise.all([
      prisma.vendorOrder.aggregate({
        where: { status: "DELIVERED", deliveredAt: { gte: range.from, lt: range.to } },
        _sum: { subtotal: true },
        _count: { _all: true },
      }),
      prisma.chartOfAccount.findFirst({
        where: { entityType: "ADMIN", entityId: null, code: commissionCode },
        select: { id: true },
      }),
    ]);

    let platformTake = new Prisma.Decimal(0);
    let ledgerEntries = 0;
    let ledgerFrom: Date | null = null;
    let ledgerTo: Date | null = null;

    if (commissionAccount) {
      const ledger = await prisma.ledgerEntry.aggregate({
        where: { accountId: commissionAccount.id, entryDate: { gte: range.from, lt: range.to } },
        _sum: { debitAmount: true, creditAmount: true },
        _count: { _all: true },
        _min: { entryDate: true },
        _max: { entryDate: true },
      });
      platformTake = new Prisma.Decimal(ledger._sum.creditAmount ?? 0).minus(ledger._sum.debitAmount ?? 0);
      ledgerEntries = ledger._count._all;
      ledgerFrom = ledger._min.entryDate;
      ledgerTo = ledger._max.entryDate;
    }

    const round2 = (v: Prisma.Decimal | number) => Math.round(Number(v.toString()) * 100) / 100;

    return {
      quarter: {
        key: range.key,
        from: range.from.toISOString(),
        to: range.to.toISOString(),
        toExclusive: true,
      },
      currency: "BDT",
      gmv: round2(gmv._sum.subtotal ?? 0),
      platformTake: round2(platformTake),
      coverage: {
        deliveredOrders: gmv._count._all,
        ledgerEntries,
        ledgerFrom: ledgerFrom ? ledgerFrom.toISOString() : null,
        ledgerTo: ledgerTo ? ledgerTo.toISOString() : null,
      },
    };
  }

  async updateVendorProfile(id: string, data: any) { // data টাইপ আপডেট করে দিন
    const currentVendor = await this.getVendorById(id);
    
    // User এর জন্য আলাদা অবজেক্ট তৈরি করছি
    const userData: any = {};
    if (data.email !== undefined) userData.email = data.email;
    if (data.phone !== undefined) userData.phone = data.phone;

    const vendor = await prisma.vendor.update({
      where: { id },
      data: {
        storeName: data.storeName,
        avatar: data.avatar,
        accountType: data.accountType,
        businessType: data.businessType,
        status: data.status,
        
        // এখানে User মডেলটি নেস্টেড আপডেট করা হচ্ছে
        ...(Object.keys(userData).length > 0 && {
          user: {
            update: userData
          }
        })
      },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            phone: true,
            isActive: true,
            isVerified: true,
          },
        },
        personalInfo: true,
        paymentAccounts: { include: { bankBranch: { include: { bank: true } } } },
        pickupAddress: true,
      },
    });

    if (data.status !== undefined && data.status !== currentVendor?.status) {
      await invalidateVendorPublicCaches(id);
    }
    return vendor;
}

  async updateVendorStatus(id: string, status: VendorStatus) {
  const updated = await prisma.$transaction(async (tx) => {
    const vendor = await tx.vendor.update({
      where: { id },
      data: { status },
    });

    // Create the vendor's standard chart-of-accounts the first time it
    // becomes ACTIVE — idempotent, so re-approving or re-activating later
    // won't duplicate accounts.
    if (status === VendorStatus.ACTIVE) {
      await this.ensureVendorChartOfAccounts(id, tx);
      // One-time POS trial (only if the admin enabled the trial policy);
      // re-approval never grants a second one (PosTrialGrant PK = vendorId).
      await posSubscriptionService.grantTrialOnApproval(tx, id, "VENDOR_APPROVAL");
      // Unified automatic trial (admin-configured plan/days). Same transaction,
      // so an approval never leaves a half-granted trial; idempotent per vendor.
      await subscriptionService().grantAutoTrial(id, { tx, origin: "Vendor approval" });
    }

    return vendor;
  });
  await invalidateVendorPublicCaches(id);
  return updated;
}

  async deleteVendor(id: string) {
    return await prisma.$transaction(async (tx) => {
      const vendor = await tx.vendor.findUnique({
        where: { id },
        include: { user: true },
      });

      if (!vendor) {
        throw new Error("Vendor not found");
      }

      await tx.vendor.delete({
        where: { id },
      });

      if (vendor.user) {
        await tx.user.delete({
          where: { id: vendor.user.id },
        });
      }

      return { message: "Vendor deleted successfully" };
    });
  }

  // ================================
  // PERSONAL INFO MANAGEMENT
  // ================================

  async createOrUpdatePersonalInfo(
    vendorId: string,
    data: VendorPersonalInfoRequest
  ) {
    const result = await prisma.$transaction(async (tx) => {
      // First get vendor to check account type
      const vendor = await tx.vendor.findUnique({
        where: { id: vendorId },
        select: { accountType: true },
      });

      if (!vendor) {
        throw new Error("Vendor not found");
      }

      const personalInfo = await tx.vendorPersonalInfo.upsert({
        where: { vendorId },
        update: {
          // Individual-specific fields
          idNumber: data.idNumber,
          idName: data.idName,
          // Business-specific fields
          companyName: data.companyName,
          businessRegNo: data.businessRegNo,
          taxIdNumber: data.taxIdNumber,
        },
        create: {
          vendorId,
          // Individual-specific fields
          idNumber: data.idNumber,
          idName: data.idName,
          // Business-specific fields
          companyName: data.companyName,
          businessRegNo: data.businessRegNo,
          taxIdNumber: data.taxIdNumber,
        },
      });

      // Validate required fields based on account type
      if (vendor.accountType === "INDIVIDUAL") {
        if (!data.idNumber || !data.idName) {
          throw new Error(
            "ID number and ID name are required for individual accounts"
          );
        }
      } else if (vendor.accountType === "BUSINESS") {
        if (!data.companyName || !data.businessRegNo) {
          throw new Error(
            "Company name and business registration number are required for business accounts"
          );
        }
      }

      // Update onboarding progress
      await tx.vendorOnboardingChecklist.upsert({
        where: { vendorId },
        update: {
          personalInfoComplete: true,
          overallComplete: await this.calculateOverallCompletion(tx, vendorId),
        },
        create: {
          vendorId,
          personalInfoComplete: true,
          addressComplete: false,
          bankInfoComplete: false,
          documentsComplete: false,
          overallComplete: false,
        },
      });

      return personalInfo;
    });
    this.maybeNotifyOnboardingComplete(vendorId);
    return result;
  }

  async getPersonalInfo(vendorId: string) {
    return await prisma.vendorPersonalInfo.findUnique({
      where: { vendorId },
    });
  }

  async deletePersonalInfo(vendorId: string) {
    return await prisma.vendorPersonalInfo.delete({
      where: { vendorId },
    });
  }

  // UPDATED: Complete vendor profile
  async getCompleteVendorProfile(
    vendorId: string
  ): Promise<CompleteVendorProfile | null> {
   

    try {

      const result = await prisma.vendor.findUnique({
        where: { id: vendorId },
        include: {
          user: {
            select: {
              id: true,
              email: true,
              phone: true,
              isActive: true,
              isVerified: true,
            },
          },
          personalInfo: true,
          paymentAccounts: { include: { bankBranch: { include: { bank: true } } } },
          documents: true, 
          pickupAddress: true,
          settings: true,
          subscription: true,
          onboarding: true,
          performance: true,
          _count: {
            select: {
              products: true,
              orders: true,
              flags: true,
            },
          },
        },
      });

     
      return result as CompleteVendorProfile | null;
    } catch (error: any) {
      console.error("❌ [DEBUG] Error in getCompleteVendorProfile:", error);
      console.error("❌ [DEBUG] Error message:", error.message);
      console.error("❌ [DEBUG] Error stack:", error.stack);
      throw error;
    }
  }

  // ================================
  // ADDRESS MANAGEMENT
  // ================================

  async createOrUpdateAddress(vendorId: string, data: VendorAddressRequest) {
    const result = await prisma.$transaction(async (tx) => {
      const address = await tx.vendorAddress.upsert({
        where: { vendorId },
        update: {
          detailsAddress: data.detailsAddress,
          city: data.city,
          zone: data.zone,
          area: data.area,
        },
        create: {
          vendorId,
          detailsAddress: data.detailsAddress,
          city: data.city,
          zone: data.zone,
          area: data.area,
        },
      });

      // Update onboarding progress
      await tx.vendorOnboardingChecklist.upsert({
        where: { vendorId },
        update: {
          addressComplete: true,
          overallComplete: await this.calculateOverallCompletion(tx, vendorId),
        },
        create: {
          vendorId,
          personalInfoComplete: false,
          addressComplete: true,
          bankInfoComplete: false,
          documentsComplete: false,
          overallComplete: false,
        },
      });

      return address;
    });
    this.maybeNotifyOnboardingComplete(vendorId);
    return result;
  }

  async getAddress(vendorId: string) {
    return await prisma.vendorAddress.findUnique({
      where: { vendorId },
    });
  }

  // ================================
  // BANK INFO MANAGEMENT
  // ================================

  

 

  // ================================
  // DOCUMENT MANAGEMENT - UPDATED
  // ================================

  async uploadDocument(vendorId: string, data: VendorDocumentRequest) {
    const result = await prisma.$transaction(async (tx) => {
      // Check if vendor exists and get account type
      const vendor = await tx.vendor.findUnique({
        where: { id: vendorId },
        select: { accountType: true },
      });

      if (!vendor) {
        throw new Error("Vendor not found");
      }

      // Validate document type based on account type
      if (vendor.accountType === "INDIVIDUAL") {
        const validIndividualTypes = [
          "NATIONAL_ID_FRONT",
          "NATIONAL_ID_BACK",
          "PASSPORT_FRONT",
          "PASSPORT_BACK",
        ];
        if (!validIndividualTypes.includes(data.type)) {
          throw new Error("Invalid document type for individual account");
        }
      } else if (vendor.accountType === "BUSINESS") {
        const validBusinessTypes = [
          "NATIONAL_ID_FRONT",
          "NATIONAL_ID_BACK",
          "PASSPORT_FRONT",
          "PASSPORT_BACK",
          "TRADE_LICENSE",
          "RJSC_REGISTRATION",
          "TIN_CERTIFICATE",
          "VAT_CERTIFICATE",
          "OTHER",
        ];
        if (!validBusinessTypes.includes(data.type)) {
          throw new Error("Invalid document type for business account");
        }
      }

      // Check if document of this type already exists
      const existingDocument = await tx.vendorDocument.findFirst({
        where: {
          vendorId,
          type: data.type as any,
        },
      });

      // Phase 1.5: the upload request no longer carries a validity window.
      // expiresAt is set only by the admin verification decision, so a vendor
      // cannot blanket-apply one date to a whole batch.
      if (existingDocument) {
        // Delete old file from R2
        try {
          const oldKey = this.extractKeyFromUrl(existingDocument.filePath);
          if (oldKey) {
            await deleteFromR2(oldKey);
          }
        } catch (deleteError) {
          console.error("Failed to delete old document:", deleteError);
        }

        // Update existing document
        const updatedDocument = await tx.vendorDocument.update({
          where: { id: existingDocument.id },
          data: {
            title: data.title,
            filePath: data.filePath,
            verificationStatus: data.verificationStatus || "PENDING",
            updatedAt: new Date(),
          },
        });

        return updatedDocument;
      }

      // Create new document
      const document = await tx.vendorDocument.create({
        data: {
          vendorId,
          type: data.type as any,
          title: data.title,
          filePath: data.filePath,
          verificationStatus: data.verificationStatus || "PENDING",
        },
      });

      // Check if all required documents are uploaded
      const requiredDocumentsComplete =
        await this.checkRequiredDocumentsComplete(
          tx,
          vendorId,
          vendor.accountType
        );

      if (requiredDocumentsComplete) {
        await tx.vendorOnboardingChecklist.upsert({
          where: { vendorId },
          update: {
            documentsComplete: true,
            overallComplete: await this.calculateOverallCompletion(
              tx,
              vendorId
            ),
          },
          create: {
            vendorId,
            personalInfoComplete: false,
            addressComplete: false,
            bankInfoComplete: false,
            documentsComplete: true,
            overallComplete: false,
          },
        });
      }

      return document;
    });
    this.maybeNotifyOnboardingComplete(vendorId);
    return result;
  }
  // Helper: Extract key from R2 URL
  private extractKeyFromUrl(url: string): string | null {
    try {
      if (!url) return null;

      if (url.includes(process.env.R2_PUBLIC_DOMAIN!)) {
        return url.replace(`${process.env.R2_PUBLIC_DOMAIN!}/`, "");
      } else if (url.includes(process.env.R2_ENDPOINT!)) {
        return url.replace(
          `${process.env.R2_ENDPOINT!}/${process.env.R2_BUCKET_NAME!}/`,
          ""
        );
      }
      return url;
    } catch (error) {
      console.error("Error extracting key from URL:", error);
      return null;
    }
  }

  // UPDATED: Check if all required documents are uploaded based on account type
  private async checkRequiredDocumentsComplete(
    tx: any,
    vendorId: string,
    accountType: AccountType
  ): Promise<boolean> {
    const documents = await tx.vendorDocument.findMany({
      where: { vendorId },
      select: { type: true },
    });

    const uploadedTypes = documents.map((doc) => doc.type);

    if (accountType === "INDIVIDUAL") {
      // For individual: need either NID front+back OR Passport front+back
      const hasNID =
        uploadedTypes.includes("NATIONAL_ID_FRONT") &&
        uploadedTypes.includes("NATIONAL_ID_BACK");
      const hasPassport =
        uploadedTypes.includes("PASSPORT_FRONT") &&
        uploadedTypes.includes("PASSPORT_BACK");

      return hasNID || hasPassport;
    } else if (accountType === "BUSINESS") {
      // For business: at least one business document is required
      const businessDocumentTypes = [
        "TRADE_LICENSE",
        "RJSC_REGISTRATION",
        "TIN_CERTIFICATE",
        "VAT_CERTIFICATE",
      ];
      return uploadedTypes.some((type) => businessDocumentTypes.includes(type));
    }

    return false;
  }

  // UPDATED: Get required document types based on account type
  async getRequiredDocumentTypes(vendorId: string) {
    const vendor = await prisma.vendor.findUnique({
      where: { id: vendorId },
      select: { accountType: true },
    });

    if (!vendor) {
      throw new Error("Vendor not found");
    }

    if (vendor.accountType === "INDIVIDUAL") {
      return {
        required: [
          { type: "NATIONAL_ID_FRONT", label: "National ID Front" },
          { type: "NATIONAL_ID_BACK", label: "National ID Back" },
        ],
        alternatives: [
          { type: "PASSPORT_FRONT", label: "Passport Front" },
          { type: "PASSPORT_BACK", label: "Passport Back" },
        ],
      };
    } else {
      return {
        required: [{ type: "TRADE_LICENSE", label: "Trade License" }],
        alternatives: [
          { type: "RJSC_REGISTRATION", label: "RJSC Registration" },
          { type: "TIN_CERTIFICATE", label: "TIN Certificate" },
          { type: "VAT_CERTIFICATE", label: "VAT Certificate" },
        ],
      };
    }
  }

  async getDocuments(vendorId: string) {
    return await prisma.vendorDocument.findMany({
      where: { vendorId },
      orderBy: { createdAt: "desc" },
    });
  }

  async updateDocumentStatus(
    documentId: string,
    status: DocumentVerificationStatus,
    rejectionReason?: string,
    validity?: { issuedAt?: string | null; expiresAt?: string | null },
  ) {
    const document = await prisma.vendorDocument.findUnique({
      where: { id: documentId },
      select: { type: true, expiresAt: true },
    });
    if (!document) {
      throw Object.assign(new Error("Document not found"), { statusCode: 404 });
    }

    const issuedAt = parseOptionalDate(validity?.issuedAt);
    const expiresAt = parseOptionalDate(validity?.expiresAt);
    const effectiveExpiry =
      expiresAt !== undefined ? expiresAt : document.expiresAt;

    // Time-boxed document types cannot be approved without a validity date.
    if (
      status === "APPROVED" &&
      documentRequiresExpiry(document.type) &&
      !effectiveExpiry
    ) {
      throw Object.assign(
        new Error(
          `${document.type} requires an expiry date before it can be approved`,
        ),
        { statusCode: 422 },
      );
    }

    return await prisma.vendorDocument.update({
      where: { id: documentId },
      data: {
        verificationStatus: status,
        rejectionReason: rejectionReason,
        ...(issuedAt !== undefined ? { issuedAt } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      },
    });
  }

  /**
   * Vendor self-service: set the expiry date on one of their own documents.
   * Restricted to document types configured as requiring an expiry
   * (TRADE_LICENSE, VAT_CERTIFICATE). Only `expiresAt` is touched — the
   * verificationStatus lifecycle stays admin-owned.
   */
  async updateDocumentExpiry(
    vendorId: string,
    documentId: string,
    expiresAt: string,
  ) {
    const document = await prisma.vendorDocument.findUnique({
      where: { id: documentId },
      select: { vendorId: true, type: true },
    });
    if (!document || document.vendorId !== vendorId) {
      throw Object.assign(new Error("Document not found"), { statusCode: 404 });
    }
    if (!documentRequiresExpiry(document.type)) {
      throw Object.assign(
        new Error(`${document.type} does not require an expiry date`),
        { statusCode: 400 },
      );
    }
    const parsed = parseOptionalDate(expiresAt);
    if (!(parsed instanceof Date)) {
      throw Object.assign(new Error("Invalid expiry date"), { statusCode: 400 });
    }
    if (parsed.getTime() <= Date.now()) {
      throw Object.assign(
        new Error("Expiry date must be in the future"),
        { statusCode: 400 },
      );
    }
    return await prisma.vendorDocument.update({
      where: { id: documentId },
      data: { expiresAt: parsed },
    });
  }

  /** ownerVendorId (a VENDOR caller's own id) scopes the delete: another
   *  vendor's document is reported as not found. ADMIN passes none. */
  async deleteDocument(documentId: string, ownerVendorId?: string) {
    return await prisma.$transaction(async (tx) => {
      const document = await tx.vendorDocument.findUnique({
        where: { id: documentId },
      });

      if (!document || (ownerVendorId !== undefined && document.vendorId !== ownerVendorId)) {
        throw Object.assign(new Error("Document not found"), { statusCode: 404 });
      }

      // Delete from R2
      try {
        const key = this.extractKeyFromUrl(document.filePath);
        if (key) {
          await deleteFromR2(key);
        }
      } catch (deleteError) {
        console.error("Failed to delete from R2:", deleteError);
      }

      // Delete from database
      await tx.vendorDocument.delete({
        where: { id: documentId },
      });

      return document;
    });
  }

  // UPDATED: Calculate overall completion
  private async calculateOverallCompletion(
    tx: any,
    vendorId: string
  ): Promise<boolean> {
    const checklist = await tx.vendorOnboardingChecklist.findUnique({
      where: { vendorId },
      select: {
        personalInfoComplete: true,
        addressComplete: true,
        bankInfoComplete: true,
        documentsComplete: true,
      },
    });

    if (!checklist) {
      return false;
    }

    return (
      checklist.personalInfoComplete &&
      checklist.addressComplete &&
      checklist.bankInfoComplete &&
      checklist.documentsComplete
    );
  }

  /**
   * Fire-and-forget admin alert the first time a vendor's onboarding checklist
   * reports overallComplete. The all-time dedupeKey means repeat profile edits
   * never re-notify; requestReVerification covers post-rejection resubmission.
   */
  private maybeNotifyOnboardingComplete(vendorId: string) {
    (async () => {
      const checklist = await prisma.vendorOnboardingChecklist.findUnique({
        where: { vendorId },
        select: { overallComplete: true },
      });
      if (!checklist?.overallComplete) return;
      const vendor = await prisma.vendor.findUnique({
        where: { id: vendorId },
        select: { storeName: true, verificationStatus: true },
      });
      if (!vendor || vendor.verificationStatus === "VERIFIED") return;
      await notifyAdmins({
        type: "SECURITY",
        title: "Vendor ready for verification",
        message: `${vendor.storeName ?? "A vendor"} completed onboarding and is ready for review.`,
        actionUrl: "/admin-dashboard/vendormanage/vendor-approval",
        dedupeKey: `vendor-ready:${vendorId}`,
        dedupeWindowMs: null,
      });
    })().catch((err) => console.error("vendor-ready notification failed:", err));
  }

  // ================================
  // SUBSCRIPTION MANAGEMENT
  // ================================

  async createOrUpdateSubscription(
    vendorId: string,
    data: VendorSubscriptionRequest
  ) {
    return await prisma.vendorSubscription.upsert({
      where: { vendorId },
      update: {
        planType: data.planType,
        isActive: data.isActive,
      },
      create: {
        vendorId,
        planType: data.planType,
        isActive: data.isActive,
      },
    });
  }

  async getSubscription(vendorId: string) {
    return await prisma.vendorSubscription.findUnique({
      where: { vendorId },
    });
  }

  async cancelSubscription(vendorId: string) {
    return await prisma.vendorSubscription.update({
      where: { vendorId },
      data: {
        isActive: false,
      },
    });
  }

  // ================================
  // ONBOARDING MANAGEMENT
  // ================================

  async getOnboardingStatus(
    vendorId: string
  ): Promise<VendorOnboardingStatus | null> {
    return await prisma.vendorOnboardingChecklist.findUnique({
      where: { vendorId },
    });
  }

  // ================================
  // SETTINGS MANAGEMENT
  // ================================

  async getSettings(vendorId: string) {
    return await prisma.vendorSettings.findUnique({
      where: { vendorId },
    });
  }

  async updateSettings(vendorId: string, emailNotifications: boolean) {
    return await prisma.vendorSettings.upsert({
      where: { vendorId },
      update: {
        emailNotifications,
      },
      create: {
        vendorId,
        emailNotifications,
      },
    });
  }

  // ================================
  // VERIFICATION MANAGEMENT
  // ================================

 

  async rejectVendor(vendorId: string, rejectionReason: string) {
    return await prisma.vendor.update({
      where: { id: vendorId },
      data: {
        verificationStatus: VerificationStatus.REJECTED,
        rejectedAt: new Date(),
        rejectionReason,
      },
    });
  }

 /**
 * Update verification status
 */
async updateVerificationStatus(
  vendorId: string, 
  status: VerificationStatus
) {
  return await prisma.vendor.update({
    where: { id: vendorId },
    data: {
      verificationStatus: status,
      ...(status === 'UNDER_REVIEW' && { 
        rejectedAt: null,
        rejectionReason: null 
      })
    },
    include: {
      user: {
        select: {
          id: true,
          email: true,
          phone: true,
        }
      },
      personalInfo: true,
      documents: true
    }
  });
}

/**
 * Verify vendor - approve documents and activate account
 */
async verifyVendor(vendorId: string, approvedBy?: string) {
  const verified = await prisma.$transaction(async (tx) => {
    const vendor = await tx.vendor.findUnique({
      where: { id: vendorId },
      include: {
        documents: true,
        onboarding: true,
        personalInfo: true,
        paymentAccounts: { include: { bankBranch: { include: { bank: true } } } },
        pickupAddress: true
      }
    });

    if (!vendor) {
      throw new Error('Vendor not found');
    }

    if (!vendor.onboarding?.overallComplete) {
      throw new Error('Vendor must complete all onboarding steps before verification');
    }

    if (!vendor.documents || vendor.documents.length === 0) {
      throw new Error('No documents uploaded for verification');
    }

    await tx.vendorDocument.updateMany({
      where: { vendorId },
      data: { verificationStatus: 'APPROVED' }
    });

    const updatedVendor = await tx.vendor.update({
      where: { id: vendorId },
      data: {
        verificationStatus: VerificationStatus.VERIFIED,
        verifiedAt: new Date(),
        status: VendorStatus.ACTIVE,
        rejectedAt: null,
        rejectionReason: null
      },
      include: {
        user: true,
        personalInfo: true,
        documents: true,
        onboarding: true
      }
    });

    // Vendor is now ACTIVE — create their standard chart-of-accounts.
    // Idempotent: won't duplicate if updateVendorStatus already ran this.
    await this.ensureVendorChartOfAccounts(vendorId, tx);

    // One-time POS trial (policy-gated, at most once per vendor — rejection
    // followed by re-verification finds the existing grant and does nothing).
    await posSubscriptionService.grantTrialOnApproval(tx, vendorId, "VENDOR_VERIFICATION");
    // Unified automatic trial: one per vendor, in this same transaction.
    await subscriptionService().grantAutoTrial(vendorId, { tx, origin: "Vendor verification" });

    return updatedVendor;
  });
  await invalidateVendorPublicCaches(vendorId);

  notifyVendor(vendorId, {
    type: "SECURITY",
    title: "Account verified",
    message: "Congratulations! Your vendor account has been verified and is now active.",
    actionUrl: "/vendor-dashboard",
    dedupeKey: `vendor-verified:${vendorId}`,
    dedupeWindowMs: null,
  }).catch((err) => console.error("vendor-verified notification failed:", err));

  return verified;
}

/**
 * Reject vendor verification with reason
 */
async rejectVendorVerification(vendorId: string, rejectionReason: string) {
  const vendor = await prisma.$transaction(async (tx) => {
    // Update vendor status
    const vendor = await tx.vendor.update({
      where: { id: vendorId },
      data: {
        verificationStatus: VerificationStatus.REJECTED,
        rejectedAt: new Date(),
        rejectionReason,
        verifiedAt: null
      },
      include: {
        user: true,
        personalInfo: true,
        documents: true
      }
    });

    // Update document status to REJECTED
    await tx.vendorDocument.updateMany({
      where: { vendorId },
      data: {
        verificationStatus: 'REJECTED'
      }
    });

    return vendor;
  });

  notifyVendor(vendorId, {
    type: "SECURITY",
    title: "Verification rejected",
    message: `Your vendor verification was rejected. Reason: ${rejectionReason}`,
    actionUrl: "/vendor-dashboard/vendor-info",
    dedupeKey: `vendor-rejected:${vendorId}:${rejectionReason}`,
  }).catch((err) => console.error("vendor-rejected notification failed:", err));

  return vendor;
}

/**
 * Suspend vendor verification (e.g., expired documents, fraud suspicion)
 */
async suspendVendorVerification(vendorId: string, reason?: string) {
  const suspended = await prisma.vendor.update({
    where: { id: vendorId },
    data: {
      verificationStatus: VerificationStatus.SUSPENDED,
      rejectionReason: reason || 'Verification suspended by admin',
      status: VendorStatus.SUSPENDED // Also suspend vendor operations
    },
    include: {
      user: true,
      personalInfo: true,
      documents: true
    }
  });
  await invalidateVendorPublicCaches(vendorId);

  notifyVendor(vendorId, {
    type: "SECURITY",
    title: "Account suspended",
    message: reason || 'Your vendor account verification has been suspended. Please contact support.',
    actionUrl: "/vendor-dashboard",
    dedupeKey: `vendor-suspended:${vendorId}:${reason ?? ""}`,
  }).catch((err) => console.error("vendor-suspended notification failed:", err));

  return suspended;
}

/**
 * Request re-verification after rejection
 */
async requestReVerification(vendorId: string) {
  const updatedVendor = await prisma.$transaction(async (tx) => {
    const vendor = await tx.vendor.findUnique({
      where: { id: vendorId },
      include: {
        onboarding: true,
        documents: true
      }
    });

    if (!vendor) {
      throw new Error('Vendor not found');
    }

    // Only rejected or suspended vendors can request re-verification
    if (!['REJECTED', 'SUSPENDED'].includes(vendor.verificationStatus)) {
      throw new Error('Only rejected or suspended vendors can request re-verification');
    }

    // Check if vendor has updated required information
    if (!vendor.onboarding?.overallComplete) {
      throw new Error('Please complete all required information before requesting re-verification');
    }

    // Reset verification status
    const updatedVendor = await tx.vendor.update({
      where: { id: vendorId },
      data: {
        verificationStatus: VerificationStatus.PENDING,
        rejectedAt: null,
        rejectionReason: null,
        verifiedAt: null
      },
      include: {
        user: true,
        personalInfo: true,
        documents: true
      }
    });

    // Reset document statuses to PENDING
    await tx.vendorDocument.updateMany({
      where: { vendorId },
      data: {
        verificationStatus: 'PENDING'
      }
    });

    return updatedVendor;
  });

  notifyAdmins({
    type: "SECURITY",
    title: "Re-verification requested",
    message: `${updatedVendor.storeName ?? "A vendor"} requested re-verification after updating their documents.`,
    actionUrl: "/admin-dashboard/vendormanage/vendor-approval",
    dedupeKey: `vendor-reverify:${vendorId}:${Date.now()}`,
  }).catch((err) => console.error("vendor-reverify notification failed:", err));

  return updatedVendor;
}

  // ================================
  // COMMISSION MANAGEMENT (UPDATED)
  // ================================

 async setCommissionRate(vendorId: string, data: VendorCommissionRequest) {
  // Delegates to the commission module: percent validation, vendor-wide
  // findFirst create/update (H-01), history + AuditLog (H-04).
  await setVendorCommission({
    vendorId,
    categoryId: data.categoryId || null,
    rate: data.rate,
    note: (data as any).note ?? null,
  });
  return { success: true, message: "Commission rate set successfully" };
}


  async getCommissionHistory(vendorId: string, categoryId?: string) {
    return await prisma.vendorCommission.findMany({
      where: {
        vendorId,
        ...(categoryId ? { categoryId } : {}), 
      },
      include: { category: true },
      orderBy: { createdAt: "desc" },
    });
  }

 async bulkUpdateCommissions(data: BulkCommissionUpdateRequest) {
  // Legacy contract kept (vendorIds + optional categoryId + percent rate).
  // The broken note/effectiveFrom writes (unknown schema fields) are gone.
  const existing = await prisma.vendor.findMany({
    where: { id: { in: data.vendorIds } },
    select: { id: true },
  });
  const existingIds = new Set(existing.map((v) => v.id));
  const missingIds = data.vendorIds.filter((id) => !existingIds.has(id));
  if (missingIds.length > 0) {
    throw new Error(`Invalid vendorId(s): ${missingIds.join(", ")}`);
  }

  const result = await applyBulkCommission(
    {
      vendorIds: data.vendorIds,
      target: data.categoryId ? "CATEGORIES" : "ALL",
      categoryIds: data.categoryId ? [data.categoryId] : [],
      mode: "FIXED",
      value: data.rate,
      note: data.note ?? null,
    },
    null,
  );
  return { updated: result.updated };
}


  // ================================
  // PAYOUT MANAGEMENT
  // ================================

  async createPayout(vendorId: string, data: VendorPayoutRequest) {
    return await prisma.vendorPayout.create({
      data: {
        vendorId,
        amount: data.amount,
        method: data.method,
        period: data.period,
        note: data.note,
      },
      include: {
        vendor: {
          select: {
            storeName: true,
          },
        },
      },
    });
  }

  async updatePayoutStatus(id: string, status: PayoutStatus, paidAt?: Date) {
    return await prisma.vendorPayout.update({
      where: { id },
      data: {
        status,
        ...(status === "PAID" && { paidAt: paidAt || new Date() }),
      },
    });
  }

  async getVendorPayouts(vendorId: string) {
    return await prisma.vendorPayout.findMany({
      where: { vendorId },
      orderBy: { createdAt: "desc" },
    });
  }

  async getPayoutSummary(vendorId: string): Promise<PayoutSummary> {
    const payouts = await prisma.vendorPayout.groupBy({
      by: ["status"],
      where: { vendorId },
      _sum: { amount: true },
    });

    const lastPayout = await prisma.vendorPayout.findFirst({
      where: { vendorId, status: "PAID" },
      orderBy: { paidAt: "desc" },
    });

    // Order has no vendorId — per-vendor revenue lives on VendorOrder.
    const orderSummary = await prisma.vendorOrder.aggregate({
      where: { vendorId, status: "DELIVERED" },
      _sum: { subtotal: true },
    });

    const totalRevenue = orderSummary._sum.subtotal?.toNumber() ?? 0;
    const totalPending =
      payouts.find((p) => p.status === "PENDING")?._sum.amount ?? 0;
    const totalPaid =
      payouts.find((p) => p.status === "PAID")?._sum.amount ?? 0;
    const totalFailed =
      payouts.find((p) => p.status === "FAILED")?._sum.amount ?? 0;

    return {
      vendorId,
      totalPending,
      totalPaid,
      totalFailed,
      lastPayoutDate: lastPayout?.paidAt ?? undefined,
      currentBalance: totalRevenue - totalPaid,
    };
  }

  // ================================
  // MONTHLY CHARGES
  // ================================

  async setMonthlyCharge(vendorId: string, data: VendorMonthlyChargeRequest) {
    return await prisma.vendorMonthlyCharge.create({
      data: {
        vendorId,
        amount: data.amount,
        description: data.description,
        effectiveFrom: data.effectiveFrom || new Date(),
        effectiveTo: data.effectiveTo,
      },
    });
  }

  async bulkSetMonthlyCharges(data: BulkMonthlyChargeRequest) {
    const charges = data.vendorIds.map((vendorId) => ({
      vendorId,
      amount: data.amount,
      description: data.description,
      effectiveFrom: data.effectiveFrom || new Date(),
    }));

    return await prisma.vendorMonthlyCharge.createMany({
      data: charges,
    });
  }

  async getVendorCharges(vendorId: string) {
    return await prisma.vendorMonthlyCharge.findMany({
      where: { vendorId },
      orderBy: { createdAt: "desc" },
    });
  }

  // ================================
  // PERFORMANCE MONITORING
  // ================================

  async getVendorPerformance(
    vendorId: string
  ): Promise<VendorPerformanceMetrics | null> {
    const performance = await prisma.vendorPerformance.findUnique({
      where: { vendorId },
    });

    if (!performance) return null;

    // Order has no vendorId; every vendor-scoped number comes from the
    // VendorOrder rows (one per vendor per master order).
    const now = new Date();
    const currentMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const previousMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);

    const [statusCounts, returnedRows, currentMonth, previousMonth] =
      await Promise.all([
        prisma.vendorOrder.groupBy({
          by: ["status"],
          where: { vendorId },
          _count: { _all: true },
        }),
        prisma.vendorReturn.findMany({
          where: { vendorId, status: "CONFIRMED" },
          distinct: ["vendorOrderId"],
          select: { vendorOrderId: true },
        }),
        prisma.vendorOrder.aggregate({
          where: {
            vendorId,
            status: "DELIVERED",
            deliveredAt: { gte: currentMonthStart },
          },
          _sum: { subtotal: true },
        }),
        prisma.vendorOrder.aggregate({
          where: {
            vendorId,
            status: "DELIVERED",
            deliveredAt: { gte: previousMonthStart, lt: currentMonthStart },
          },
          _sum: { subtotal: true },
        }),
      ]);

    const countOf = (status: string) =>
      statusCounts.find((row) => row.status === status)?._count._all ?? 0;

    const currentRevenue = currentMonth._sum.subtotal?.toNumber() ?? 0;
    const previousRevenue = previousMonth._sum.subtotal?.toNumber() ?? 0;
    // No previous-month revenue means growth is undefined, never a fake 0%.
    const monthlyGrowth =
      previousRevenue > 0
        ? Math.round(((currentRevenue - previousRevenue) / previousRevenue) * 10000) / 100
        : null;

    return {
      vendorId,
      totalSales: performance.totalSales,
      totalOrders: performance.totalOrders,
      fulfillmentRatePct: performance.fulfillmentRatePct,
      avgRating: performance.avgRating,
      monthlyGrowth,
      completedOrders: countOf("DELIVERED"),
      cancelledOrders: countOf("CANCELLED"),
      returnedOrders: returnedRows.length,
    };
  }

  async updateVendorPerformance(vendorId: string) {
    const [totalOrders, delivered, avgRating] = await Promise.all([
      prisma.vendorOrder.count({ where: { vendorId } }),
      prisma.vendorOrder.aggregate({
        where: { vendorId, status: "DELIVERED" },
        _sum: { subtotal: true },
        _count: { _all: true },
      }),
      prisma.review.aggregate({
        where: { product: { vendorId }, ...publishedReviewFilter() },
        _avg: { rating: true },
      }),
    ]);

    const deliveredOrders = delivered._count._all;
    const totalSales = delivered._sum.subtotal?.toNumber() ?? 0;
    // 0 orders = 0%, not the old fake 100%.
    const fulfillmentRatePct =
      totalOrders > 0
        ? Math.round((deliveredOrders / totalOrders) * 10000) / 100
        : 0;
    const avgRatingValue = avgRating._avg.rating ?? 0;

    return await prisma.vendorPerformance.upsert({
      where: { vendorId },
      update: {
        totalSales,
        totalOrders,
        fulfillmentRatePct,
        avgRating: avgRatingValue,
        lastCalculatedAt: new Date(),
      },
      create: {
        vendorId,
        totalSales,
        totalOrders,
        fulfillmentRatePct,
        avgRating: avgRatingValue,
        lastCalculatedAt: new Date(),
      },
    });
  }

  // ================================
  // FRAUD DETECTION
  // ================================

  async detectFraud(vendorId: string): Promise<FraudDetectionResult> {
    const [orders, vendor] = await Promise.all([
      // Vendor-scoped orders are VendorOrder rows (Order has no vendorId).
      prisma.vendorOrder.findMany({
        where: { vendorId },
        include: { items: { include: { variant: true } } },
      }),
      this.getVendorPerformance(vendorId),
    ]);

    const totalOrders = orders.length;
    const cancelledOrders = orders.filter(
      (o) => o.status === "CANCELLED"
    ).length;
    const declineRate =
      totalOrders > 0 ? (cancelledOrders / totalOrders) * 100 : 0;

    const prices = orders.flatMap((o) => o.items.map((i) => i.price.toNumber()));
    const avgPrice =
      prices.length > 0 ? prices.reduce((a, b) => a + b, 0) / prices.length : 0;
    const maxPrice = Math.max(...prices, 0);
    const priceVariation =
      avgPrice > 0 ? ((maxPrice - avgPrice) / avgPrice) * 100 : 0;

    const flags = {
      excessiveOrderDeclines: declineRate > 20,
      suspiciousPricing: priceVariation > 200,
      unusualOrderPatterns: false,
      lowFulfillmentRate: (vendor?.fulfillmentRatePct || 100) < 80,
    };

    let riskScore = 0;
    const recommendations: string[] = [];

    if (flags.excessiveOrderDeclines) riskScore += 25;
    if (flags.suspiciousPricing) riskScore += 30;
    if (flags.lowFulfillmentRate) riskScore += 20;

    if (flags.excessiveOrderDeclines)
      recommendations.push("High order decline rate detected");
    if (flags.suspiciousPricing)
      recommendations.push("Suspicious pricing patterns detected");
    if (flags.lowFulfillmentRate)
      recommendations.push("Low order fulfillment rate");

    return { vendorId, riskScore, flags, recommendations };
  }

  // ================================
  // FLAG MANAGEMENT
  // ================================

  async flagVendor(vendorId: string, data: VendorFlagRequest) {
    return await prisma.vendorFlag.create({
      data: {
        vendorId,
        reason: data.reason,
        severity: data.severity,
        meta: data.meta,
      },
    });
  }

  async getVendorFlags(vendorId: string) {
    return await prisma.vendorFlag.findMany({
      where: { vendorId },
      orderBy: { createdAt: "desc" },
    });
  }

  // ================================
  // EXPORT FUNCTIONALITY
  // ================================

  async exportVendors(options: VendorExportOptions) {
    const vendors = await this.getVendors(options.filters || {});

    const exportData = vendors.data.map((vendor) => {
      const row: any = {};

      if (options.fields.includes("storeName"))
        row.storeName = vendor.storeName;
      if (options.fields.includes("email")) row.email = vendor.user?.email;
      if (options.fields.includes("phone")) row.phone = vendor.user?.phone;
      if (options.fields.includes("status")) row.status = vendor.status;
      if (options.fields.includes("verificationStatus"))
        row.verificationStatus = vendor.verificationStatus;
      if (options.fields.includes("commissionRate"))
        row.commissionRate = vendor.currentCommissionRate;
      if (options.fields.includes("totalSales"))
        row.totalSales = vendor.performance?.totalSales;
      if (options.fields.includes("totalOrders"))
        row.totalOrders = vendor.performance?.totalOrders;
      if (options.fields.includes("createdAt"))
        row.createdAt = vendor.createdAt;
      if (options.fields.includes("firstName"))
        row.firstName = vendor.personalInfo?.firstName;
      if (options.fields.includes("lastName"))
        row.lastName = vendor.personalInfo?.lastName;

      return row;
    });

    return exportData;
  }
}
