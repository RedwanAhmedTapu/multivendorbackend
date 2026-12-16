// src/modules/courier/export/courier.export.ts
//
// Server-side XLSX exports for the Courier Integration Hub (Phase 3).
//
// Built with ExcelJS (the project's existing convention — see
// modules/payouts/payout.export.ts). Everything is derived from stored
// catalogue/mapping rows; no provider call and no credential is ever read.
//
// Sheets produced (only when they have rows):
//   Overview | Cities | Zones | Areas | Thanas | Other Levels |
//   Mappings | Missing Locations | Unverified & Legacy
// A dry-run export gets its own single-sheet builder.

import ExcelJS from "exceljs";

export interface ExportProviderLabel {
  id: string;
  slug: string;
  displayName: string;
}

export interface ExportLocationRow {
  courierProviderId: string;
  providerName?: string | null;
  externalId: string;
  externalParentId?: string | null;
  level: string;
  name: string;
  nameLocal?: string | null;
  cityExternalId?: string | null;
  zoneExternalId?: string | null;
  areaExternalId?: string | null;
  cityName?: string | null;
  zoneName?: string | null;
  areaName?: string | null;
  homeDeliveryAvailable?: boolean;
  pickupAvailable?: boolean;
  isPresent?: boolean;
  deactivatedAt?: Date | string | null;
  lastSeenAt?: Date | string | null;
  lastSyncRunId?: string | null;
}

export interface ExportMappingRow {
  id: string;
  courierProviderId: string;
  providerName?: string | null;
  environment?: string | null;
  locationId: string;
  locationName?: string | null;
  districtName?: string | null;
  courierCityId?: string | null;
  courierZoneId?: string | null;
  courierAreaId?: string | null;
  courierCityName?: string | null;
  courierZoneName?: string | null;
  courierAreaName?: string | null;
  homeDeliveryAvailable?: boolean;
  pickupAvailable?: boolean;
  isActive?: boolean;
  legacyUnverified?: boolean;
  lastSyncedAt?: Date | string | null;
}

export interface ExportFilters {
  q?: string;
  level?: string;
  isPresent?: boolean;
  mapped?: "yes" | "no";
}

const LEVEL_SHEETS: Array<[string, string]> = [
  ["CITY", "Cities"],
  ["ZONE", "Zones"],
  ["AREA", "Areas"],
  ["THANA", "Thanas"],
];

const SHEET_OTHER = "Other Levels";
const SHEET_MAPPINGS = "Mappings";
const SHEET_MISSING = "Missing Locations";
const SHEET_LEGACY = "Unverified & Legacy";

const HEADER_FILL: ExcelJS.FillPattern = {
  type: "pattern",
  pattern: "solid",
  fgColor: { argb: "FF1F5F7A" }, // deep blue-teal
};
const ALT_FILL: ExcelJS.FillPattern = {
  type: "pattern",
  pattern: "solid",
  fgColor: { argb: "FFF2F7F9" },
};
const THIN_BORDER: Partial<ExcelJS.Borders> = {
  top: { style: "thin", color: { argb: "FFD9E2E8" } },
  left: { style: "thin", color: { argb: "FFD9E2E8" } },
  bottom: { style: "thin", color: { argb: "FFD9E2E8" } },
  right: { style: "thin", color: { argb: "FFD9E2E8" } },
};

function styleHeaderRow(ws: ExcelJS.Worksheet) {
  const row = ws.getRow(1);
  row.font = { bold: true, color: { argb: "FFFFFFFF" }, size: 11 };
  row.fill = HEADER_FILL;
  row.alignment = { vertical: "middle", wrapText: true };
  row.height = 22;
  row.eachCell((cell) => {
    cell.border = THIN_BORDER;
  });
  ws.views = [{ state: "frozen", ySplit: 1 }];
}

function finishSheet(ws: ExcelJS.Worksheet) {
  styleHeaderRow(ws);
  ws.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: 1, column: Math.max(1, ws.columnCount) },
  };
  ws.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    row.eachCell((cell) => {
      cell.border = THIN_BORDER;
      cell.alignment = { vertical: "top", wrapText: true };
      if (rowNumber % 2 === 0) cell.fill = ALT_FILL;
    });
  });
  ws.pageSetup = {
    orientation: "landscape",
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 0,
    margins: { left: 0.4, right: 0.4, top: 0.5, bottom: 0.5, header: 0.2, footer: 0.2 },
  };
}

const dt = (v?: Date | string | null) =>
  v ? new Date(v).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" }) : "";
const yn = (v?: boolean | null) => (v ? "Yes" : "No");
const s = (v?: unknown) => (v === null || v === undefined ? "" : String(v));

