import { App, PluginSettingTab, Setting } from "obsidian";
import ZoteroPdfManagerPlugin from "./main";

export type OpenPdfMethod = "system" | "zotero";

export interface ZoteroPdfManagerSettings {
	zoteroSqlitePath: string;
	zoteroStoragePath: string;
	copyDbToTemp: boolean;
	openPdfMethod: OpenPdfMethod;
	debugMode: boolean;
}

export const DEFAULT_SETTINGS: ZoteroPdfManagerSettings = {
	zoteroSqlitePath: "C:\\Users\\Shally\\Zotero\\zotero.sqlite",
	zoteroStoragePath: "C:\\Users\\Shally\\Zotero\\storage",
	copyDbToTemp: true,
	openPdfMethod: "system",
	debugMode: true,
};

export class ZoteroPdfManagerSettingTab extends PluginSettingTab {
	plugin: ZoteroPdfManagerPlugin;

	constructor(app: App, plugin: ZoteroPdfManagerPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		new Setting(containerEl)
			.setName("Zotero sqlite 路径")
			.setDesc("例如 C:\\Users\\Shally\\Zotero\\zotero.sqlite")
			.addText((text) =>
				text
					.setPlaceholder("C:\\Users\\<用户名>\\Zotero\\zotero.sqlite")
					.setValue(this.plugin.settings.zoteroSqlitePath)
					.onChange(async (value) => {
						this.plugin.settings.zoteroSqlitePath = value.trim();
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName("Zotero storage 路径")
			.setDesc("例如 C:\\Users\\Shally\\Zotero\\storage")
			.addText((text) =>
				text
					.setPlaceholder("C:\\Users\\<用户名>\\Zotero\\storage")
					.setValue(this.plugin.settings.zoteroStoragePath)
					.onChange(async (value) => {
						this.plugin.settings.zoteroStoragePath = value.trim();
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName("复制数据库到临时目录后再读取")
			.setDesc("Zotero 打开时可能锁库；开启后会先复制 zotero.sqlite 到临时目录再查询（只读）。")
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.copyDbToTemp).onChange(async (value) => {
					this.plugin.settings.copyDbToTemp = value;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName("打开 PDF 的方式")
			.setDesc("system：使用系统默认 PDF 阅读器；zotero：用 Zotero 内置阅读器打开。")
			.addDropdown((dropdown) => {
				dropdown.addOption("system", "system");
				dropdown.addOption("zotero", "zotero");
				dropdown.setValue(this.plugin.settings.openPdfMethod);
				dropdown.onChange(async (value) => {
					if (value === "system" || value === "zotero") {
						this.plugin.settings.openPdfMethod = value;
						await this.plugin.saveSettings();
					}
				});
			});

		new Setting(containerEl)
			.setName("调试模式")
			.setDesc("开启后会输出更多 Notice / 控制台日志，便于一步步调试。")
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.debugMode).onChange(async (value) => {
					this.plugin.settings.debugMode = value;
					await this.plugin.saveSettings();
				}),
			);
	}
}
