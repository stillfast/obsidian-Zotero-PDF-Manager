import { App, MarkdownView, Modal, Notice, Plugin } from "obsidian";
import { shell } from "electron";
import * as fs from "fs";
import {
	DEFAULT_SETTINGS,
	ZoteroPdfManagerSettings,
	ZoteroPdfManagerSettingTab,
} from "./settings";
import {
	buildZoteroOpenPdfUrl,
	buildZoteroSelectItemUrl,
	findBestZoteroItem,
	getPdfAttachmentsForItem,
	parseZoteroLibraryFromUrl,
	pickPdfAttachment,
	resolveAttachmentFilePath,
	withZoteroDb,
} from "./zoteroDb";

type NoteZoteroFrontmatter = {
	title?: string;
	doi?: string;
	zotero_url?: string;
	zoteroUrl?: string;
};

function safeString(v: unknown): string | undefined {
	if (typeof v !== "string") return undefined;
	const trimmed = v.trim();
	if (!trimmed.length) return undefined;
	if (trimmed.startsWith("`") && trimmed.endsWith("`") && trimmed.length > 1) {
		return trimmed.slice(1, -1).trim() || undefined;
	}
	return trimmed;
}

function getActiveNoteFrontmatter(app: App): { filePath: string | null; frontmatter: NoteZoteroFrontmatter } {
	const file = app.workspace.getActiveFile();
	if (!file) return { filePath: null, frontmatter: {} };
	const cache = app.metadataCache.getFileCache(file);
	const fm = (cache?.frontmatter ?? {}) as Record<string, unknown>;
	return {
		filePath: file.path,
		frontmatter: {
			title: safeString(fm.title),
			doi: safeString(fm.doi),
			zotero_url: safeString(fm.zotero_url),
			zoteroUrl: safeString(fm.zoteroUrl),
		},
	};
}

function pickZoteroUrl(frontmatter: NoteZoteroFrontmatter): string | undefined {
	return safeString(frontmatter.zotero_url) ?? safeString(frontmatter.zoteroUrl);
}

class TextModal extends Modal {
	private readonly titleText: string;
	private readonly bodyText: string;

	constructor(app: App, titleText: string, bodyText: string) {
		super(app);
		this.titleText = titleText;
		this.bodyText = bodyText;
	}

