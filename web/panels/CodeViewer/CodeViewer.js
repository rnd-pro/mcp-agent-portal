// @ctx .context/web/panels/code-viewer.ctx
import Symbiote from "@symbiotejs/symbiote";
import {
  api,
  events,
  state,
  formatStats,
  getActiveRouteProjectId,
  resolveProjectPath,
} from "../../app.js";
import { buildHash, getRoute, parseQuery } from "symbiote-ui/layout";
import { buildDirectoryInfo, getSourceLanguage, isDirectoryLikePath } from "symbiote-ui/ui/display";
import { createSourceDocument } from "symbiote-ui/contracts";
import { panelShowsProject } from '../../common/workspace-scope.js';
import { frameOrTimeout } from '../../common/frame.js';
import { createLatest, loadInto } from '../../common/request-scope.js';
import { tPortal } from '../../common/localization.js';
import { loadSourceEngine } from '../../common/source-engine.js';
import template from "./CodeViewer.tpl.js";
import css from "./CodeViewer.css.js";

/** @typedef {import('../../../types/symbiote-ui-elements').SourceViewer} SourceViewer */

function normalizeSkeletonDir(dir) {
  return dir === "./" ? "" : String(dir || "").replace(/^\.\//, "").replace(/\/$/, "");
}

function directoryIndexFromSkeleton(skeleton = null) {
  if (!skeleton) return { directories: [] };
  const directories = new Set();
  for (const group of [skeleton.f, skeleton.a]) {
    if (!group) continue;
    for (const dir of Object.keys(group)) {
      const normalized = normalizeSkeletonDir(dir);
      directories.add(normalized);
      const parts = normalized.split("/").filter(Boolean);
      for (let index = 1; index < parts.length; index++) {
        directories.add(parts.slice(0, index).join("/"));
      }
    }
  }
  return { directories: [...directories] };
}

function directoryInfoFromSkeleton(path, skeleton = null) {
  if (!skeleton) return null;

  const norm = String(path || "").replace(/\/$/, "");
  const prefix = norm ? `${norm}/` : "";
  const files = [];
  const subdirectories = new Set();
  const fileTypes = {};

  for (const group of [skeleton.f, skeleton.a]) {
    if (!group) continue;
    for (const [dir, items] of Object.entries(group)) {
      const normalized = normalizeSkeletonDir(dir);
      const fullDir = normalized ? `${normalized}/` : "";
      if (!fullDir.startsWith(prefix) && normalized !== norm) continue;
      for (const item of items) {
        const fullPath = `${fullDir}${item}`;
        if (!fullPath.startsWith(prefix)) continue;
        const rel = fullPath.slice(prefix.length);
        const slashIdx = rel.indexOf("/");
        if (slashIdx > 0) {
          subdirectories.add(rel.slice(0, slashIdx));
        } else {
          files.push(rel);
        }
        const dot = rel.lastIndexOf(".");
        const ext = dot >= 0 ? rel.slice(dot) : "(no ext)";
        fileTypes[ext] = (fileTypes[ext] || 0) + 1;
      }
    }
  }

  let symbolCount = 0;
  if (skeleton.n) {
    for (const node of Object.values(skeleton.n)) {
      if (node?.f && node.f.startsWith(prefix)) symbolCount++;
    }
  }

  return {
    files,
    subdirectories: [...subdirectories],
    fileTypes,
    totalFiles: Object.values(fileTypes).reduce((sum, count) => sum + count, 0),
    totalSubdirectories: subdirectories.size,
    symbolCount,
  };
}

/**
 * @param {string | null} projectId
 * @param {string} path
 */
function fileScope(projectId, path) {
  return {
    project: projectId || 'global',
    tab: 'explorer',
    panel: 'code-viewer',
    operation: `file:${path}`,
  };
}

export class CodeViewer extends Symbiote {
  _fileRequests = createLatest();
  _teardown = new AbortController();

  initCallback() {
    this._getSourceViewer()?.setSourceEngine(loadSourceEngine);
    this.addEventListener("source-viewer-show-graph", (event) => {
      const path = event.detail?.path;
      if (path) {
        let route = getRoute();
        let params = { ...parseQuery(route.query || ''), focus: path };
        window.location.hash = buildHash('graph', '', params);
      }
    });

    this.ref.region.setAttribute('retry-text', tPortal('text.retry'));
    this.ref.region.addEventListener('async-state-retry', () => {
      if (this._lastLoad) this._loadFile(this._lastLoad.path, this._lastLoad.projectId);
    });

    let { signal } = this._teardown;
    // A viewer opens files of its own workspace's project only; other workspaces keep their own file.
    events.addEventListener("file-selected", (event) => {
      let projectId = event.detail.projectId || getActiveRouteProjectId();
      if (!panelShowsProject(this, projectId)) return;
      this._loadFile(event.detail.path, projectId);
    }, { signal });
    events.addEventListener("follow-focus-changed", (event) => {
      const detail = event.detail;
      if (detail.type !== "file" || !detail.target) return;
      let projectId = getActiveRouteProjectId();
      if (!panelShowsProject(this, projectId)) return;
      this._loadFile(detail.target, projectId);
      if (detail.meta?.startLine) {
        setTimeout(() => this._getSourceViewer()?.scrollToLine?.(detail.meta.startLine), 200);
      }
    }, { signal });

    let projectId = getActiveRouteProjectId();
    if (state.activeFile && panelShowsProject(this, projectId)) {
      frameOrTimeout(() => this._loadFile(state.activeFile, projectId));
    }
  }

  destroyCallback() {
    this._teardown.abort();
    this._fileRequests.dispose();
    this._fileRequests = createLatest();
  }

  // A view without a file request still takes the load slot, so a pending file's late answer cannot replace it.
  _showWithoutRequest(path, projectId, show) {
    return loadInto(this.ref.region, this._fileRequests, fileScope(projectId, path), async () => null, {
      apply: show,
    });
  }

  /** @returns {SourceViewer | null} */
  _getSourceViewer() {
    return /** @type {SourceViewer | null} */ (this.querySelector("source-viewer"));
  }

  async _loadFile(path, projectId = getActiveRouteProjectId()) {
    const viewer = this._getSourceViewer();
    if (!viewer) return;

    this._lastLoad = { path, projectId };
    const lang = getSourceLanguage(path);

    const directoryIndex = directoryIndexFromSkeleton(state.skeleton);
    if (isDirectoryLikePath(path, directoryIndex)) {
      this._showWithoutRequest(path, projectId, () => {
        viewer.showDirectory(path, buildDirectoryInfo(path, directoryInfoFromSkeleton(path, state.skeleton)));
      });
      return;
    }

    if (lang === "image") {
      this._showWithoutRequest(path, projectId, () => viewer.showImage(path));
      return;
    }

    if (lang === "binary") {
      this._showWithoutRequest(path, projectId, () => viewer.showBinary(path));
      return;
    }

    // Another file clears the viewer and shows the placeholder; the same file reloads under its current text.
    this.ref.region.setAttribute('failed-text', tPortal('explorer.fileFailed', { path }));
    await loadInto(this.ref.region, this._fileRequests, fileScope(projectId, path), ({ signal }) => Promise.all([
      api("/api/file", { path, projectId }, { signal }),
      api("/api/raw-file", { path, projectId }, { signal }).catch(() => null),
    ]), {
      clear: () => viewer.showEmpty(path),
      apply: ([file, rawFile]) => this._showLoadedFile(viewer, path, projectId, lang, file, rawFile),
    });
  }

  _showLoadedFile(viewer, path, projectId, lang, file, rawFile) {
    const code = typeof file.code === "string"
      ? file.code
      : typeof file.compressed === "string"
        ? file.compressed
        : file.content || JSON.stringify(file, null, 2);
    const raw = file.raw || rawFile?.content || code;
    const isReadable = !(file.ctxTok && file.ctxTok > 0);

    const document = createSourceDocument(
      { content: code, raw },
      {
        path,
        language: lang,
        readable: isReadable,
        statsText: file.codeTok && file.expanded ? formatStats(file) : "",
      }
    );

    viewer.showFile({
      path: document.path,
      raw: document.raw,
      lang: document.language,
      isReadable: document.readable,
      statsText: document.statsText || "",
      transform: (context) => this._transformFile({ ...context, projectId }),
    });

    this._lintCurrentFile(path, projectId);
  }

  async _transformFile({ path, isReadable, projectId = getActiveRouteProjectId() }) {
    if (isReadable) {
      const result = await api("/api/compact-file", { path, projectId });
      return {
        code: result?.code || "// Compression unavailable",
        statsText: result ? `Compressed: ${(result.compressed / 1000).toFixed(1)}K chars (${result.savings})` : "",
      };
    }

    const result = await api("/api/expand-file", { path, projectId });
    return {
      code: result?.code || "// Expand unavailable",
      statsText: result ? `Expanded: ${(result.decompiled / 1000).toFixed(1)}K chars | JSDocs injected: ${result.injected || 0}` : "",
    };
  }

  async _lintCurrentFile(path, projectId = getActiveRouteProjectId()) {
    const lang = getSourceLanguage(path);
    if (lang !== "js" && lang !== "mjs") return;

    const viewer = this._getSourceViewer();
    if (!viewer) return;

    try {
      const response = await fetch("/api/lint-file", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ filePath: resolveProjectPath(path, projectId) }),
      });
      const diagnostics = await response.json();
      if (Array.isArray(diagnostics) && diagnostics[0]?.messages?.length > 0) {
        viewer.setDiagnostics(diagnostics[0].messages);
      } else {
        viewer.clearDiagnostics();
      }
    } catch {
      viewer.clearDiagnostics();
    }
  }
}

CodeViewer.template = template;
CodeViewer.rootStyles = css;
CodeViewer.reg("pg-code-viewer");
