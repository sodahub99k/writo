import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Editor as ToastEditor } from "@toast-ui/react-editor";
import chart from "@toast-ui/editor-plugin-chart";
import codeSyntaxHighlight from "@toast-ui/editor-plugin-code-syntax-highlight";
import colorSyntax from "@toast-ui/editor-plugin-color-syntax";
import tableMergedCell from "@toast-ui/editor-plugin-table-merged-cell";
import uml from "@toast-ui/editor-plugin-uml";
import Prism from "prismjs";
import { join } from "@tauri-apps/api/path";
import { confirm, save } from "@tauri-apps/plugin-dialog";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { mkdir, readTextFile, writeTextFile } from "@tauri-apps/plugin-fs";
import { invoke } from "@tauri-apps/api/core";
import newDocTemplate from "./newDoc.md?raw";
import "prismjs/themes/prism.css";
import "@toast-ui/editor/dist/toastui-editor.css";
import "@toast-ui/editor-plugin-code-syntax-highlight/dist/toastui-editor-plugin-code-syntax-highlight.css";
import "@toast-ui/editor-plugin-color-syntax/dist/toastui-editor-plugin-color-syntax.css";
import "@toast-ui/editor-plugin-table-merged-cell/dist/toastui-editor-plugin-table-merged-cell.css";
import "@toast-ui/chart/dist/toastui-chart.css";
import "./App.css";

type AppView = "home" | "editor";

type DocState = {
  path?: string; // project root (folder ending with .writo)
  title: string;
  initialValue: string;
  changed: boolean;
};

const PROJECT_EXT = ".writo";
const MAIN_FILE = "main.md";
const STYLE_FILE = "style.css";
const META_FILE = "writo.meta.json";
const ASSETS_DIR = "assets";
const DEFAULT_STYLE = `body { font-family: "Noto Sans JP", sans-serif; }
h1, h2, h3, h4, h5, h6 { font-weight: 700; }
code { background: #f5f7fb; padding: 2px 4px; border-radius: 4px; }
`;

const isTauri = () => {
  if (typeof window === "undefined") return false;
  const w = window as unknown as Record<string, unknown>;
  return Boolean(w.__TAURI_IPC__ || w.__TAURI__ || w.__TAURI_INTERNALS__ || w.__TAURI_METADATA__);
};

const buildWindowTitle = (view: AppView, path: string | undefined, changed: boolean, titlePrefix: string) => {
  const baseTitle = (() => {
    if (view === "home") return "writo";
    if (!path) return "未保存のドキュメント";
    return path;
  })();
  return `${titlePrefix}${baseTitle}${changed ? "*" : ""}`;
};

