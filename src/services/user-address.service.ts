// src/services/user-address.service.ts
import { PrismaClient, Prisma } from '@prisma/client';
import { normalizeBdPhone } from '../lib/phone.ts';

const prisma = new PrismaClient();

/** Canonical BD mobile (01XXXXXXXXX); rejects malformed input with a 400. */
function normalizeAddressPhone(phone: string): string {
  const canonical = normalizeBdPhone(phone);
  if (!canonical) {
    const error = new Error('Phone number must be a valid Bangladeshi mobile number (01XXXXXXXXX)');
    (error as any).statusCode = 400;
    throw error;
  }
  return canonical;
}

// Courier booking (Pathao preflight) requires recipient_address of 10–220
// chars. Validate the SAME composed string order.service snapshots into
// OrderAddress.address so a too-short address is rejected at save time,
// not discovered at booking time.
const MIN_ADDRESS_TEXT_LENGTH = 10;
const MAX_ADDRESS_TEXT_LENGTH = 220;

export function composedAddressText(parts: {
  addressLine1?: string | null;
  addressLine2?: string | null;
  landmark?: string | null;
}): string {
  return [parts.addressLine1, parts.addressLine2, parts.landmark]
    .map((s) => (s ?? "").trim())
    .filter(Boolean)
    .join(", ");
}

export function assertAddressComplete(parts: {
  addressLine1?: string | null;
  addressLine2?: string | null;
  landmark?: string | null;
}) {
  const text = composedAddressText(parts);
  if (text.length < MIN_ADDRESS_TEXT_LENGTH || text.length > MAX_ADDRESS_TEXT_LENGTH) {
    const error = new Error(
      `Delivery address must be ${MIN_ADDRESS_TEXT_LENGTH}-${MAX_ADDRESS_TEXT_LENGTH} characters including house, road and area details`,
    );
    (error as any).statusCode = 400;
    throw error;
  }
}

interface CreateAddressInput {
  userId: string;
  locationId: string;
  fullName: string;
  phone: string;
  addressLine1: string;
  addressLine2?: string;
  landmark?: string;
  isDefault?: boolean;
  addressType?: string;
}

interface UpdateAddressInput {
  locationId?: string;
  fullName?: string;
  phone?: string;
  addressLine1?: string;
  addressLine2?: string;
  landmark?: string;
  isDefault?: boolean;
  addressType?: string;
}

interface UpsertAddressInput {
  id?: string;
  locationId: string;
  fullName: string;
  phone: string;
  addressLine1: string;
  addressLine2?: string;
  landmark?: string;
  isDefault?: boolean;
  addressType?: string;
}

export class UserAddressService {
  private readonly MAX_ADDRESSES = 5;

  async createAddress(data: CreateAddressInput) {
    data.phone = normalizeAddressPhone(data.phone);
    assertAddressComplete(data);

    // Verify user exists
    const user = await prisma.user.findUnique({
      where: { id: data.userId },
    });

    if (!user) {
      const error = new Error('User not found');
      (error as any).statusCode = 404;
      throw error;
    }

    // Verify location exists
    const location = await prisma.locations.findUnique({
      where: { id: data.locationId },
    });

    if (!location) {
      const error = new Error('Location not found');
      (error as any).statusCode = 404;
      throw error;
    }

    // Check address limit
    const addressCount = await prisma.userAddress.count({
      where: { userId: data.userId },
    });

    if (addressCount >= this.MAX_ADDRESSES) {
      const error = new Error(`Maximum ${this.MAX_ADDRESSES} addresses allowed per user`);
      (error as any).statusCode = 400;
      throw error;
    }

    // If this is the first address or marked as default, set it as default
    const shouldBeDefault = addressCount === 0 || data.isDefault === true;

    // If setting as default, unset other default addresses
    if (shouldBeDefault) {
      await prisma.userAddress.updateMany({
        where: {
          userId: data.userId,
          isDefault: true,
        },
        data: { isDefault: false },
      });
    }

    const address = await prisma.userAddress.create({
      data: {
        userId: data.userId,
        locationId: data.locationId,
        fullName: data.fullName,
        phone: data.phone,
        addressLine1: data.addressLine1,
        addressLine2: data.addressLine2,
        landmark: data.landmark,
        isDefault: shouldBeDefault,
        addressType: data.addressType,
      },
      include: {
        locations: true,
        users: {
          select: {
            id: true,
            email: true,
            name: true,
          },
        },
      },
    });

    return address;
  }

  async getAddressesByUser(userId: string, filters: { isDefault?: boolean } = {}) {
    const where: Prisma.UserAddressWhereInput = { userId };

    if (filters.isDefault !== undefined) {
      where.isDefault = filters.isDefault;
    }

    const addresses = await prisma.userAddress.findMany({
      where,
      include: {
        locations: true,
      },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
    });

    return addresses;
  }

  async getAddressById(id: string, userId?: string) {
    const where: Prisma.UserAddressWhereUniqueInput = { id };

    const address = await prisma.userAddress.findUnique({
      where,
      include: {
        locations: true,
        users: {
          select: {
            id: true,
            email: true,
            name: true,
          },
        },
      },
    });

    if (!address) {
      const error = new Error('Address not found');
      (error as any).statusCode = 404;
      throw error;
    }

    // Verify ownership if userId is provided
    if (userId && address.userId !== userId) {
      const error = new Error('Unauthorized access to this address');
      (error as any).statusCode = 403;
      throw error;
    }

    return address;
  }

