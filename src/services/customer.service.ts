// services/customerService.ts
import type { 
  CustomerFilter, 
  ExportOptions, 
  ComplaintStatus, 
  ComplaintPriority,
  WalletTransactionType,
  LoyaltyTransactionType 
} from '@/types/customer.types.ts';
import pkg from '@prisma/client';
import { Prisma } from '@prisma/client';
import type { CustomerProfile } from '@/types/customer.types.ts';
import * as XLSX from 'xlsx';
import { ProductRatingService } from '../modules/product-module/services/product/product-rating.service.ts';

const { PrismaClient, UserRole } = pkg;
const prisma = new PrismaClient();

/** Batched commerce stats attached to each customer row (see withOrderStats). */
export interface CustomerOrderStats {
  orders: number;
  items: number;
  delivered: number;
  cancelled: number;
  returned: number;
  refunded: number;
  failedToDeliver: number;
  inProgress: number;
  returns: number;
  refunds: number;
  cancelReasons: { reason: string; count: number }[];
  lastLoginAt: string | null;
  /** 0–100: delivered ÷ terminal orders; null when no terminal order exists. */
  trustScore: number | null;
}

export class CustomerService {
  // Get all customers with filtering and pagination
  async getCustomers(filters: CustomerFilter) {
    const {
      status = 'all',
      search,
      minWallet,
      maxWallet,
      minLoyalty,
      maxLoyalty,
      startDate,
      endDate,
      page = 1,
      limit = 10,
      sortBy = 'createdAt',
      sortOrder = 'desc'
    } = filters;

    const skip = (page - 1) * limit;

    const customerProfileFilter: any = {};
    if (minWallet !== undefined || maxWallet !== undefined) {
      customerProfileFilter.wallet = {
        ...(minWallet !== undefined && { gte: minWallet }),
        ...(maxWallet !== undefined && { lte: maxWallet })
      };
    }
    if (minLoyalty !== undefined || maxLoyalty !== undefined) {
      customerProfileFilter.loyaltyPoints = {
        ...(minLoyalty !== undefined && { gte: minLoyalty }),
        ...(maxLoyalty !== undefined && { lte: maxLoyalty })
      };
    }

    const where: any = {
      role: UserRole.CUSTOMER,
      ...(status !== 'all' && {
        // Only use isActive field since isBlocked doesn't exist
        isActive: status === 'active' ? true : false
      }),
      ...(search && {
        OR: [
          { name: { contains: search, mode: 'insensitive' } },
          { email: { contains: search, mode: 'insensitive' } },
          { phone: { contains: search, mode: 'insensitive' } }
        ]
      }),
      ...(Object.keys(customerProfileFilter).length > 0 && { customerProfile: customerProfileFilter }),
      ...((startDate || endDate) && {
        createdAt: {
          ...(startDate && { gte: startDate }),
          ...(endDate && { lte: endDate })
        }
      })
    };

    const [customers, total] = await Promise.all([
      prisma.user.findMany({
        where,
        include: {
          customerProfile: true,
          _count: {
            select: {
              reviews: true,
            }
          }
        },
        orderBy: { [sortBy]: sortOrder },
        skip,
        take: limit
      }),
      prisma.user.count({ where })
    ]);

    const data = await this.withOrderStats(customers);

    return {
      data,
      pagination: {
        total,
        page,
        limit,
        pages: Math.ceil(total / limit)
      }
    };
  }