function App() {
  const [view, setView] = useState<AppView>("home");
  const [booting, setBooting] = useState<boolean>(true);
  const [doc, setDoc] = useState<DocState>({
    title: "無題",
    initialValue: newDocTemplate,
    changed: false,
  });
  const [titlePrefix, setTitlePrefix] = useState<string>("");
  const [editorMode, setEditorMode] = useState<'markdown' | 'wysiwyg'>('markdown');
  const closingRef = useRef<boolean>(false);
  const editorRef = useRef<ToastEditor>(null);

  const plugins = useMemo(
    () => [
      [chart, { width: "100%", height: "360px" }],
      [codeSyntaxHighlight, { highlighter: Prism }],
      colorSyntax,
      tableMergedCell,
      uml,
    ],
    [],
  );

  const toggleEditorMode = () => {
    const instance = editorRef.current?.getInstance();
    if (instance) {
      const newMode = editorMode === 'markdown' ? 'wysiwyg' : 'markdown';
      instance.changeMode(newMode);
      setEditorMode(newMode);
    }
  };

  const toolbarItems = useMemo(
    () => [
      ['heading', 'bold', 'italic', 'strike'],
      ['hr', 'quote'],
      ['ul', 'ol', 'task', 'indent', 'outdent'],
      ['table', 'image', 'link'],
      ['code', 'codeblock'],
      [
        {
          name: 'modeToggle',
          tooltip: 'モード切り替え',
          command: 'modeToggle',
          text: editorMode === 'markdown' ? '📝→📋' : '📋→📝',
          className: 'toastui-editor-toolbar-icons',
          style: { backgroundImage: 'none' }
        }
      ]
    ],
    [editorMode],
  );

  const handleNewDoc = () => {
    setDoc({ title: "無題", initialValue: newDocTemplate, changed: false, path: undefined });
    setView("editor");
  };

  const confirmDiscard = useCallback(async () => {
    if (!doc.changed) return true;
    try {
      const ok = await confirm("書類は保存されていません。破棄しますか？", {
        title: "writo",
        kind: "warning",
      });
      return ok;
    } catch (e) {
      console.error("confirm dialog failed", e);
      return false;
    }
  }, [doc.changed]);

  const windowTitle = useMemo(
    () => buildWindowTitle(view, doc.path, doc.changed, titlePrefix),
    [doc.changed, doc.path, titlePrefix, view],
  );

  useEffect(() => {
    if (!isTauri()) return;
    invoke("set_window_title", { title: windowTitle }).catch((err) => {
      console.error("setTitle failed", err);
    });
  }, [windowTitle]);

  useEffect(() => {
    if (!isTauri()) return;

    invoke<string | null>("get_build_tag")
      .then((tag) => {
        setTitlePrefix(tag ? `[${tag}] ` : "");
      })
      .catch(() => setTitlePrefix(""));
  }, []);

  const loadProject = useCallback(async (projectRoot: string) => {
    console.log("loadProject start", projectRoot);
    if (!isTauri()) {
      window.alert("Tauri 環境外ではプロジェクトを開けません。");
      return;
    }

    try {
      const mainFile = await join(projectRoot, MAIN_FILE);
      const metaFile = await join(projectRoot, META_FILE);

      const [content, metaRaw] = await Promise.all([
        readTextFile(mainFile),
        readTextFile(metaFile).catch(() => "{}"),
      ]);

      const meta = JSON.parse(metaRaw || "{}") as { title?: string };
      const nextTitle = meta.title || "無題";

      setDoc({ title: nextTitle, initialValue: content, changed: false, path: projectRoot });
      setView("editor");
      console.log("loadProject success", projectRoot);

    } catch (error) {
      const message = error instanceof Error ? error.message : "プロジェクトの読み込みに失敗しました。";
      console.error("loadProject error", projectRoot, error);
      window.alert(message);
    }
  }, []);

  const handleSave = useCallback(
    async (forcePickPath = false) => {
      if (!isTauri()) {
        window.alert("Tauri 環境外では保存できません。");
        return;
      }

      try {
        const instance = editorRef.current?.getInstance();
        if (!instance) return;

        // Skip no-op saves when nothing changed and path already set (except Save As).
        if (!forcePickPath && doc.path && !doc.changed) {
          return;
        }

        const markdown = instance.getMarkdown();
        let projectRoot = doc.path;

        if (!projectRoot || forcePickPath) {
          const picked = await save({
            defaultPath: `${doc.title || "writo"}${PROJECT_EXT}`,
            filters: [{ name: "writo project", extensions: ["writo"] }],
          });
          if (!picked) return;
          projectRoot = picked.endsWith(PROJECT_EXT) ? picked : `${picked}${PROJECT_EXT}`;
        }

        const assetsDir = await join(projectRoot, ASSETS_DIR);
        const mainFile = await join(projectRoot, MAIN_FILE);
        const styleFile = await join(projectRoot, STYLE_FILE);
        const metaFile = await join(projectRoot, META_FILE);

        await mkdir(projectRoot, { recursive: true });
        await mkdir(assetsDir, { recursive: true });

        const metaPayload = JSON.stringify(
          {
            title: doc.title || "untitled",
            updatedAt: new Date().toISOString(),
            version: 1,
          },
          null,
          2,
        );

        await Promise.all([
          writeTextFile(mainFile, markdown),
          writeTextFile(styleFile, DEFAULT_STYLE),
          writeTextFile(metaFile, metaPayload),
        ]);

        setDoc((prev) => ({ ...prev, path: projectRoot, changed: false }));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error("save failed", error);
        window.alert(`保存に失敗しました: ${message}`);
      }
    },
    [doc.changed, doc.path, doc.title],
  );

  useEffect(() => {
    if (!isTauri()) return;

    const listener = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        event.stopPropagation();
        handleSave(event.shiftKey);
      }
    };

    window.addEventListener("keydown", listener, { capture: true });
    return () => window.removeEventListener("keydown", listener, { capture: true } as any);
  }, [handleSave]);

  useEffect(() => {
    if (!isTauri()) return;

    let unlistenSave: (() => void) | undefined;
    let unlistenSaveAs: (() => void) | undefined;

    listen("file-save", () => handleSave(false)).then((fn) => {
      unlistenSave = fn;
    });

    listen("file-save-as", () => handleSave(true)).then((fn) => {
      unlistenSaveAs = fn;
    });

    return () => {
      unlistenSave?.();
      unlistenSaveAs?.();
    };
  }, [handleSave]);

  useEffect(() => {
    if (!isTauri()) return;

    let cancelled = false;
    const fetchPending = async () => {
      try {
        const first = await invoke<string | null>("take_pending");
        if (cancelled) return;
        console.log("take_pending", first);

        if (first) {
          await loadProject(first);
          return;
        }

        await new Promise((resolve) => setTimeout(resolve, 300));
        const retry = await invoke<string | null>("take_pending");
        if (cancelled) return;
        console.log("take_pending (retry)", retry);
        if (retry) {
          await loadProject(retry);
        }
      } catch (e) {
        if (!cancelled) console.log("take_pending error", e);
      } finally {
        if (!cancelled) setBooting(false);
      }
    };

    fetchPending();

    // Handle project open event from native (double-clicked .writo file).
    const unlistenPromise = listen<string>("open-project-path", async (event) => {
      console.log("open-project-path event", event.payload);
      if (event.payload && (await confirmDiscard())) {
        loadProject(event.payload);
      }
    });

    // Also handle file-drop events (array or object with paths)
    const unlistenDropPromise = listen<unknown>("tauri://file-drop", async (event) => {
      const payload = event.payload as unknown;

      const pick = () => {
        if (Array.isArray(payload)) {
          return payload.find((p) => typeof p === "string" && p.endsWith(PROJECT_EXT)) as string | undefined;
        }
        if (payload && typeof payload === "object" && "paths" in (payload as Record<string, unknown>)) {
          const paths = (payload as { paths?: unknown }).paths;
          if (Array.isArray(paths)) {
            return paths.find((p) => typeof p === "string" && p.endsWith(PROJECT_EXT)) as string | undefined;
          }
        }
        return undefined;
      };

      const target = pick();
      if (target && (await confirmDiscard())) {
        console.log("file-drop target", target);
        loadProject(target as string);
      }
    });

    return () => {
      cancelled = true;
      unlistenPromise.then((unlisten) => unlisten());
      unlistenDropPromise.then((unlisten) => unlisten());
    };
  }, [confirmDiscard, loadProject]);

  useEffect(() => {
    if (!isTauri()) return;

    const win = getCurrentWindow();
    let unlisten: (() => void) | undefined;
    let cancelled = false;

    const handler = (event: any) => {
      // No unsaved changes: allow default close.
      if (!doc.changed) return;

      // Prevent default while we decide.
      event.preventDefault();

      // If already confirmed, let close proceed (after unlisten).
      if (closingRef.current) return;

      const pathLabel = doc.path ?? "未保存のドキュメント";
      invoke("log_frontend", { line: `close request: dirty=true path=${pathLabel}` }).catch(() => { });

      // 変更: 新規ファイル（path未設定）の場合のみポップアップ
      if (!doc.path) {
        confirmDiscard().then((confirmed) => {
          if (!confirmed) {
            invoke("log_frontend", { line: "close canceled by user" }).catch(() => { });
            return;
          }

          if (unlisten) {
            unlisten();
            unlisten = undefined;
          }

          closingRef.current = true;
          invoke("log_frontend", { line: "close: confirmed, proceeding to win.close" }).catch(() => { });
          win
            .close()
            .catch((err) => {
              console.error("close failed", err);
              invoke("log_frontend", { line: `close failed: ${String(err)}` }).catch(() => { });
              closingRef.current = false;
            });
        });
      } else {
        // 既存ファイルの場合は自動保存して閉じる
        handleSave(false).then(() => {
          if (unlisten) {
            unlisten();
            unlisten = undefined;
          }
          closingRef.current = true;
          invoke("log_frontend", { line: "close: auto-saved, proceeding to win.close" }).catch(() => { });
          win
            .close()
            .catch((err) => {
              console.error("close failed", err);
              invoke("log_frontend", { line: `close failed: ${String(err)}` }).catch(() => { });
              closingRef.current = false;
            });
        });
      }
    };

    win.onCloseRequested(handler).then((fn) => {
      if (cancelled) {
        fn();
      } else {
        unlisten = fn;
      }
    });

    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, [confirmDiscard, doc.changed, doc.path, handleSave]);

  useEffect(() => {
    if (view === "editor") {
      const instance = editorRef.current?.getInstance();
      // Reset content and keep cursor/scroll at先頭 by forcing cursor index 0.
      instance?.setMarkdown(doc.initialValue, 0);

      // Register custom command for mode toggle
      if (instance) {
        instance.addCommand('markdown', 'modeToggle', () => {
          toggleEditorMode();
          return true;
        });
        instance.addCommand('wysiwyg', 'modeToggle', () => {
          toggleEditorMode();
          return true;
        });
      }
    }
  }, [doc.initialValue, view, toggleEditorMode]);

  const onChange = () => {
    setDoc((prev) => {
      if (prev.changed) return prev;
      return { ...prev, changed: true };
    });
  };

  return (
    <div className="app-shell">

      {!booting && view === "home" && (
        <div className="home">
          <div className="home__card">
            <div className="brand">writo</div>
            <p className="home__lead">Markdownによるレポート作成エディタ</p>
            <button className="primary" onClick={handleNewDoc}>
              空白の文書を作成する
            </button>
          </div>
        </div>
      )}

      {!booting && view === "editor" && (
        <div className="editor">
          <div className="editor__body">
            <div className="editor__content">
              <ToastEditor
                ref={editorRef}
                initialValue={doc.initialValue}
                previewStyle="vertical"
                height="calc(100vh - 48px)"
                usageStatistics={false}
                plugins={plugins}
                autofocus={false}
                hideModeSwitch={true}
                toolbarItems={toolbarItems}
                onChange={onChange}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