  async updateAddress(id: string, userId: string, data: UpdateAddressInput) {
    if (data.phone !== undefined) data.phone = normalizeAddressPhone(data.phone);

    const existing = await prisma.userAddress.findUnique({
      where: { id },
    });

    if (!existing) {
      const error = new Error('Address not found');
      (error as any).statusCode = 404;
      throw error;
    }

    // Verify ownership
    if (existing.userId !== userId) {
      const error = new Error('Unauthorized access to this address');
      (error as any).statusCode = 403;
      throw error;
    }

    // Partial updates still must yield a courier-bookable address — validate
    // the merged result, not just the fields present in this request.
    assertAddressComplete({
      addressLine1: data.addressLine1 ?? existing.addressLine1,
      addressLine2: data.addressLine2 ?? existing.addressLine2,
      landmark: data.landmark ?? existing.landmark,
    });

    // Verify location if being updated
    if (data.locationId) {
      const location = await prisma.locations.findUnique({
        where: { id: data.locationId },
      });

      if (!location) {
        const error = new Error('Location not found');
        (error as any).statusCode = 404;
        throw error;
      }
    }

    // If setting as default, unset other default addresses
    if (data.isDefault === true) {
      await prisma.userAddress.updateMany({
        where: {
          userId: userId,
          isDefault: true,
          id: { not: id },
        },
        data: { isDefault: false },
      });
    }

    const address = await prisma.userAddress.update({
      where: { id },
      data,
      include: {
        locations: true,
        users: {
          select: {
            id: true,
            email: true,
            name: true,
          },
        },
      },
    });

    return address;
  }

  async upsertAddress(userId: string, data: UpsertAddressInput) {
    if (data.id) {
      // Update existing address
      return this.updateAddress(data.id, userId, {
        locationId: data.locationId,
        fullName: data.fullName,
        phone: data.phone,
        addressLine1: data.addressLine1,
        addressLine2: data.addressLine2,
        landmark: data.landmark,
        isDefault: data.isDefault,
        addressType: data.addressType,
      });
    } else {
      // Create new address
      return this.createAddress({
        userId,
        locationId: data.locationId,
        fullName: data.fullName,
        phone: data.phone,
        addressLine1: data.addressLine1,
        addressLine2: data.addressLine2,
        landmark: data.landmark,
        isDefault: data.isDefault,
        addressType: data.addressType,
      });
    }
  }

  async deleteAddress(id: string, userId: string) {
    const address = await prisma.userAddress.findUnique({
      where: { id },
    });

    if (!address) {
      const error = new Error('Address not found');
      (error as any).statusCode = 404;
      throw error;
    }

    // Verify ownership
    if (address.userId !== userId) {
      const error = new Error('Unauthorized access to this address');
      (error as any).statusCode = 403;
      throw error;
    }

    const wasDefault = address.isDefault;

    await prisma.userAddress.delete({
      where: { id },
    });

    // If deleted address was default, set another address as default
    if (wasDefault) {
      const remainingAddresses = await prisma.userAddress.findFirst({
        where: { userId },
        orderBy: { createdAt: 'desc' },
      });

      if (remainingAddresses) {
        await prisma.userAddress.update({
          where: { id: remainingAddresses.id },
          data: { isDefault: true },
        });
      }
    }

    return { success: true };
  }

  async setDefaultAddress(id: string, userId: string) {
    const address = await prisma.userAddress.findUnique({
      where: { id },
    });

    if (!address) {
      const error = new Error('Address not found');
      (error as any).statusCode = 404;
      throw error;
    }

    // Verify ownership
    if (address.userId !== userId) {
      const error = new Error('Unauthorized access to this address');
      (error as any).statusCode = 403;
      throw error;
    }

    // Unset other default addresses
    await prisma.userAddress.updateMany({
      where: {
        userId: userId,
        isDefault: true,
        id: { not: id },
      },
      data: { isDefault: false },
    });

    // Set this address as default
    const updated = await prisma.userAddress.update({
      where: { id },
      data: { isDefault: true },
      include: {
        locations: true,
        users: {
          select: {
            id: true,
            email: true,
            name: true,
          },
        },
      },
    });

    return updated;
  }

  async toggleDefaultAddress(id: string, userId: string) {
    const address = await prisma.userAddress.findUnique({
      where: { id },
    });

    if (!address) {
      const error = new Error('Address not found');
      (error as any).statusCode = 404;
      throw error;
    }

    // Verify ownership
    if (address.userId !== userId) {
      const error = new Error('Unauthorized access to this address');
      (error as any).statusCode = 403;
      throw error;
    }

    // If already default, cannot toggle off (at least one must be default)
    if (address.isDefault) {
      const error = new Error('Cannot unset default address. Set another address as default instead.');
      (error as any).statusCode = 400;
      throw error;
    }

    // Set this address as default (will unset others)
    return this.setDefaultAddress(id, userId);
  }

  async getDefaultAddress(userId: string) {
    const address = await prisma.userAddress.findFirst({
      where: {
        userId,
        isDefault: true,
      },
      include: {
        locations: true,
      },
    });

    if (!address) {
      const error = new Error('No default address found');
      (error as any).statusCode = 404;
      throw error;
    }

    return address;
  }

  async getAddressCount(userId: string): Promise<number> {
    return prisma.userAddress.count({
      where: { userId },
    });
  }
}