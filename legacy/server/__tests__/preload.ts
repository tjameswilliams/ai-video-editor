/**
 * Bun test preload: sets up a temporary data directory so tests use a fresh database.
 */
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { configure } from "../lib/config";

const testDataDir = mkdtempSync(join(tmpdir(), "ai-video-editor-test-"));
configure({ dataDir: testDataDir });