	onOpen(): void {
		const { contentEl, titleEl } = this;
		titleEl.setText(this.titleText);
		contentEl.empty();
		const pre = contentEl.createEl("pre");
		pre.setText(this.bodyText);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

export default class ZoteroPdfManagerPlugin extends Plugin {
	settings: ZoteroPdfManagerSettings;

	async onload() {
		await this.loadSettings();
		this.addSettingTab(new ZoteroPdfManagerSettingTab(this.app, this));

		this.addCommand({
			id: "zotero-debug-frontmatter",
			name: "Zotero: Debug - 显示当前笔记 frontmatter",
			callback: () => this.debugShowFrontmatter(),
		});

		this.addCommand({
			id: "zotero-debug-search-item",
			name: "Zotero: Debug - 查询 Zotero item（doi/title/zotero_url）",
			callback: () => this.debugSearchItem(),
		});

		this.addCommand({
			id: "zotero-debug-attachments",
			name: "Zotero: Debug - 列出 Zotero 附件与 PDF 路径",
			callback: () => this.debugListAttachments(),
		});

		this.addCommand({
			id: "zotero-open-pdf",
			name: "Zotero: 打开 PDF（按设置）",
			callback: () => this.openPdfUsingSettings(),
		});

		this.addCommand({
			id: "zotero-open-pdf-system",
			name: "Zotero: 用系统默认程序打开 PDF",
			callback: () => this.openPdfWithSystem(),
		});

		this.addCommand({
			id: "zotero-open-pdf-zotero",
			name: "Zotero: 用 Zotero 打开 PDF",
			callback: () => this.openPdfWithZotero(),
		});

		if (this.settings.debugMode) {
			this.addRibbonIcon("file-search", "Zotero PDF Manager (debug)", () => {
				this.debugListAttachments();
			});
		}
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, (await this.loadData()) as Partial<ZoteroPdfManagerSettings>);
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	private debugLog(message: string, data?: unknown): void {
		if (!this.settings.debugMode) return;
		console.log(`[Zotero PDF Manager] ${message}`, data);
	}

	private ensureMarkdownActive(): boolean {
		const markdownView = this.app.workspace.getActiveViewOfType(MarkdownView);
		return !!markdownView;
	}

	private async debugShowFrontmatter(): Promise<void> {
		if (!this.ensureMarkdownActive()) {
			new Notice("请先打开一个 Markdown 笔记。");
			return;
		}
		const { filePath, frontmatter } = getActiveNoteFrontmatter(this.app);
		const payload = { filePath, frontmatter, usedZoteroUrl: pickZoteroUrl(frontmatter) };
		this.debugLog("frontmatter", payload);
		new TextModal(this.app, "Zotero: frontmatter", JSON.stringify(payload, null, 2)).open();
	}

	private async debugSearchItem(): Promise<void> {
		if (!this.ensureMarkdownActive()) {
			new Notice("请先打开一个 Markdown 笔记。");
			return;
		}
		const { filePath, frontmatter } = getActiveNoteFrontmatter(this.app);
		const zoteroUrl = pickZoteroUrl(frontmatter);
		const identifiers = { doi: frontmatter.doi, title: frontmatter.title, zoteroUrl };

		try {
			const result = await withZoteroDb(
				{ sqlitePath: this.settings.zoteroSqlitePath, copyDbToTemp: this.settings.copyDbToTemp },
				(db) => {
					const item = findBestZoteroItem(db, identifiers);
					const locator = parseZoteroLibraryFromUrl(zoteroUrl);
					return {
						filePath,
						identifiers,
						item,
						zoteroSelectItemUrl: item ? buildZoteroSelectItemUrl(locator, item.itemKey) : null,
					};
				},
			);

			this.debugLog("search item result", result);
			new TextModal(this.app, "Zotero: item 查询结果", JSON.stringify(result, null, 2)).open();
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			this.debugLog("search item error", e);
			new Notice(`Zotero 数据库查询失败：${msg}`);
		}
	}

	private async debugListAttachments(): Promise<void> {
		if (!this.ensureMarkdownActive()) {
			new Notice("请先打开一个 Markdown 笔记。");
			return;
		}

		const { filePath, frontmatter } = getActiveNoteFrontmatter(this.app);
		const zoteroUrl = pickZoteroUrl(frontmatter);
		const identifiers = { doi: frontmatter.doi, title: frontmatter.title, zoteroUrl };

		try {
			const result = await withZoteroDb(
				{ sqlitePath: this.settings.zoteroSqlitePath, copyDbToTemp: this.settings.copyDbToTemp },
				(db) => {
					const item = findBestZoteroItem(db, identifiers);
					if (!item) {
						return { filePath, identifiers, item: null, attachments: [], pickedPdf: null, resolvedPdfPath: null };
					}
					const attachments = getPdfAttachmentsForItem(db, item.itemID);
					const pickedPdf = pickPdfAttachment(attachments);
					const resolvedPdfPath = pickedPdf
						? resolveAttachmentFilePath(this.settings.zoteroStoragePath, pickedPdf)
						: null;
					return { filePath, identifiers, item, attachments, pickedPdf, resolvedPdfPath };
				},
			);

			this.debugLog("attachments result", result);
			new TextModal(this.app, "Zotero: 附件与 PDF 路径", JSON.stringify(result, null, 2)).open();
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			this.debugLog("attachments error", e);
			new Notice(`Zotero 数据库查询失败：${msg}`);
		}
	}

	private async getPickedPdfForActiveNote(): Promise<
		| { kind: "error"; message: string }
		| { kind: "not-found"; message: string }
		| {
				kind: "ok";
				zoteroUrl: string | undefined;
				attachmentKey: string;
				resolvedPdfPath: string;
		  }
	> {
		const { frontmatter } = getActiveNoteFrontmatter(this.app);
		const zoteroUrl = pickZoteroUrl(frontmatter);
		const identifiers = { doi: frontmatter.doi, title: frontmatter.title, zoteroUrl };

		try {
			const result = await withZoteroDb(
				{ sqlitePath: this.settings.zoteroSqlitePath, copyDbToTemp: this.settings.copyDbToTemp },
				(db) => {
					const item = findBestZoteroItem(db, identifiers);
					if (!item) return { item: null, pickedPdf: null, resolvedPdfPath: null };
					const attachments = getPdfAttachmentsForItem(db, item.itemID);
					const pickedPdf = pickPdfAttachment(attachments);
					const resolvedPdfPath = pickedPdf
						? resolveAttachmentFilePath(this.settings.zoteroStoragePath, pickedPdf)
						: null;
					return { item, pickedPdf, resolvedPdfPath };
				},
			);

			if (!result.item) return { kind: "not-found", message: "未能在 Zotero 数据库中匹配到 item（请检查 doi/title/zotero_url）。" };
			if (!result.pickedPdf) return { kind: "not-found", message: "该 item 未找到 PDF 附件。" };
			if (!result.resolvedPdfPath) return { kind: "not-found", message: "无法从附件记录解析出本地 PDF 路径。" };

			return {
				kind: "ok",
				zoteroUrl,
				attachmentKey: result.pickedPdf.attachmentKey,
				resolvedPdfPath: result.resolvedPdfPath,
			};
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			return { kind: "error", message: `Zotero 数据库查询失败：${msg}` };
		}
	}

	private async openPdfUsingSettings(): Promise<void> {
		if (this.settings.openPdfMethod === "zotero") {
			await this.openPdfWithZotero();
			return;
		}
		await this.openPdfWithSystem();
	}

	private async openPdfWithSystem(): Promise<void> {
		if (!this.ensureMarkdownActive()) {
			new Notice("请先打开一个 Markdown 笔记。");
			return;
		}

		const pdf = await this.getPickedPdfForActiveNote();
		if (pdf.kind !== "ok") {
			new Notice(pdf.message);
			return;
		}

		if (!fs.existsSync(pdf.resolvedPdfPath)) {
			new Notice(`PDF 文件不存在：${pdf.resolvedPdfPath}`);
			return;
		}

		this.debugLog("open with system", pdf.resolvedPdfPath);
		const err = await shell.openPath(pdf.resolvedPdfPath);
		if (err) {
			new Notice(`打开失败：${err}`);
		}
	}

	private async openPdfWithZotero(): Promise<void> {
		if (!this.ensureMarkdownActive()) {
			new Notice("请先打开一个 Markdown 笔记。");
			return;
		}

		const pdf = await this.getPickedPdfForActiveNote();
		if (pdf.kind !== "ok") {
			new Notice(pdf.message);
			return;
		}

		const locator = parseZoteroLibraryFromUrl(pdf.zoteroUrl);
		const openPdfUrl = buildZoteroOpenPdfUrl(locator, pdf.attachmentKey);
		this.debugLog("open with zotero", openPdfUrl);
		await shell.openExternal(openPdfUrl);
	}
}
