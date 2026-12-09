// src/controllers/footerSettings.controller.ts
import type { Request, Response } from "express";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

// ── per-layout footer scopes ────────────────────────────────────────────────
// FooterSettings rows are not unique-constrained, so each homepage layout can
// own a full footer configuration. The existing `variant` column doubles as
// the scope key — no schema change:
//
//   null / "standard" | "editorial" | "signature" → global default row
//   "layout_N"                                 → layout_N override (design =
//                                                 the layout's default)
//   "layout_N:<designId>"                      → layout_N override with an
//                                                 explicit design
//
// GET /footer-settings?layout=layout_N returns the override row when present,
// otherwise the global row (flagged via `isGlobalFallback`). Admin writes
// (PUT/DELETE ?layout=…, or a layout-scoped `variant` in the body) target the
// matching scope; PUT clones the global row into a new override on first save.

const HOME_LAYOUT_IDS = new Set(["layout_1", "layout_2", "layout_3"]);
const FOOTER_DESIGN_IDS = new Set(["standard", "editorial", "signature"]);

type FooterScope = "global" | "layout_1" | "layout_2" | "layout_3";

function normalizeLayoutParam(value: unknown): FooterScope | null {
  return typeof value === "string" && HOME_LAYOUT_IDS.has(value)
    ? (value as FooterScope)
    : null;
}

/** Split a stored `variant` into { scope, design }. Unknown shapes → global. */
function splitVariant(variant: unknown): { scope: FooterScope; design: string | null } {
  if (typeof variant !== "string" || !variant) return { scope: "global", design: null };
  const sep = variant.indexOf(":");
  const head = sep === -1 ? variant : variant.slice(0, sep);
  const tail = sep === -1 ? null : variant.slice(sep + 1);
  if (HOME_LAYOUT_IDS.has(head)) {
    return {
      scope: head as FooterScope,
      design: tail && FOOTER_DESIGN_IDS.has(tail) ? tail : null,
    };
  }
  return { scope: "global", design: FOOTER_DESIGN_IDS.has(variant) ? variant : null };
}

/** Canonical stored variant for a scope + (optional) design id. */
function encodeVariant(scope: FooterScope, variant: unknown): string | null {
  const { design } = splitVariant(variant);
  if (scope === "global") return design;
  return design ? `${scope}:${design}` : scope;
}

/** Columns + elements include used by admin reads and scope cloning. */
const FOOTER_ADMIN_INCLUDE = {
  columns: {
    orderBy: { createdAt: "asc" as const },
    include: {
      elements: { orderBy: { displayOrder: "asc" as const } },
    },
  },
};

/**
 * Clone an existing footer row (scalars + columns + elements) into a new row,
 * applying `overrides` on top. Used to materialize a layout override from the
 * global default on first edit.
 */
async function cloneFooterSettings(
  source: any,
  overrides: any,
) {
  const { id, createdAt, updatedAt, isActive, columns, ...scalars } = source;
  const data: any = {
    ...scalars,
    ...overrides,
    isActive: true,
    columns: {
      create: (columns ?? []).map((column: any) => ({
        title: column.title,
        isVisible: column.isVisible !== undefined ? column.isVisible : true,
        elements: {
          create: (column.elements ?? []).map((element: any) => ({
            label: element.label,
            url: element.url,
            displayOrder: element.displayOrder || 0,
            isVisible: element.isVisible !== undefined ? element.isVisible : true,
            openInNewTab: element.openInNewTab || false,
          })),
        },
      })),
    },
  };
  return prisma.footerSettings.create({ data, include: FOOTER_ADMIN_INCLUDE });
}

