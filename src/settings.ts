import { App, Plugin, PluginSettingTab, Setting } from "obsidian";

import type { HandwritingOcrPluginLike } from "./types";

export class HandwritingOcrSettingTab extends PluginSettingTab {
  private plugin: Plugin & HandwritingOcrPluginLike;

  constructor(app: App, plugin: Plugin & HandwritingOcrPluginLike) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName("Anthropic API key")
      .setDesc(
        "Your Anthropic API key. Stored in plaintext in this vault's data.json (the same as every other API-key Obsidian plugin). Do not sync your vault to untrusted locations."
      )
      .addText((text) => {
        text
          .setPlaceholder("sk-ant-...")
          .setValue(this.plugin.settings.apiKey)
          .onChange(async (value) => {
            this.plugin.settings.apiKey = value;
            await this.plugin.saveSettings();
          });
        text.inputEl.type = "password";
      });

    new Setting(containerEl)
      .setName("Model")
      .setDesc("Vision-capable Anthropic model used for transcription.")
      .addText((text) =>
        text
          .setPlaceholder("claude-sonnet-5")
          .setValue(this.plugin.settings.model)
          .onChange(async (value) => {
            const trimmed = value.trim();
            this.plugin.settings.model = trimmed.length > 0 ? trimmed : "claude-sonnet-5";
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Max output tokens")
      .setDesc("Upper bound on transcription length.")
      .addText((text) =>
        text.setValue(String(this.plugin.settings.maxTokens)).onChange(async (value) => {
          const parsed = parseInt(value, 10);
          if (Number.isNaN(parsed) || parsed < 1) {
            return;
          }
          this.plugin.settings.maxTokens = parsed;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Transcription prompt")
      .setDesc("Instruction sent to the model alongside the handwriting image.")
      .addTextArea((text) => {
        text.setValue(this.plugin.settings.prompt).onChange(async (value) => {
          this.plugin.settings.prompt = value;
          await this.plugin.saveSettings();
        });
        text.inputEl.rows = 6;
        text.inputEl.style.width = "100%";
      });
  }
}
