import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import initSqlJs from "sql.js/dist/sql-asm.js";

type SqlJsStatement = {
	bind: (params: unknown[]) => void;
	step: () => boolean;
	getAsObject: () => Record<string, unknown>;
	free: () => void;
};

type SqlJsDatabase = {
	prepare: (sql: string) => SqlJsStatement;
	close: () => void;
};

type SqlJsModule = {
	Database: new (data?: Uint8Array) => SqlJsDatabase;
};

export type ZoteroLibraryLocator =
	| { type: "library" }
	| { type: "group"; groupID: string };

export type ZoteroItemMatch = {
	itemID: number;
	itemKey: string;
	itemType: string | null;
	title: string | null;
	doi: string | null;
};

export type ZoteroAttachment = {
	attachmentItemID: number;
	attachmentKey: string;
	path: string | null;
	contentType: string | null;
};

export type ZoteroDbOptions = {
	sqlitePath: string;
	copyDbToTemp: boolean;
};

export type ZoteroIdentifiers = {
	doi?: string;
	title?: string;
	zoteroUrl?: string;
};

type BetterBibTeXCiteKeyMatch = {
	itemID: number;
};

function safeString(v: unknown): string | undefined {
	if (typeof v !== "string") return undefined;
	const trimmed = v.trim();
	return trimmed.length ? trimmed : undefined;
}

function escapeLike(s: string): string {
	return s.replace(/[\\%_]/g, (m) => `\\${m}`);
}

function queryOne<T extends Record<string, unknown>>(
	db: SqlJsDatabase,
	sql: string,
	params: unknown[] = [],
): T | undefined {
	const stmt = db.prepare(sql);
	try {
		stmt.bind(params);
		if (!stmt.step()) return undefined;
		return stmt.getAsObject() as T;
	} finally {
		stmt.free();
	}
}

function queryAll<T extends Record<string, unknown>>(
	db: SqlJsDatabase,
	sql: string,
	params: unknown[] = [],
): T[] {
	const stmt = db.prepare(sql);
	try {
		stmt.bind(params);
		const rows: T[] = [];
		while (stmt.step()) {
			rows.push(stmt.getAsObject() as T);
		}
		return rows;
	} finally {
		stmt.free();
	}
}

function tableExists(db: SqlJsDatabase, tableName: string): boolean {
	const row = queryOne<{ ok: number }>(
		db,
		`SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name = ? LIMIT 1`,
		[tableName],
	);
	return row?.ok === 1;
}

function getFieldId(db: SqlJsDatabase, fieldName: string): number | null {
	if (!tableExists(db, "fields")) return null;
	const row = queryOne<{ fieldID: number }>(db, `SELECT fieldID FROM fields WHERE fieldName = ? LIMIT 1`, [
		fieldName,
	]);
	return row?.fieldID ?? null;
}

function getItemType(db: SqlJsDatabase, itemTypeID: number): string | null {
	if (!tableExists(db, "itemTypes")) return null;
	const row = queryOne<{ typeName: string }>(db, `SELECT typeName FROM itemTypes WHERE itemTypeID = ? LIMIT 1`, [
		itemTypeID,
	]);
	return row?.typeName ?? null;
}

function copyDbIfNeeded(sqlitePath: string, copyDbToTemp: boolean): { openPath: string; cleanup: () => void } {
	if (!copyDbToTemp) return { openPath: sqlitePath, cleanup: () => undefined };

	const baseName = path.basename(sqlitePath);
	const tmpPath = path.join(os.tmpdir(), `obsidian-zotero-${Date.now()}-${baseName}`);
	fs.copyFileSync(sqlitePath, tmpPath);
	return {
		openPath: tmpPath,
		cleanup: () => {
			try {
				fs.unlinkSync(tmpPath);
			} catch {
			}
		},
	};
}