// GET - Fetch footer settings (public storefront read).
// `?layout=layout_N` resolves that layout's override row, falling back to the
// global default row. No param → the global default row (backward compatible).
export const getFooterSettings = async (req: Request, res: Response) => {
  try {
    const layout = normalizeLayoutParam(req.query.layout);

    const rows = await prisma.footerSettings.findMany({
      where: { isActive: true },
      include: {
        columns: {
          where: { isVisible: true },
          include: {
            elements: {
              where: { isVisible: true },
              orderBy: { displayOrder: "asc" },
            },
          },
        },
      },
    });

    if (!rows.length) {
      return res.status(404).json({
        success: false,
        error: "Footer settings not found",
      });
    }

    const scoped = layout
      ? rows.find((row) => splitVariant(row.variant).scope === layout)
      : undefined;
    const globalRow = rows.find((row) => splitVariant(row.variant).scope === "global");
    const footerSettings = scoped ?? globalRow;

    // A layout request with overrides for OTHER layouts but no global row must
    // not leak another layout's footer.
    if (!footerSettings) {
      return res.status(404).json({
        success: false,
        error: "Footer settings not found",
      });
    }

    return res.status(200).json({
      success: true,
      data: {
        ...footerSettings,
        scope: splitVariant(footerSettings.variant).scope,
        isGlobalFallback: Boolean(layout && !scoped),
      },
    });
  } catch (error) {
    console.error("Error fetching footer settings:", error);
    return res.status(500).json({
      success: false,
      error: "Failed to fetch footer settings",
    });
  }
};

// GET - Fetch footer settings by ID
export const getFooterSettingsById = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const footerSettings = await prisma.footerSettings.findUnique({
      where: { id },
      include: {
        columns: {
          include: {
            elements: {
              orderBy: { displayOrder: "asc" },
            },
          },
        },
      },
    });

    if (!footerSettings) {
      return res.status(404).json({
        success: false,
        error: "Footer settings not found",
      });
    }

    return res.status(200).json({
      success: true,
      data: footerSettings,
    });
  } catch (error) {
    console.error("Error fetching footer settings:", error);
    return res.status(500).json({
      success: false,
      error: "Failed to fetch footer settings",
    });
  }
};

// POST - Create footer settings with columns and elements.
// Scope comes from `variant`: a layout-scoped variant ("layout_N[:design]")
// creates an override row; anything else creates the global default row.
export const createFooterSettings = async (req: Request, res: Response) => {
  try {
    const { columns, ...settingsData } = req.body;
    const scope = splitVariant(settingsData.variant).scope;

    // Check if settings already exist FOR THIS SCOPE
    const activeRows = await prisma.footerSettings.findMany({
      where: { isActive: true },
      select: { id: true, variant: true },
    });

    if (activeRows.some((row) => splitVariant(row.variant).scope === scope)) {
      return res.status(400).json({
        success: false,
        error:
          scope === "global"
            ? "Footer settings already exist. Use PUT to update."
            : `Footer settings for ${scope} already exist. Use PUT to update.`,
      });
    }

    const footerSettings = await prisma.footerSettings.create({
      data: {
        ...settingsData,
        variant: encodeVariant(scope, settingsData.variant),
        isActive: true,
        columns: columns
          ? {
              create: columns.map((column: any) => ({
                title: column.title,
                isVisible: column.isVisible !== undefined ? column.isVisible : true,
                elements: column.elements
                  ? {
                      create: column.elements.map((element: any) => ({
                        label: element.label,
                        url: element.url,
                        displayOrder: element.displayOrder || 0,
                        isVisible: element.isVisible !== undefined ? element.isVisible : true,
                        openInNewTab: element.openInNewTab || false,
                      })),
                    }
                  : undefined,
              })),
            }
          : undefined,
      },
      include: {
        columns: {
          include: {
            elements: true,
          },
        },
      },
    });

    return res.status(201).json({
      success: true,
      message: "Footer settings created successfully",
      data: footerSettings,
    });
  } catch (error) {
    console.error("Error creating footer settings:", error);
    return res.status(500).json({
      success: false,
      error: "Failed to create footer settings",
    });
  }
};