function locationColumns(ws: ExcelJS.Worksheet) {
  ws.columns = [
    { header: "Provider", key: "provider", width: 16 },
    { header: "Environment", key: "environment", width: 12 },
    { header: "Level", key: "level", width: 8 },
    { header: "Name", key: "name", width: 30 },
    { header: "Local Name", key: "nameLocal", width: 22 },
    { header: "City Name", key: "cityName", width: 20 },
    { header: "City ID", key: "cityId", width: 10 },
    { header: "Zone Name", key: "zoneName", width: 24 },
    { header: "Zone ID", key: "zoneId", width: 10 },
    { header: "Area Name", key: "areaName", width: 26 },
    { header: "Area ID", key: "areaId", width: 10 },
    { header: "Parent External ID", key: "parentId", width: 16 },
    { header: "External ID", key: "externalId", width: 14 },
    { header: "Home Delivery", key: "home", width: 12 },
    { header: "Pickup", key: "pickup", width: 9 },
    { header: "Sync Status", key: "syncStatus", width: 12 },
    { header: "Last Seen", key: "lastSeen", width: 20 },
    { header: "Deactivated At", key: "deactivated", width: 20 },
  ];
}

function mappingColumns(ws: ExcelJS.Worksheet) {
  ws.columns = [
    { header: "Provider", key: "provider", width: 16 },
    { header: "Environment", key: "environment", width: 12 },
    { header: "City Name", key: "cityName", width: 20 },
    { header: "City ID", key: "cityId", width: 10 },
    { header: "Zone Name", key: "zoneName", width: 24 },
    { header: "Zone ID", key: "zoneId", width: 10 },
    { header: "Area Name", key: "areaName", width: 26 },
    { header: "Area ID", key: "areaId", width: 12 },
    { header: "Master Thana", key: "thana", width: 26 },
    { header: "Master District", key: "district", width: 20 },
    { header: "Mapping Status", key: "status", width: 16 },
    { header: "Home Delivery", key: "home", width: 12 },
    { header: "Pickup", key: "pickup", width: 9 },
    { header: "Last Synced", key: "lastSynced", width: 20 },
    { header: "Mapping ID", key: "id", width: 28 },
  ];
}

const mappingStatus = (m: ExportMappingRow) =>
  m.isActive === false ? "Inactive" : m.legacyUnverified ? "Legacy — Unverified" : "Verified";

/** Colour the Mapping Status column so Verified/Legacy/Inactive scan at a glance. */
function tintStatusColumn(ws: ExcelJS.Worksheet, colIndex: number) {
  const fills: Record<string, string> = {
    Verified: "FFC6EFCE",
    "Legacy — Unverified": "FFFFEB9C",
    Inactive: "FFD9D9D9",
  };
  ws.eachRow((row, n) => {
    if (n === 1) return;
    const cell = row.getCell(colIndex);
    const argb = fills[String(cell.value ?? "")];
    if (argb) cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb } };
  });
}

function addLocationRows(ws: ExcelJS.Worksheet, rows: ExportLocationRow[], environment: string) {
  locationColumns(ws);
  for (const r of rows) {
    ws.addRow({
      provider: r.providerName ?? r.courierProviderId,
      environment,
      level: r.level,
      name: r.name,
      nameLocal: r.nameLocal ?? "",
      cityName: r.cityName ?? "",
      cityId: s(r.cityExternalId),
      zoneName: r.zoneName ?? "",
      zoneId: s(r.zoneExternalId),
      areaName: r.areaName ?? "",
      areaId: s(r.areaExternalId ?? r.externalId),
      parentId: s(r.externalParentId),
      externalId: r.externalId,
      home: yn(r.homeDeliveryAvailable),
      pickup: yn(r.pickupAvailable),
      syncStatus: r.isPresent === false ? "Removed" : "Present",
      lastSeen: dt(r.lastSeenAt),
      deactivated: dt(r.deactivatedAt),
    });
  }
  finishSheet(ws);
  // Tint the Sync Status column (col 16).
  const fills: Record<string, string> = { Present: "FFC6EFCE", Removed: "FFFFC7CE" };
  ws.eachRow((row, n) => {
    if (n === 1) return;
    const cell = row.getCell(16);
    const argb = fills[String(cell.value ?? "")];
    if (argb) cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb } };
  });
}

