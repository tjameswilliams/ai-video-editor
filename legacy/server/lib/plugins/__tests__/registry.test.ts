import { describe, test, expect } from "bun:test";
import { pluginRegistry } from "../registry";

describe("pluginRegistry", () => {
  test("has default video generator registered", () => {
    const plugin = pluginRegistry.getVideoGenerator();
    expect(plugin).not.toBeNull();
    expect(plugin!.manifest.id).toBe("comfyui-video");
  });

  test("has default image generator registered", () => {
    const plugin = pluginRegistry.getImageGenerator();
    expect(plugin).not.toBeNull();
    expect(plugin!.manifest.id).toBe("comfyui-image");
  });

  test("has default audio generator registered", () => {
    const plugin = pluginRegistry.getAudioGenerator();
    expect(plugin).not.toBeNull();
    expect(plugin!.manifest.id).toBe("comfyui-audio");
  });

  test("has default TTS generator registered", () => {
    const plugin = pluginRegistry.getTTSGenerator();
    expect(plugin).not.toBeNull();
    expect(plugin!.manifest.id).toBe("comfyui-tts");
  });

  test("retrieves image generator by specific ID", () => {
    const plugin = pluginRegistry.getImageGenerator("nano-banana");
    expect(plugin).not.toBeNull();
    expect(plugin!.manifest.id).toBe("nano-banana");
  });

  test("returns null for unknown plugin ID", () => {
    expect(pluginRegistry.getVideoGenerator("nonexistent")).toBeNull();
    expect(pluginRegistry.getImageGenerator("nonexistent")).toBeNull();
    expect(pluginRegistry.getAudioGenerator("nonexistent")).toBeNull();
    expect(pluginRegistry.getTTSGenerator("nonexistent")).toBeNull();
  });

  test("lists all registered plugins", () => {
    const plugins = pluginRegistry.listPlugins();
    expect(plugins.length).toBeGreaterThanOrEqual(5); // video, image, audio, tts, nano-banana
    const ids = plugins.map((p) => p.id);
    expect(ids).toContain("comfyui-video");
    expect(ids).toContain("comfyui-image");
    expect(ids).toContain("comfyui-audio");
    expect(ids).toContain("comfyui-tts");
    expect(ids).toContain("nano-banana");
  });

  test("lists image generators specifically", () => {
    const imagePlugins = pluginRegistry.listImageGenerators();
    expect(imagePlugins.length).toBeGreaterThanOrEqual(2);
    const ids = imagePlugins.map((p) => p.id);
    expect(ids).toContain("comfyui-image");
    expect(ids).toContain("nano-banana");
  });
});