export function parseZoteroLibraryFromUrl(zoteroUrl: string | undefined): ZoteroLibraryLocator {
	const url = safeString(zoteroUrl);
	if (!url) return { type: "library" };
	const groupMatch = url.match(/zotero:\/\/select\/groups\/(\d+)\//i);
	if (groupMatch?.[1]) return { type: "group", groupID: groupMatch[1] };
	return { type: "library" };
}

export function extractItemKeyFromZoteroUrl(zoteroUrl: string | undefined): string | undefined {
	const url = safeString(zoteroUrl);
	if (!url) return undefined;

	const keyMatch = url.match(/\/items\/([A-Z0-9]{8})(?:[/?#]|$)/i);
	if (keyMatch?.[1]) return keyMatch[1].toUpperCase();

	return undefined;
}

export function extractBetterBibTeXCiteKeyFromZoteroUrl(zoteroUrl: string | undefined): string | undefined {
	const url = safeString(zoteroUrl);
	if (!url) return undefined;
	const citeKeyMatch = url.match(/zotero:\/\/select\/items\/@(.+)$/i);
	return safeString(citeKeyMatch?.[1]);
}

function findItemByItemKey(db: SqlJsDatabase, itemKey: string): ZoteroItemMatch | null {
	if (!tableExists(db, "items")) return null;
	const row = queryOne<{ itemID: number; itemKey: string; itemTypeID: number }>(
		db,
		`SELECT itemID, key AS itemKey, itemTypeID
       FROM items
       WHERE key = ?
       LIMIT 1`,
		[itemKey],
	);

	if (!row) return null;
	return {
		itemID: row.itemID,
		itemKey: row.itemKey,
		itemType: getItemType(db, row.itemTypeID),
		title: getItemTitle(db, row.itemID),
		doi: getItemDoi(db, row.itemID),
	};
}

function getItemDataValueByFieldName(db: SqlJsDatabase, itemID: number, fieldName: string): string | null {
	const fieldID = getFieldId(db, fieldName);
	if (fieldID == null) return null;
	if (!tableExists(db, "itemData") || !tableExists(db, "itemDataValues")) return null;

	const row = queryOne<{ value: string }>(
		db,
		`SELECT v.value AS value
       FROM itemData d
       JOIN itemDataValues v ON v.valueID = d.valueID
       WHERE d.itemID = ?
         AND d.fieldID = ?
       LIMIT 1`,
		[itemID, fieldID],
	);

	return row?.value ?? null;
}

function getItemTitle(db: SqlJsDatabase, itemID: number): string | null {
	return getItemDataValueByFieldName(db, itemID, "title");
}

function getItemDoi(db: SqlJsDatabase, itemID: number): string | null {
	return getItemDataValueByFieldName(db, itemID, "DOI");
}

function findItemByDoi(db: SqlJsDatabase, doi: string): ZoteroItemMatch | null {
	const fieldID = getFieldId(db, "DOI");
	if (fieldID == null) return null;
	if (!tableExists(db, "itemData") || !tableExists(db, "itemDataValues") || !tableExists(db, "items")) return null;

	const row = queryOne<{ itemID: number; itemKey: string; itemTypeID: number }>(
		db,
		`SELECT i.itemID, i.key AS itemKey, i.itemTypeID
       FROM itemData d
       JOIN itemDataValues v ON v.valueID = d.valueID
       JOIN items i ON i.itemID = d.itemID
       WHERE d.fieldID = ?
         AND v.value = ?
       LIMIT 1`,
		[fieldID, doi],
	);

	if (!row) return null;
	return {
		itemID: row.itemID,
		itemKey: row.itemKey,
		itemType: getItemType(db, row.itemTypeID),
		title: getItemTitle(db, row.itemID),
		doi: doi,
	};
}

function findItemByTitle(db: SqlJsDatabase, title: string): ZoteroItemMatch | null {
	const fieldID = getFieldId(db, "title");
	if (fieldID == null) return null;
	if (!tableExists(db, "itemData") || !tableExists(db, "itemDataValues") || !tableExists(db, "items")) return null;

	const likeValue = `%${escapeLike(title)}%`;
	const row = queryOne<{ itemID: number; itemKey: string; itemTypeID: number; matchedTitle: string }>(
		db,
		`SELECT i.itemID, i.key AS itemKey, i.itemTypeID, v.value AS matchedTitle
       FROM itemData d
       JOIN itemDataValues v ON v.valueID = d.valueID
       JOIN items i ON i.itemID = d.itemID
       WHERE d.fieldID = ?
         AND v.value LIKE ? ESCAPE '\\'
       ORDER BY LENGTH(v.value) ASC
       LIMIT 1`,
		[fieldID, likeValue],
	);

	if (!row) return null;
	return {
		itemID: row.itemID,
		itemKey: row.itemKey,
		itemType: getItemType(db, row.itemTypeID),
		title: row.matchedTitle,
		doi: getItemDoi(db, row.itemID),
	};
}

function findItemByBetterBibTeXCiteKey(db: SqlJsDatabase, citeKey: string): ZoteroItemMatch | null {
	const candidates = [
		{ table: "betterbibtex", citeKeyCol: "citeKey", itemIDCol: "itemID" },
		{ table: "betterbibtexCiteKeys", citeKeyCol: "citeKey", itemIDCol: "itemID" },
		{ table: "betterbibtex_citekeys", citeKeyCol: "citeKey", itemIDCol: "itemID" },
	];

	for (const c of candidates) {
		if (!tableExists(db, c.table)) continue;
		try {
			const row = queryOne<BetterBibTeXCiteKeyMatch>(
				db,
				`SELECT ${c.itemIDCol} AS itemID FROM ${c.table} WHERE ${c.citeKeyCol} = ? LIMIT 1`,
				[citeKey],
			);
			if (!row?.itemID) continue;
			const itemKeyRow = queryOne<{ itemID: number; itemKey: string; itemTypeID: number }>(
				db,
				`SELECT itemID, key AS itemKey, itemTypeID FROM items WHERE itemID = ? LIMIT 1`,
				[row.itemID],
			);
			if (!itemKeyRow) continue;
			return {
				itemID: itemKeyRow.itemID,
				itemKey: itemKeyRow.itemKey,
				itemType: getItemType(db, itemKeyRow.itemTypeID),
				title: getItemTitle(db, itemKeyRow.itemID),
				doi: getItemDoi(db, itemKeyRow.itemID),
			};
		} catch {
		}
	}

	return null;
}

export function findBestZoteroItem(db: SqlJsDatabase, identifiers: ZoteroIdentifiers): ZoteroItemMatch | null {
	const zoteroUrl = safeString(identifiers.zoteroUrl);
	const doi = safeString(identifiers.doi);
	const title = safeString(identifiers.title);

	const itemKey = extractItemKeyFromZoteroUrl(zoteroUrl);
	if (itemKey) {
		const byKey = findItemByItemKey(db, itemKey);
		if (byKey) return byKey;
	}

	const citeKey = extractBetterBibTeXCiteKeyFromZoteroUrl(zoteroUrl);
	if (citeKey) {
		const byCiteKey = findItemByBetterBibTeXCiteKey(db, citeKey);
		if (byCiteKey) return byCiteKey;
	}

	if (doi) {
		const byDoi = findItemByDoi(db, doi);
		if (byDoi) return byDoi;
	}

	if (title) {
		const byTitle = findItemByTitle(db, title);
		if (byTitle) return byTitle;
	}

	return null;
}

export function getPdfAttachmentsForItem(db: SqlJsDatabase, parentItemID: number): ZoteroAttachment[] {
	if (!tableExists(db, "itemAttachments") || !tableExists(db, "items")) return [];

	const rows = queryAll<ZoteroAttachment>(
		db,
		`SELECT a.itemID AS attachmentItemID, i.key AS attachmentKey, a.path AS path, a.contentType AS contentType
       FROM itemAttachments a
       JOIN items i ON i.itemID = a.itemID
       WHERE a.parentItemID = ?
       ORDER BY a.itemID ASC`,
		[parentItemID],
	);

	return (rows ?? []).filter((r) => !!r?.attachmentKey);
}

export function pickPdfAttachment(attachments: ZoteroAttachment[]): ZoteroAttachment | null {
	const pdfs = attachments.filter((a) => {
		const contentType = (a.contentType ?? "").toLowerCase();
		const p = (a.path ?? "").toLowerCase();
		if (contentType.includes("pdf")) return true;
		if (p.endsWith(".pdf")) return true;
		if (p.startsWith("storage:") && p.includes(".pdf")) return true;
		return false;
	});

	if (pdfs.length === 1) return pdfs[0] ?? null;
	if (pdfs.length > 1) return pdfs[0] ?? null;
	return null;
}

export function resolveAttachmentFilePath(storagePath: string, attachment: ZoteroAttachment): string | null {
	const p = safeString(attachment.path);
	if (!p) return null;

	if (p.startsWith("storage:")) {
		const rel = p.slice("storage:".length);
		if (!rel.length) return null;
		return path.join(storagePath, attachment.attachmentKey, rel);
	}

	if (path.isAbsolute(p)) return p;

	return null;
}

export function buildZoteroOpenPdfUrl(locator: ZoteroLibraryLocator, attachmentKey: string): string {
	if (locator.type === "group") {
		return `zotero://open-pdf/groups/${locator.groupID}/items/${attachmentKey}`;
	}
	return `zotero://open-pdf/library/items/${attachmentKey}`;
}

export function buildZoteroSelectItemUrl(locator: ZoteroLibraryLocator, itemKey: string): string {
	if (locator.type === "group") {
		return `zotero://select/groups/${locator.groupID}/items/${itemKey}`;
	}
	return `zotero://select/library/items/${itemKey}`;
}

let cachedSqlJs: Promise<SqlJsModule> | null = null;

async function getSqlJs(): Promise<SqlJsModule> {
	if (cachedSqlJs) return cachedSqlJs;
	cachedSqlJs = (initSqlJs as unknown as (config?: Record<string, unknown>) => Promise<SqlJsModule>)({});
	return cachedSqlJs;
}

export async function withZoteroDb<T>(
	options: ZoteroDbOptions,
	fn: (db: SqlJsDatabase) => Promise<T> | T,
): Promise<T> {
	const { openPath, cleanup } = copyDbIfNeeded(options.sqlitePath, options.copyDbToTemp);
	const SQL = await getSqlJs();
	const bytes = fs.readFileSync(openPath);
	const db = new SQL.Database(bytes);
	try {
		return await fn(db);
	} finally {
		try {
			db.close();
		} finally {
			cleanup();
		}
	}
}