// PUT - Update footer settings for one scope.
// Target scope = `?layout=layout_N` query param, else the scope encoded in the
// body's `variant`, else "global". When the scope has no row yet, the global
// default row is cloned into a new override first (create-on-first-edit), so
// per-layout edits never touch another scope's configuration.
export const updateFooterSettings = async (req: Request, res: Response) => {
  try {
    const { columns, ...settingsData } = req.body;

    const queryScope = normalizeLayoutParam(req.query.layout);
    const targetScope: FooterScope =
      queryScope ?? splitVariant(settingsData.variant).scope;

    const activeRows = await prisma.footerSettings.findMany({
      where: { isActive: true },
      include: FOOTER_ADMIN_INCLUDE,
    });

    let existingSettings = activeRows.find(
      (row) => splitVariant(row.variant).scope === targetScope,
    );

    if (!existingSettings) {
      if (targetScope === "global") {
        return res.status(404).json({
          success: false,
          error: "Footer settings not found",
        });
      }

      // No override row yet — materialize one from the global default.
      const globalRow = activeRows.find(
        (row) => splitVariant(row.variant).scope === "global",
      );
      if (!globalRow) {
        return res.status(404).json({
          success: false,
          error:
            "No global footer settings to base the layout override on. Create the global footer first.",
        });
      }

      const cloneData: any = {
        ...settingsData,
        // Keep the global row's design choice unless the body overrides it.
        variant: encodeVariant(
          targetScope,
          settingsData.variant !== undefined ? settingsData.variant : globalRow.variant,
        ),
      };
      delete cloneData.id;
      delete cloneData.createdAt;
      delete cloneData.updatedAt;

      const cloned = await cloneFooterSettings(globalRow, cloneData);
      return res.status(200).json({
        success: true,
        message: `Footer settings for ${targetScope} created from the global default`,
        data: cloned,
      });
    }

    // Update settings — re-encode variant so it always matches the target
    // scope (a bare design id sent for a layout scope becomes "layout_N:design").
    const updateData: any = { ...settingsData };
    if ("variant" in updateData) {
      updateData.variant = encodeVariant(targetScope, updateData.variant);
    }
    delete updateData.id;
    delete updateData.createdAt;
    delete updateData.updatedAt;

    const updatedSettings = await prisma.footerSettings.update({
      where: { id: existingSettings.id },
      data: updateData,
      include: {
        columns: {
          include: {
            elements: true,
          },
        },
      },
    });

    return res.status(200).json({
      success: true,
      message: "Footer settings updated successfully",
      data: updatedSettings,
    });
  } catch (error) {
    console.error("Error updating footer settings:", error);
    return res.status(500).json({
      success: false,
      error: "Failed to update footer settings",
    });
  }
};

// PUT - Update footer settings by ID
export const updateFooterSettingsById = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { columns, ...settingsData } = req.body;

    const updatedSettings = await prisma.footerSettings.update({
      where: { id },
      data: settingsData,
      include: {
        columns: {
          include: {
            elements: true,
          },
        },
      },
    });

    return res.status(200).json({
      success: true,
      message: "Footer settings updated successfully",
      data: updatedSettings,
    });
  } catch (error) {
    console.error("Error updating footer settings:", error);
    return res.status(500).json({
      success: false,
      error: "Failed to update footer settings",
    });
  }
};

// DELETE - Soft delete footer settings for one scope (`?layout=layout_N`
// targets that layout's override; no param → the global default row).
export const deleteFooterSettings = async (req: Request, res: Response) => {
  try {
    const scope = normalizeLayoutParam(req.query.layout) ?? "global";

    const activeRows = await prisma.footerSettings.findMany({
      where: { isActive: true },
      select: { id: true, variant: true },
    });
    const existingSettings = activeRows.find(
      (row) => splitVariant(row.variant).scope === scope,
    );

    if (!existingSettings) {
      return res.status(404).json({
        success: false,
        error:
          scope === "global"
            ? "Footer settings not found"
            : `Footer settings for ${scope} not found`,
      });
    }

    // Soft delete by setting isActive to false
    await prisma.footerSettings.update({
      where: { id: existingSettings.id },
      data: { isActive: false },
    });

    return res.status(200).json({
      success: true,
      message: "Footer settings deleted successfully",
    });
  } catch (error) {
    console.error("Error deleting footer settings:", error);
    return res.status(500).json({
      success: false,
      error: "Failed to delete footer settings",
    });
  }
};