function addMappingRows(ws: ExcelJS.Worksheet, rows: ExportMappingRow[], environment: string) {
  mappingColumns(ws);
  for (const r of rows) {
    ws.addRow({
      provider: r.providerName ?? r.courierProviderId,
      environment: r.environment ?? environment,
      cityName: r.courierCityName ?? "",
      cityId: s(r.courierCityId),
      zoneName: r.courierZoneName ?? "",
      zoneId: s(r.courierZoneId),
      areaName: r.courierAreaName ?? "",
      areaId: s(r.courierAreaId),
      thana: r.locationName ?? "",
      district: r.districtName ?? "",
      status: mappingStatus(r),
      home: yn(r.homeDeliveryAvailable),
      pickup: yn(r.pickupAvailable),
      lastSynced: dt(r.lastSyncedAt),
      id: r.id,
    });
  }
  finishSheet(ws);
  tintStatusColumn(ws, 11);
}

export interface CourierExportInput {
  environment: string;
  providers: ExportProviderLabel[];
  /** Provider ids actually included in this export. */
  providerIds: string[];
  locations: ExportLocationRow[];
  mappings: ExportMappingRow[];
  filters?: ExportFilters;
  generatedAt?: Date;
}

/**
 * Full catalogue + mapping workbook. Sheets appear only when they contain
 * rows, so a provider with no synced locations still exports its mappings.
 */
export async function buildCourierWorkbook(input: CourierExportInput): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "FinixMart";
  wb.created = input.generatedAt ?? new Date();

  const providerName = (id: string) =>
    input.providers.find((p) => p.id === id)?.displayName ?? id;
  const locs = input.locations.map((r) => ({ ...r, providerName: providerName(r.courierProviderId) }));
  const maps = input.mappings.map((r) => ({ ...r, providerName: providerName(r.courierProviderId) }));

  // ── Overview ────────────────────────────────────────────────────────────
  const overview = wb.addWorksheet("Overview");
  overview.columns = [
    { header: "Field", key: "field", width: 30 },
    { header: "Value", key: "value", width: 60 },
  ];
  const byLevel = new Map<string, number>();
  for (const l of locs) byLevel.set(l.level, (byLevel.get(l.level) ?? 0) + 1);
  const overviewRows: Array<[string, string]> = [
    ["Generated at", dt(input.generatedAt ?? new Date())],
    ["Environment", input.environment],
    ["Providers", input.providerIds.map(providerName).join(", ") || "—"],
    ["Location rows", String(locs.length)],
    ["Present locations", String(locs.filter((l) => l.isPresent !== false).length)],
    ["Removed locations", String(locs.filter((l) => l.isPresent === false).length)],
    ["Saved mappings", String(maps.length)],
    ["Verified mappings", String(maps.filter((m) => m.isActive !== false && !m.legacyUnverified).length)],
    ["Legacy / unverified mappings", String(maps.filter((m) => m.legacyUnverified).length)],
    ["Inactive mappings", String(maps.filter((m) => m.isActive === false).length)],
    ["Levels", [...byLevel.entries()].map(([k, v]) => `${k}: ${v}`).join(", ") || "—"],
  ];
  if (input.filters) {
    overviewRows.push([
      "Applied filters",
      Object.entries(input.filters)
        .filter(([, v]) => v !== undefined && v !== "")
        .map(([k, v]) => `${k}=${v}`)
        .join(", ") || "none",
    ]);
  }
  for (const [field, value] of overviewRows) overview.addRow({ field, value });
  finishSheet(overview);

  // ── Level sheets ────────────────────────────────────────────────────────
  const known = new Set(LEVEL_SHEETS.map(([lvl]) => lvl));
  const otherLevels = [...new Set(locs.map((l) => l.level).filter((lvl) => !known.has(lvl)))];
  const buckets: Array<[string, ExportLocationRow[]]> = [
    ...LEVEL_SHEETS.map(([lvl, sheet]): [string, ExportLocationRow[]] => [
      sheet,
      locs.filter((l) => l.level === lvl),
    ]),
    ...(otherLevels.length
      ? [[SHEET_OTHER, locs.filter((l) => !known.has(l.level))] as [string, ExportLocationRow[]]]
      : []),
  ];
  for (const [sheetName, rows] of buckets) {
    if (!rows.length) continue;
    const ws = wb.addWorksheet(sheetName);
    addLocationRows(ws, rows, input.environment);
  }

  // ── Mappings ────────────────────────────────────────────────────────────
  if (maps.length) {
    const ws = wb.addWorksheet(SHEET_MAPPINGS);
    addMappingRows(ws, maps, input.environment);
  }

  // ── Missing / removed locations ─────────────────────────────────────────
  const missing = locs.filter((l) => l.isPresent === false);
  if (missing.length) {
    const ws = wb.addWorksheet(SHEET_MISSING);
    addLocationRows(ws, missing, input.environment);
    ws.getCell("A1").value = "Locations no longer returned by the provider (deactivated, never deleted)";
  }

  // ── Unverified / legacy / inactive mappings ─────────────────────────────
  const flagged = maps.filter((m) => m.legacyUnverified || m.isActive === false);
  if (flagged.length) {
    const ws = wb.addWorksheet(SHEET_LEGACY);
    addMappingRows(ws, flagged, input.environment);
    ws.getCell("A1").value = "Mappings needing review or currently inactive";
  }

  const buffer = await wb.xlsx.writeBuffer();
  return Buffer.from(buffer as ArrayBuffer);
}