  /**
   * Per-customer commerce stats for the admin list/detail: order counts by
   * status, units ordered, returns, refunds, cancellation reasons and last
   * successful login — all batched for the page's user ids (no N+1).
   * `stats` is attached to each row; absent stats mean "no orders yet".
   */
  private async withOrderStats<T extends { id: string }>(users: T[]): Promise<any[]> {
    const ids = users.map((u) => u.id);
    if (!ids.length) return users;
    const idList = Prisma.join(ids);

    const [byStatus, itemRows, cancelRows, returnRows, refundRows, loginRows] = await Promise.all([
      prisma.order.groupBy({
        by: ["userId", "status"],
        where: { userId: { in: ids } },
        _count: { _all: true },
      }),
      prisma.$queryRaw<Array<{ uid: string; items: number }>>`
        SELECT o."userId" AS uid, COALESCE(SUM(oi.quantity), 0)::int AS items
        FROM "orders" o
        JOIN vendor_orders vo ON vo."orderId" = o.id
        JOIN order_items oi ON oi."vendorOrderId" = vo.id
        WHERE o."userId" IN (${idList})
        GROUP BY o."userId"`,
      prisma.$queryRaw<Array<{ uid: string; reason: string | null; c: number }>>`
        SELECT o."userId" AS uid,
               COALESCE(NULLIF(vo."cancelReason", ''), 'No reason given') AS reason,
               COUNT(*)::int AS c
        FROM vendor_orders vo
        JOIN "orders" o ON o.id = vo."orderId"
        WHERE vo.status = 'CANCELLED' AND o."userId" IN (${idList})
        GROUP BY 1, 2`,
      prisma.$queryRaw<Array<{ uid: string; c: number }>>`
        SELECT o."userId" AS uid, COUNT(*)::int AS c
        FROM vendor_returns vr
        JOIN vendor_orders vo ON vo.id = vr."vendorOrderId"
        JOIN "orders" o ON o.id = vo."orderId"
        WHERE o."userId" IN (${idList})
        GROUP BY 1`,
      prisma.$queryRaw<Array<{ uid: string; c: number }>>`
        SELECT o."userId" AS uid, COUNT(*)::int AS c
        FROM refunds r
        JOIN "orders" o ON o.id = r."orderId"
        WHERE o."userId" IN (${idList})
        GROUP BY 1`,
      prisma.loginHistory.findMany({
        where: { userId: { in: ids }, success: true },
        orderBy: { loginAt: "desc" },
        distinct: ["userId"],
        select: { userId: true, loginAt: true },
      }),
    ]);

    const itemsByUser = new Map(itemRows.map((r) => [r.uid, Number(r.items) || 0]));
    const returnsByUser = new Map(returnRows.map((r) => [r.uid, Number(r.c) || 0]));
    const refundsByUser = new Map(refundRows.map((r) => [r.uid, Number(r.c) || 0]));
    const loginByUser = new Map(loginRows.filter((r) => r.userId).map((r) => [r.userId as string, r.loginAt]));
    const cancelByUser = new Map<string, Map<string, number>>();
    for (const r of cancelRows) {
      const m = cancelByUser.get(r.uid) ?? new Map<string, number>();
      m.set(r.reason ?? "No reason given", (m.get(r.reason ?? "No reason given") ?? 0) + Number(r.c));
      cancelByUser.set(r.uid, m);
    }

    return users.map((u) => {
      const counts: Record<string, number> = {};
      let orders = 0;
      for (const row of byStatus) {
        if (row.userId !== u.id) continue;
        const n = row._count._all;
        counts[row.status] = (counts[row.status] ?? 0) + n;
        orders += n;
      }
      const delivered = counts["DELIVERED"] ?? 0;
      const cancelled = counts["CANCELLED"] ?? 0;
      const returned = counts["RETURNED"] ?? 0;
      const refunded = counts["REFUNDED"] ?? 0;
      const failed = counts["FAILED_TO_DELIVER"] ?? 0;
      const inProgress = orders - delivered - cancelled - returned - refunded - failed;
      // Trust = share of terminal orders that were delivered cleanly.
      const terminal = delivered + cancelled + returned + refunded + failed;
      const trustScore = terminal > 0 ? Math.round((delivered / terminal) * 100) : null;
      const reasons = [...(cancelByUser.get(u.id)?.entries() ?? [])]
        .map(([reason, count]) => ({ reason, count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 3);
      return {
        ...u,
        stats: {
          orders,
          items: itemsByUser.get(u.id) ?? 0,
          delivered,
          cancelled,
          returned,
          refunded,
          failedToDeliver: failed,
          inProgress: Math.max(0, inProgress),
          returns: returnsByUser.get(u.id) ?? 0,
          refunds: refundsByUser.get(u.id) ?? 0,
          cancelReasons: reasons,
          lastLoginAt: loginByUser.get(u.id)?.toISOString() ?? null,
          trustScore,
        } satisfies CustomerOrderStats,
      };
    });
  }

  // Get customer by ID
  async getCustomerById(id: string) {
    const customer = await prisma.user.findUnique({
      where: { id, role: UserRole.CUSTOMER },
      include: {
        customerProfile: true,
        reviews: {
          include: {
            product: {
              select: {
                id: true,
                name: true,
                slug: true
              }
            }
          }
        },
        walletTransactions: true,
        loyaltyTransactions: true
      }
    });
    if (!customer) return null;
    const [withStats] = await this.withOrderStats([customer]);
    return withStats;
  }

  // Block/unblock customer - Fixed to work with your schema
  async toggleCustomerBlock(id: string, block: boolean, reason?: string) {
    // In your schema, isActive controls the account status
    // block = true means activate, block = false means deactivate
    const isActive = block;
    
    return prisma.user.update({
      where: { id, role: UserRole.CUSTOMER },
      data: {
        isActive,
        activityLogs: {
          create: {
            action: isActive ? "ACCOUNT_UNBLOCKED" : "ACCOUNT_BLOCKED",
            entity: "USER",
            entityId: id,
            meta: { reason },
          },
        },
        updatedAt: new Date(),
      },
    });
  }

  // Update customer profile
  async updateCustomerProfile(id: string, data: Partial<CustomerProfile>) {
    return prisma.customerProfile.update({
      where: { userId: id },
      data: {
        ...data,
        updatedAt: new Date()
      }
    });
  }

  // Get customer reviews
  async getCustomerReviews(userId: string, filters: {
    status?: 'approved' | 'flagged' | 'pending';
    page?: number;
    limit?: number;
  }) {
    const { status = 'all', page = 1, limit = 10 } = filters;
    const skip = (page - 1) * limit;

    const where: any = { userId };
    if (status !== 'all') {
      if (status === 'approved') where.isApproved = true;
      if (status === 'flagged') where.isFlagged = true;
      if (status === 'pending') where.isApproved = false;
    }

    const [reviews, total] = await Promise.all([
      prisma.review.findMany({
        where,
        include: {
          product: {
            select: {
              id: true,
              name: true,
              slug: true
            }
          },
          user: {
            select: {
              id: true,
              name: true,
              email: true
            }
          }
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit
      }),
      prisma.review.count({ where })
    ]);

    return {
      data: reviews,
      pagination: {
        total,
        page,
        limit,
        pages: Math.ceil(total / limit)
      }
    };
  }

  // Moderate review
  async moderateReview(reviewId: string, action: 'approve' | 'reject' | 'flag', reason?: string) {
    const data: any = {};
    if (action === 'approve') {
      data.isApproved = true;
      data.isFlagged = false;
    } else if (action === 'reject') {
      data.isApproved = false;
      data.isFlagged = false;
    } else if (action === 'flag') {
      data.isFlagged = true;
      data.flaggedReason = reason;
    }

    const updated = await prisma.review.update({
      where: { id: reviewId },
      data: {
        ...data,
        updatedAt: new Date()
      }
    });

    // Keep the product's denormalized avgRating/reviewCount in sync —
    // moderation can change which reviews should count.
    await ProductRatingService.recalculate(updated.productId);

    return updated;
  }

  // Get complaints
  async getComplaints(filters: {
    status?: ComplaintStatus;
    priority?: ComplaintPriority;
    userId?: string;
    page?: number;
    limit?: number;
  }) {
    const { status, priority, userId, page = 1, limit = 10 } = filters;
    const skip = (page - 1) * limit;

    const where: any = {};
    if (status) where.status = status;
    if (priority) where.priority = priority;
    if (userId) where.userId = userId;

    const [complaints, total] = await Promise.all([
      prisma.supportTicket.findMany({
        where,
        include: {
          user: {
            select: {
              id: true,
              name: true,
              email: true
            }
          },
          messages: {
            orderBy: { createdAt: 'asc' }
          }
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit
      }),
      prisma.supportTicket.count({ where })
    ]);

    return {
      data: complaints,
      pagination: {
        total,
        page,
        limit,
        pages: Math.ceil(total / limit)
      }
    };
  }

  // Update complaint status
  async updateComplaintStatus(complaintId: string, status: ComplaintStatus, assignedTo?: string) {
    return prisma.supportTicket.update({
      where: { id: complaintId },
      data: {
        status,
        ...(assignedTo && { assignedTo }),
        updatedAt: new Date()
      }
    });
  }

  // Add message to complaint
  async addComplaintMessage(complaintId: string, senderId: string, content: string, isInternal: boolean = false) {
    return prisma.ticketMessage.create({
      data: {
        ticketId: complaintId,
        senderId,
        content,
        isInternal
      }
    });
  }

  // Get wallet transactions
  async getWalletTransactions(userId: string, filters: {
    type?: WalletTransactionType;
    page?: number;
    limit?: number;
  }) {
    const { type, page = 1, limit = 10 } = filters;
    const skip = (page - 1) * limit;

    const where: any = { userId };
    if (type) where.type = type;

    const [transactions, total] = await Promise.all([
      prisma.walletTransaction.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit
      }),
      prisma.walletTransaction.count({ where })
    ]);

    return {
      data: transactions,
      pagination: {
        total,
        page,
        limit,
        pages: Math.ceil(total / limit)
      }
    };
  }

  // Get loyalty transactions
  async getLoyaltyTransactions(userId: string, filters: {
    type?: LoyaltyTransactionType;
    page?: number;
    limit?: number;
  }) {
    const { type, page = 1, limit = 10 } = filters;
    const skip = (page - 1) * limit;

    const where: any = { userId };
    if (type) where.type = type;

    const [transactions, total] = await Promise.all([
      prisma.loyaltyTransaction.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit
      }),
      prisma.loyaltyTransaction.count({ where })
    ]);

    return {
      data: transactions,
      pagination: {
        total,
        page,
        limit,
        pages: Math.ceil(total / limit)
      }
    };
  }

