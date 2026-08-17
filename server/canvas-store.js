import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { validateDocument } from "../dist/src/index.js";

const schema = readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8");

export class CanvasNotFoundError extends Error {
  constructor(id) {
    super(`Canvas ${JSON.stringify(id)} was not found`);
    this.name = "CanvasNotFoundError";
  }
}

export class CanvasVersionConflictError extends Error {
  constructor(expected, actual) {
    super(`Canvas changed since it was loaded (expected version ${expected}, current version ${actual})`);
    this.name = "CanvasVersionConflictError";
    this.expectedVersion = expected;
    this.actualVersion = actual;
  }
}

export class CanvasStore {
  constructor(filename, { clock = () => new Date(), createId = randomUUID } = {}) {
    this.database = new DatabaseSync(filename);
    this.clock = clock;
    this.createId = createId;
    this.database.exec("PRAGMA foreign_keys = ON");
    this.database.exec(schema);
    this.database.exec("PRAGMA optimize");

    this.listCanvasesStatement = this.database.prepare(`
      SELECT id, title, current_version, created_at, updated_at
      FROM canvases
      ORDER BY updated_at DESC, id ASC
    `);
    this.getCanvasStatement = this.database.prepare(`
      SELECT id, title, current_version, created_at, updated_at
      FROM canvases
      WHERE id = ?
    `);
    this.getVersionStatement = this.database.prepare(`
      SELECT version, document_json, created_at
      FROM canvas_versions
      WHERE canvas_id = ? AND version = ?
    `);
    this.listVersionsStatement = this.database.prepare(`
      SELECT version, created_at
      FROM canvas_versions
      WHERE canvas_id = ?
      ORDER BY version DESC
    `);
    this.insertCanvasStatement = this.database.prepare(`
      INSERT INTO canvases (id, title, current_version, created_at, updated_at)
      VALUES (?, ?, 1, ?, ?)
    `);
    this.insertVersionStatement = this.database.prepare(`
      INSERT INTO canvas_versions (canvas_id, version, document_json, created_at)
      VALUES (?, ?, ?, ?)
    `);
    this.updateCanvasStatement = this.database.prepare(`
      UPDATE canvases
      SET title = ?, current_version = ?, updated_at = ?
      WHERE id = ? AND current_version = ?
    `);
  }

  listCanvases() {
    return this.listCanvasesStatement.all().map(canvasSummary);
  }

  listVersions(id) {
    this.requireCanvas(id);
    return this.listVersionsStatement.all(id).map((row) => ({
      version: Number(row.version),
      createdAt: String(row.created_at),
    }));
  }

  getCanvas(id, requestedVersion) {
    const canvas = this.requireCanvas(id);
    const version = requestedVersion ?? canvas.currentVersion;
    if (!Number.isInteger(version) || version < 1) {
      throw new RangeError("version must be a positive integer");
    }
    const row = this.getVersionStatement.get(id, version);
    if (row === undefined) {
      throw new CanvasNotFoundError(`${id} version ${version}`);
    }
    return {
      canvas,
      savedVersion: {
        version: Number(row.version),
        createdAt: String(row.created_at),
        document: JSON.parse(String(row.document_json)),
      },
    };
  }

  saveCanvas({ id, title, expectedVersion, document }) {
    const cleanTitle = normalizeTitle(title);
    validateDocument(document);
    const documentJson = JSON.stringify(document);
    const now = this.clock().toISOString();

    this.database.exec("BEGIN IMMEDIATE");
    try {
      let canvasId = id;
      let nextVersion;
      if (canvasId === undefined || canvasId === null || canvasId === "") {
        canvasId = this.createId();
        nextVersion = 1;
        this.insertCanvasStatement.run(canvasId, cleanTitle, now, now);
      } else {
        const current = this.getCanvasStatement.get(canvasId);
        if (current === undefined) {
          throw new CanvasNotFoundError(canvasId);
        }
        const actualVersion = Number(current.current_version);
        if (!Number.isInteger(expectedVersion) || expectedVersion !== actualVersion) {
          throw new CanvasVersionConflictError(expectedVersion, actualVersion);
        }
        nextVersion = actualVersion + 1;
        const update = this.updateCanvasStatement.run(
          cleanTitle,
          nextVersion,
          now,
          canvasId,
          actualVersion,
        );
        if (Number(update.changes) !== 1) {
          throw new CanvasVersionConflictError(expectedVersion, actualVersion);
        }
      }

      this.insertVersionStatement.run(canvasId, nextVersion, documentJson, now);
      this.database.exec("COMMIT");
      return this.requireCanvas(canvasId);
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  close() {
    this.database.close();
  }

  requireCanvas(id) {
    const row = this.getCanvasStatement.get(id);
    if (row === undefined) {
      throw new CanvasNotFoundError(id);
    }
    return canvasSummary(row);
  }
}

function canvasSummary(row) {
  return {
    id: String(row.id),
    title: String(row.title),
    currentVersion: Number(row.current_version),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function normalizeTitle(title) {
  if (typeof title !== "string") {
    throw new TypeError("title must be a string");
  }
  const cleanTitle = title.trim();
  if (cleanTitle.length < 1 || cleanTitle.length > 120) {
    throw new RangeError("title must contain between 1 and 120 characters");
  }
  return cleanTitle;
}