// ── Dry-run export ─────────────────────────────────────────────────────────

export interface PreviewExportRow {
  unitKey: string;
  name: string;
  cityName?: string | null;
  zoneName?: string | null;
  cityExternalId?: string | null;
  zoneExternalId?: string | null;
  areaId?: string | null;
  areaName?: string | null;
  representative?: boolean;
  memberCount?: number;
  homeDeliveryAvailable?: boolean;
  pickupAvailable?: boolean;
  status: string;
  method?: string | null;
  reason?: string | null;
  masterLocationId?: string | null;
  masterName?: string | null;
  masterDistrict?: string | null;
  candidates?: Array<{ name: string; district: string }>;
}

export async function buildPreviewWorkbook(input: {
  providerName: string;
  environment: string;
  stats: Record<string, number>;
  rows: PreviewExportRow[];
}): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "FinixMart";
  wb.created = new Date();

  const overview = wb.addWorksheet("Summary");
  overview.columns = [
    { header: "Field", key: "field", width: 26 },
    { header: "Value", key: "value", width: 40 },
  ];
  overview.addRow({ field: "Provider", value: input.providerName });
  overview.addRow({ field: "Environment", value: input.environment });
  overview.addRow({ field: "Generated at", value: dt(new Date()) });
  for (const [k, v] of Object.entries(input.stats)) {
    overview.addRow({ field: k, value: String(v) });
  }
  finishSheet(overview);

  const ws = wb.addWorksheet("Dry-run decisions");
  ws.columns = [
    { header: "Provider unit", key: "name", width: 28 },
    { header: "City", key: "city", width: 18 },
    { header: "Zone", key: "zone", width: 22 },
    { header: "City ID", key: "cityId", width: 10 },
    { header: "Zone ID", key: "zoneId", width: 10 },
    { header: "Representative Area", key: "repArea", width: 24 },
    { header: "Area ID", key: "areaId", width: 10 },
    { header: "Areas in zone", key: "members", width: 12 },
    { header: "Home Delivery", key: "home", width: 12 },
    { header: "Pickup", key: "pickup", width: 9 },
    { header: "Decision", key: "status", width: 16 },
    { header: "Method", key: "method", width: 10 },
    { header: "Master thana", key: "master", width: 26 },
    { header: "Master district", key: "district", width: 20 },
    { header: "Candidates", key: "candidates", width: 40 },
    { header: "Reason", key: "reason", width: 50 },
    { header: "Unit key", key: "unitKey", width: 30 },
  ];
  for (const r of input.rows) {
    ws.addRow({
      name: r.name,
      city: r.cityName ?? "",
      zone: r.zoneName ?? "",
      cityId: s(r.cityExternalId),
      zoneId: s(r.zoneExternalId),
      repArea: r.representative ? r.areaName ?? "" : "",
      areaId: s(r.areaId),
      members: r.memberCount ?? "",
      home: yn(r.homeDeliveryAvailable),
      pickup: yn(r.pickupAvailable),
      status: r.status,
      method: r.method ?? "",
      master: r.masterName ?? "",
      district: r.masterDistrict ?? "",
      candidates: (r.candidates ?? []).map((c) => `${c.name} (${c.district})`).join("; "),
      reason: r.reason ?? "",
      unitKey: r.unitKey,
    });
  }
  finishSheet(ws);
  const statusFills: Record<string, string> = {
    AUTO: "FFC6EFCE",
    NEEDS_REVIEW: "FFFFEB9C",
    UNMATCHED: "FFD9D9D9",
    ALREADY_MAPPED: "FFBDD7EE",
  };
  ws.eachRow((row, n) => {
    if (n === 1) return;
    const cell = row.getCell(11);
    const argb = statusFills[String(cell.value ?? "")];
    if (argb) cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb } };
  });

  const buffer = await wb.xlsx.writeBuffer();
  return Buffer.from(buffer as ArrayBuffer);
}