  // Adjust wallet balance
  async adjustWalletBalance(userId: string, amount: number, description: string, type: WalletTransactionType) {
    return prisma.$transaction(async (tx) => {
      // Update customer profile
      const profile = await tx.customerProfile.update({
        where: { userId },
        data: {
          wallet: {
            increment: type === 'CREDIT' || type === 'REFUND' ? amount : -amount
          }
        }
      });

      // Create transaction record
      const transaction = await tx.walletTransaction.create({
        data: {
          userId,
          amount,
          type,
          description
        }
      });

      return { profile, transaction };
    });
  }

  // Adjust loyalty points
  async adjustLoyaltyPoints(userId: string, points: number, description: string, type: LoyaltyTransactionType) {
    return prisma.$transaction(async (tx) => {
      // Update customer profile
      const profile = await tx.customerProfile.update({
        where: { userId },
        data: {
          loyaltyPoints: {
            increment: type === 'EARNED' ? points : -points
          }
        }
      });

      // Create transaction record
      const transaction = await tx.loyaltyTransaction.create({
        data: {
          userId,
          points,
          type,
          description
        }
      });

      return { profile, transaction };
    });
  }

  // Export customers to Excel with proper formatting
  async exportCustomers(options: ExportOptions) {
    const { format, fields, filters } = options;
    
    // Get all customers without pagination
    const customersResult = await this.getCustomers({ 
      ...filters, 
      limit: 10000,
      page: 1 
    });

    // Transform data based on selected fields
    const data = customersResult.data.map(customer => {
      const result: any = {};
      fields.forEach(field => {
        if (field.includes('.')) {
          // Handle nested fields like 'customerProfile.wallet'
          const [parent, child] = field.split('.');
          result[field] = customer[parent]?.[child];
        } else {
          result[field] = customer[field];
        }
      });
      return result;
    });

    // Create workbook and worksheet
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(data);

    // Auto-adjust column widths
    const colWidths = fields.map(field => {
      const maxLength = Math.max(
        field.length,
        ...data.map(row => {
          const value = row[field];
          return value ? value.toString().length : 0;
        })
      );
      return { wch: Math.min(Math.max(maxLength, 10), 50) }; // Min 10, Max 50 chars
    });

    ws['!cols'] = colWidths;

    // Add headers with styling
    const headerStyle = {
      font: { bold: true, color: { rgb: "FFFFFF" } },
      fill: { fgColor: { rgb: "2C5F2D" } }, // Green background
      alignment: { horizontal: "center" as const }
    };

    // Apply header styling
    const range = XLSX.utils.decode_range(ws['!ref'] || 'A1:Z1');
    for (let C = range.s.c; C <= range.e.c; ++C) {
      const cellAddress = XLSX.utils.encode_cell({ r: range.s.r, c: C });
      if (!ws[cellAddress]) continue;
      
      ws[cellAddress].s = headerStyle;
    }

    // Add worksheet to workbook
    XLSX.utils.book_append_sheet(wb, ws, 'Customers');

    // Generate buffer
    const excelBuffer = XLSX.write(wb, { 
      bookType: 'xlsx', 
      type: 'buffer',
      compression: true 
    });

    return {
      data: excelBuffer,
      format: 'excel',
      fileName: `customers-export-${new Date().toISOString().split('T')[0]}.xlsx`
    };
  }
}