// DELETE - Hard delete footer settings by ID (cascades to columns and elements)
export const deleteFooterSettingsById = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    await prisma.footerSettings.delete({
      where: { id },
    });

    return res.status(200).json({
      success: true,
      message: "Footer settings deleted successfully",
    });
  } catch (error) {
    console.error("Error deleting footer settings:", error);
    return res.status(500).json({
      success: false,
      error: "Failed to delete footer settings",
    });
  }
};

// ===== COLUMN MANAGEMENT =====

// POST - Add a new column to footer settings
export const addFooterColumn = async (req: Request, res: Response) => {
  try {
    const { footerSettingsId } = req.params;
    const { elements, ...columnData } = req.body;

    const column = await prisma.footerColumn.create({
      data: {
        ...columnData,
        footerSettingsId,
        isVisible: columnData.isVisible !== undefined ? columnData.isVisible : true,
        elements: elements
          ? {
              create: elements.map((element: any) => ({
                label: element.label,
                url: element.url,
                displayOrder: element.displayOrder || 0,
                isVisible: element.isVisible !== undefined ? element.isVisible : true,
                openInNewTab: element.openInNewTab || false,
              })),
            }
          : undefined,
      },
      include: {
        elements: true,
      },
    });

    return res.status(201).json({
      success: true,
      message: "Footer column added successfully",
      data: column,
    });
  } catch (error) {
    console.error("Error adding footer column:", error);
    return res.status(500).json({
      success: false,
      error: "Failed to add footer column",
    });
  }
};

// PUT - Update a footer column
export const updateFooterColumn = async (req: Request, res: Response) => {
  try {
    const { columnId } = req.params;
    const { elements, ...columnData } = req.body;

    const column = await prisma.footerColumn.update({
      where: { id: columnId },
      data: columnData,
      include: {
        elements: true,
      },
    });

    return res.status(200).json({
      success: true,
      message: "Footer column updated successfully",
      data: column,
    });
  } catch (error) {
    console.error("Error updating footer column:", error);
    return res.status(500).json({
      success: false,
      error: "Failed to update footer column",
    });
  }
};

// DELETE - Delete a footer column (cascades to elements)
export const deleteFooterColumn = async (req: Request, res: Response) => {
  try {
    const { columnId } = req.params;

    await prisma.footerColumn.delete({
      where: { id: columnId },
    });

    return res.status(200).json({
      success: true,
      message: "Footer column deleted successfully",
    });
  } catch (error) {
    console.error("Error deleting footer column:", error);
    return res.status(500).json({
      success: false,
      error: "Failed to delete footer column",
    });
  }
};

// ===== ELEMENT MANAGEMENT =====

// POST - Add a new element to a column
export const addFooterElement = async (req: Request, res: Response) => {
  try {
    const { columnId } = req.params;

    const element = await prisma.footerElement.create({
      data: {
        ...req.body,
        footerColumnId: columnId,
        displayOrder: req.body.displayOrder || 0,
        isVisible: req.body.isVisible !== undefined ? req.body.isVisible : true,
        openInNewTab: req.body.openInNewTab || false,
      },
    });

    return res.status(201).json({
      success: true,
      message: "Footer element added successfully",
      data: element,
    });
  } catch (error) {
    console.error("Error adding footer element:", error);
    return res.status(500).json({
      success: false,
      error: "Failed to add footer element",
    });
  }
};

// PUT - Update a footer element
export const updateFooterElement = async (req: Request, res: Response) => {
  try {
    const { elementId } = req.params;

    const element = await prisma.footerElement.update({
      where: { id: elementId },
      data: req.body,
    });

    return res.status(200).json({
      success: true,
      message: "Footer element updated successfully",
      data: element,
    });
  } catch (error) {
    console.error("Error updating footer element:", error);
    return res.status(500).json({
      success: false,
      error: "Failed to update footer element",
    });
  }
};

// DELETE - Delete a footer element
export const deleteFooterElement = async (req: Request, res: Response) => {
  try {
    const { elementId } = req.params;

    await prisma.footerElement.delete({
      where: { id: elementId },
    });

    return res.status(200).json({
      success: true,
      message: "Footer element deleted successfully",
    });
  } catch (error) {
    console.error("Error deleting footer element:", error);
    return res.status(500).json({
      success: false,
      error: "Failed to delete footer element",
    });
  }
};