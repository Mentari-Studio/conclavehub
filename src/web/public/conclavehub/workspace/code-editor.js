/**
 * @fileoverview Built-in self-hosted Monaco Code Editor for ConclaveHub workspaces (Orca IDE parity).
 *
 * Features:
 * - Multi-tab open files strip with dirty indicators and unsaved-close confirmation
 * - Side-by-side Monaco Diff Editor (HEAD vs working copy)
 * - 4-tab sidebar: Files, Search (Cmd+Shift+F), Changes (commit all, or only the picked files), Requests (gh CLI)
 * - Ask agent: a question about the file or the selected lines, sent to #general for the workspace lead
 */
import { reloadOn } from '../events.js';
import { html, useEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api, errorText } from '../api.js';
import { uiConfirm } from '../modal.js';
import { ActionStatus, actionRequest, usePageAction } from '../page-controls.js';
import { Sheet } from '../settings-ui.js';
import { BASE, navigate } from '../router.js';

const enc = encodeURIComponent;

const EXT_LANG = {
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  json: 'json',
  css: 'css',
  scss: 'scss',
  html: 'html',
  htm: 'html',
  md: 'markdown',
  py: 'python',
  rs: 'rust',
  go: 'go',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  yml: 'yaml',
  yaml: 'yaml',
  sql: 'sql',
  xml: 'xml',
  svg: 'xml',
  kt: 'kotlin',
  java: 'java',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  hpp: 'cpp',
  dockerfile: 'dockerfile',
};

function languageForPath(relPath) {
  const lower = String(relPath || '').toLowerCase();
  const base = lower.split('/').pop() || '';
  if (base === 'dockerfile' || base.endsWith('.dockerfile')) return 'dockerfile';
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return 'plaintext';
  return EXT_LANG[base.slice(dot + 1)] || 'plaintext';
}

// Explorer icons after VS Code's Seti theme: a short coloured glyph per file type, a folder for folders.
const ICONS = [
  [/^(dockerfile|.*\.dockerfile)$/, '🐳', 'cobalt'],
  [/^\.git(ignore|attributes|modules)$/, 'git', 'error'],
  [/^package(-lock)?\.json$/, 'npm', 'error'],
  [/\.(ts|tsx|mts|cts)$/, 'TS', 'cobalt'],
  [/\.(js|jsx|mjs|cjs)$/, 'JS', 'amber'],
  [/\.json5?$/, '{}', 'amber'],
  [/\.(md|markdown|mdx)$/, 'M↓', 'info'],
  [/\.(css|scss|sass|less)$/, '#', 'violet'],
  [/\.html?$/, '<>', 'error'],
  [/\.py$/, 'py', 'cobalt'],
  [/\.(go|rs|java|c|h|cpp|hpp|rb|php|kt|swift)$/, '{ }', 'teal'],
  [/\.(sh|bash|zsh|fish)$/, '$', 'ok'],
  [/\.(ya?ml|toml|ini|env|conf|lock)$|^\.env/, '⚙', 'muted'],
  [/\.(png|jpe?g|gif|webp|svg|ico|avif)$/, '▣', 'violet'],
  [/^(license|licence)(\..*)?$/, '§', 'amber'],
];
export function fileIcon(name) {
  const lower = name.toLowerCase();
  const hit = ICONS.find(([re]) => re.test(lower));
  return hit ? { glyph: hit[1], tone: hit[2] } : { glyph: '≡', tone: 'muted' };
}

let monacoLoadPromise = null;
function loadMonaco() {
  if (window.monaco?.editor) return Promise.resolve(window.monaco);
  if (monacoLoadPromise) return monacoLoadPromise;
  monacoLoadPromise = new Promise((resolve) => {
    const vsBase = `${BASE}vendor/monaco/vs`;
    const finish = () => {
      if (!window.require) {
        resolve(null);
        return;
      }
      window.require.config({ paths: { vs: vsBase } });
      window.require(
        ['vs/editor/editor.main'],
        () => resolve(window.monaco ?? null),
        () => resolve(null)
      );
    };
    if (window.require) {
      finish();
      return;
    }
    const script = document.createElement('script');
    script.src = `${vsBase}/loader.js`;
    script.async = true;
    script.onload = finish;
    script.onerror = () => resolve(null);
    document.head.appendChild(script);
  });
  return monacoLoadPromise;
}

// Explorer rows as VS Code draws them: folders first, then files, each level sorted by name. A folder's
// children are listed only while it is open (all of them while a filter is typed).
export function explorerRows(files, openDirs, expandAll = false) {
  const root = { dirs: new Map(), files: [] };
  for (const f of files) {
    const parts = f.path.split('/');
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const key = parts.slice(0, i + 1).join('/');
      if (!node.dirs.has(key)) node.dirs.set(key, { name: parts[i], dirs: new Map(), files: [] });
      node = node.dirs.get(key);
    }
    node.files.push(f);
  }
  const rows = [];
  const walk = (node, depth) => {
    for (const [path, d] of [...node.dirs].sort((a, b) => a[1].name.localeCompare(b[1].name))) {
      const open = expandAll || openDirs.has(path);
      rows.push({ dir: true, path, name: d.name, depth, open });
      if (open) walk(d, depth + 1);
    }
    for (const f of [...node.files].sort((a, b) => a.path.localeCompare(b.path)))
      rows.push({ dir: false, path: f.path, name: f.path.split('/').pop(), depth, gitStatus: f.gitStatus });
  };
  walk(root, 0);
  return rows;
}

function Icon({ name, dir, open }) {
  if (dir)
    return html`<svg class="code-ico folder" width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
      <path d=${open ? 'M3 7V5h7l2 2h9v3H6l-3 9z M3 19l3-9h17l-3 9z' : 'M3 5h7l2 2h9v12H3z'} />
    </svg>`;
  const { glyph, tone } = fileIcon(name);
  return html`<span class=${'code-ico i-' + tone} aria-hidden="true">${glyph}</span>`;
}

const ACT = {
  changes: 'M12 4v8M8 8h8M8 17h8',
  edit: 'M4 20l1-4L16 5l3 3L8 19z',
  ask: 'M4 5h16v11H10l-4 4v-4H4z',
  remove: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13',
  preview: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6',
  save: 'M5 12.5l4.5 4.5L19 7.5',
};

/** One action on the open file: an icon and a word, all of them in one row on every screen. */
function FileAction({ icon, label, title, primary, ...rest }) {
  return html`<button
    type="button"
    class=${'code-act' + (primary ? ' primary' : '')}
    title=${title ?? label}
    ...${rest}
  >
    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d=${ACT[icon]} /></svg>
    <span>${label}</span>
  </button>`;
}

/** A changed file in the Changes panel, with the one button that moves it in or out of the next commit. */
function ChangedFile({ path, add, onOpen, onMove, disabled }) {
  const cut = path.lastIndexOf('/') + 1;
  return html`<div class="code-change">
    <button type="button" class="code-node" style="--depth:0" title=${path} onClick=${onOpen}>
      <${Icon} name=${path.slice(cut)} />
      <span class="code-file ellipsis min-0">${path.slice(cut)} <span class="meta">${path.slice(0, cut)}</span></span>
    </button>
    <button
      type="button"
      class="code-move"
      title=${add ? 'Add to the next commit' : 'Leave out of the next commit'}
      aria-label=${(add ? 'Add to the next commit: ' : 'Leave out of the next commit: ') + path}
      disabled=${disabled}
      onClick=${onMove}
    >
      ${add ? '+' : '−'}
    </button>
  </div>`;
}

export function WorkspaceCodeEditor({ ws, leadName, renderMarkdown }) {
  const [openDirs, setOpenDirs] = useState(() => new Set());
  const toggleDir = (path) =>
    setOpenDirs((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  const [files, setFiles] = useState([]);
  const [sideTab, setSideTab] = useState('files'); // files | search | git | prs
  // As in VS Code, the active activity button folds the side panel away; on a phone it floats over the
  // editor and folds once a file is opened.
  const narrow = () => matchMedia('(max-width: 768px)').matches;
  const [sideOpen, setSideOpen] = useState(true);
  const [filter, setFilter] = useState('');
  const [newFilePath, setNewFilePath] = useState('');
  const [creatingFile, setCreatingFile] = useState(false);

  // Multi-tab state: [{ path, content, savedContent }]
  const [openTabs, setOpenTabs] = useState([]);
  const [activePath, setActivePath] = useState('');
  // A file opened from search, git or a tab reveals itself in the tree.
  useEffect(() => {
    const parts = activePath.split('/').slice(0, -1);
    if (parts.length)
      setOpenDirs((prev) => new Set([...prev, ...parts.map((_, i) => parts.slice(0, i + 1).join('/'))]));
  }, [activePath]);
  const [viewMode, setViewMode] = useState('edit'); // edit | diff
  // Markdown opens rendered, like VS Code's preview; the toggle shows its source in the editor.
  const [mdSource, setMdSource] = useState(false);
  const isMd = languageForPath(activePath) === 'markdown' && !!renderMarkdown;
  const mode = viewMode === 'diff' ? 'diff' : isMd && !mdSource ? 'preview' : 'edit';
  const [diffHead, setDiffHead] = useState('');

  // Search / Git / PRs state
  const [searchQ, setSearchQ] = useState('');
  const [searchMatches, setSearchMatches] = useState([]);
  const [gitState, setGitState] = useState(null);
  const [commitMsg, setCommitMsg] = useState('');
  const [prState, setPrState] = useState(null);
  const [prTitle, setPrTitle] = useState('');
  const [prBody, setPrBody] = useState('');
  // The code to ask about: { text, label }; null = the question pop-up is closed.
  const [asking, setAsking] = useState(null);
  const [question, setQuestion] = useState('');
  const [searched, setSearched] = useState('');

  const [monacoReady, setMonacoReady] = useState(false);
  const [monacoFailed, setMonacoFailed] = useState(false);
  const editorRef = useRef(null);
  const diffEditorRef = useRef(null);
  const containerRef = useRef(null);
  const diffContainerRef = useRef(null);
  const pendingLineRef = useRef(null);
  const action = usePageAction();

  const activeTab = openTabs.find((t) => t.path === activePath) ?? null;
  const content = activeTab?.content ?? '';
  const dirty = !!activeTab && activeTab.content !== activeTab.savedContent;

  const updateTabContent = (path, nextVal) => {
    setOpenTabs((prev) => prev.map((t) => (t.path === path ? { ...t, content: nextVal } : t)));
  };

  const loadFiles = async () => {
    if (!ws?.id) return;
    const r = await api(`api/workspaces/${enc(ws.id)}/code/files`);
    if (r.ok) setFiles(Array.isArray(r.json?.data?.entries) ? r.json.data.entries : []);
  };

  const loadGit = async () => {
    if (!ws?.id) return;
    const r = await api(`api/workspaces/${enc(ws.id)}/code/git/status`);
    if (r.ok) setGitState(r.json?.data ?? null);
  };

  const isHtml = /\.html?$/i.test(activePath);

  const loadPrs = async () => {
    if (!ws?.id) return;
    const r = await api(`api/workspaces/${enc(ws.id)}/code/prs`);
    if (r.ok) setPrState(r.json?.data ?? null);
  };

  // Agents write files while the user looks: open tabs keep their text, only the lists follow.
  useEffect(() => {
    if (!ws?.id) return;
    return reloadOn(['agent:task', 'chat:message'], () => Promise.all([loadFiles(), loadGit()]), 3000);
  }, [ws?.id]);

  useEffect(() => {
    void loadFiles();
    void loadGit();
    const qs = new URLSearchParams(location.search);
    const reqFile = qs.get('file');
    const reqLine = Number(qs.get('line') || 0);
    if (reqFile && ws?.id) {
      void openFile(reqFile, Number.isFinite(reqLine) && reqLine > 0 ? reqLine : undefined);
    }
  }, [ws?.id]);

  useEffect(() => {
    if (sideTab === 'git') void loadGit();
    if (sideTab === 'prs') void loadPrs();
  }, [sideTab, ws?.id]);

  useEffect(() => {
    const onKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setSideTab('search');
        setSideOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const openFile = async (relPath, jumpLine = null) => {
    if (narrow()) setSideOpen(false);
    const existing = openTabs.find((t) => t.path === relPath);
    if (existing) {
      setActivePath(relPath);
      if (jumpLine) pendingLineRef.current = jumpLine;
      return;
    }
    const r = await api(`api/workspaces/${enc(ws.id)}/code/file-content?path=${enc(relPath)}`);
    if (!r.ok) {
      action.run('Open file', () => {
        throw new Error(errorText(r, 'Could not open file.'));
      });
      return;
    }
    const text = String(r.json?.data?.content ?? '');
    setOpenTabs((prev) => [...prev, { path: relPath, content: text, savedContent: text }]);
    setActivePath(relPath);
    if (jumpLine) pendingLineRef.current = jumpLine;
  };

  const closeTab = async (relPath) => {
    const tab = openTabs.find((t) => t.path === relPath);
    if (tab && tab.content !== tab.savedContent && !(await uiConfirm(`Close ${relPath} with unsaved changes?`))) return;
    setOpenTabs((prev) => {
      const next = prev.filter((t) => t.path !== relPath);
      if (activePath === relPath) setActivePath(next[next.length - 1]?.path ?? '');
      return next;
    });
  };

  const saveFile = () => {
    if (!activePath) return;
    const value = mode === 'edit' && editorRef.current ? editorRef.current.getValue() : content;
    const targetPath = activePath;
    void action.run(`Saving ${targetPath}…`, async () => {
      await actionRequest(
        `api/workspaces/${enc(ws.id)}/code/file-content`,
        { method: 'PUT', body: { path: targetPath, content: value } },
        'Could not save file.'
      );
      setOpenTabs((prev) =>
        prev.map((t) => (t.path === targetPath ? { ...t, content: value, savedContent: value } : t))
      );
      await Promise.all([loadFiles(), loadGit()]);
      return `Saved ${targetPath}.`;
    });
  };

  const saveRef = useRef(null);
  saveRef.current = saveFile;
  const activePathRef = useRef('');
  activePathRef.current = activePath;

  const createFile = (e) => {
    e.preventDefault();
    const rel = newFilePath.trim();
    if (!rel) return;
    void action.run(`Creating ${rel}…`, async () => {
      await actionRequest(
        `api/workspaces/${enc(ws.id)}/code/file`,
        { method: 'POST', body: { path: rel, content: '' } },
        'Could not create file.'
      );
      setNewFilePath('');
      setCreatingFile(false);
      await Promise.all([loadFiles(), loadGit()]);
      await openFile(rel);
      return `Created ${rel}.`;
    });
  };

  const deleteActiveFile = async () => {
    if (
      !activePath ||
      !(await uiConfirm('The file is deleted from this computer.', {
        title: `Delete ${activePath}?`,
        tone: 'warn',
        confirmText: 'Delete file',
      }))
    )
      return;
    const targetPath = activePath;
    void action.run(`Deleting ${targetPath}…`, async () => {
      await actionRequest(
        `api/workspaces/${enc(ws.id)}/code/file?path=${enc(targetPath)}`,
        { method: 'DELETE' },
        'Could not delete file.'
      );
      setOpenTabs((prev) => {
        const next = prev.filter((t) => t.path !== targetPath);
        setActivePath(next[next.length - 1]?.path ?? '');
        return next;
      });
      await Promise.all([loadFiles(), loadGit()]);
      return `Deleted ${targetPath}.`;
    });
  };

  const runSearch = (e) => {
    e.preventDefault();
    if (searchQ.trim().length < 2) return;
    void action.run('Searching workspace…', async () => {
      const r = await actionRequest(
        `api/workspaces/${enc(ws.id)}/code/search?q=${enc(searchQ.trim())}`,
        undefined,
        'Search failed.'
      );
      const list = Array.isArray(r.json?.data?.matches) ? r.json.data.matches : [];
      setSearchMatches(list);
      setSearched(searchQ.trim());
      return '';
    });
  };

  const toggleDiffMode = async () => {
    if (viewMode === 'diff') {
      setViewMode('edit');
      return;
    }
    if (!activePath) return;
    const r = await api(`api/workspaces/${enc(ws.id)}/code/git-diff?path=${enc(activePath)}`);
    setDiffHead(r.ok ? String(r.json?.data?.original ?? '') : '');
    setViewMode('diff');
  };

  /** The selected lines, or the start of the file when nothing is selected. */
  const askAgent = () => {
    if (!activePath) return;
    const model = mode === 'edit' ? editorRef.current?.getModel() : null;
    const sel = editorRef.current?.getSelection();
    const picked = model && sel && !sel.isEmpty();
    const text = picked ? model.getValueInRange(sel) : content.slice(0, 1500);
    setAsking({
      text: text.slice(0, 3000),
      label: picked ? `${activePath}:${sel.startLineNumber}-${sel.endLineNumber}` : activePath,
      about: picked
        ? sel.startLineNumber === sel.endLineNumber
          ? `Line ${sel.startLineNumber}`
          : `Lines ${sel.startLineNumber} to ${sel.endLineNumber}`
        : 'The start of the file. Select lines first to ask about those.',
    });
  };

  const sendQuestion = (e) => {
    e.preventDefault();
    if (!question.trim()) return;
    void action.run('Sending…', async () => {
      const mention = ws.lead ? `@${ws.lead} ` : '';
      const code = asking.text.trim() ? `\n\`\`\`${languageForPath(activePath)}\n${asking.text}\n\`\`\`` : '';
      await actionRequest(
        `api/workspaces/${enc(ws.id)}/channels/general/messages`,
        { method: 'POST', body: { text: `${mention}${question.trim()}\n\nAbout \`${asking.label}\`:${code}` } },
        'Could not send your question.'
      );
      setAsking(null);
      setQuestion('');
      return 'Sent. The answer comes in #general.';
    });
  };

  // Mount/update main Monaco edit instance
  useEffect(() => {
    if (mode !== 'edit' || !activePath || !containerRef.current) {
      if (mode !== 'edit') {
        editorRef.current?.dispose?.();
        editorRef.current = null;
      }
      return;
    }
    let cancelled = false;
    void loadMonaco().then((monaco) => {
      if (cancelled || !containerRef.current) return;
      if (!monaco?.editor) {
        setMonacoFailed(true);
        return;
      }
      if (!editorRef.current) {
        const isDark = document.documentElement.dataset.theme === 'dark';
        const ed = monaco.editor.create(containerRef.current, {
          value: content,
          language: languageForPath(activePath),
          theme: isDark ? 'vs-dark' : 'vs',
          automaticLayout: true,
          minimap: { enabled: false },
          fontSize: 13,
          lineNumbers: 'on',
          scrollBeyondLastLine: false,
          wordWrap: 'on',
        });
        ed.onDidChangeModelContent(() => {
          const curPath = activePathRef.current;
          if (curPath) updateTabContent(curPath, ed.getValue());
        });
        ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
          saveRef.current?.();
        });
        editorRef.current = ed;
      } else {
        const model = editorRef.current.getModel();
        if (model) {
          monaco.editor.setModelLanguage(model, languageForPath(activePath));
          if (model.getValue() !== content) model.setValue(content);
        }
      }
      if (pendingLineRef.current) {
        const ln = pendingLineRef.current;
        pendingLineRef.current = null;
        editorRef.current.revealLineInCenter(ln);
        editorRef.current.setPosition({ lineNumber: ln, column: 1 });
      }
      setMonacoReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, [activePath, mode]);

  // Mount/update Monaco side-by-side Diff Editor
  useEffect(() => {
    if (viewMode !== 'diff' || !activePath || !diffContainerRef.current) {
      diffEditorRef.current?.dispose?.();
      diffEditorRef.current = null;
      return;
    }
    let cancelled = false;
    void loadMonaco().then((monaco) => {
      if (cancelled || !diffContainerRef.current || !monaco?.editor) return;
      diffEditorRef.current?.dispose?.();
      const isDark = document.documentElement.dataset.theme === 'dark';
      const diffEd = monaco.editor.createDiffEditor(diffContainerRef.current, {
        theme: isDark ? 'vs-dark' : 'vs',
        automaticLayout: true,
        readOnly: true,
        renderSideBySide: true,
        fontSize: 13,
      });
      const lang = languageForPath(activePath);
      diffEd.setModel({
        original: monaco.editor.createModel(diffHead, lang),
        modified: monaco.editor.createModel(content, lang),
      });
      diffEditorRef.current = diffEd;
    });
    return () => {
      cancelled = true;
      diffEditorRef.current?.dispose?.();
      diffEditorRef.current = null;
    };
  }, [viewMode, activePath, diffHead]);

  useEffect(
    () => () => {
      editorRef.current?.dispose?.();
      editorRef.current = null;
      diffEditorRef.current?.dispose?.();
      diffEditorRef.current = null;
    },
    []
  );

  const q = filter.trim().toLowerCase();
  const visibleFiles = files.filter((f) => f.kind === 'file' && (!q || f.path.toLowerCase().includes(q)));

  const stagePaths = (paths, all = false) =>
    action.run('Adding…', async () => {
      await actionRequest(`api/workspaces/${enc(ws.id)}/code/git/stage`, {
        method: 'POST',
        body: all ? { all: true } : { paths },
      });
      await loadGit();
      await loadFiles();
      return '';
    });

  const unstagePaths = (paths) =>
    action.run('Leaving out…', async () => {
      await actionRequest(`api/workspaces/${enc(ws.id)}/code/git/unstage`, { method: 'POST', body: { paths } });
      await loadGit();
      return '';
    });

  const commitChanges = (e) => {
    e.preventDefault();
    if (!commitMsg.trim()) return;
    void action.run('Committing…', async () => {
      const git = `api/workspaces/${enc(ws.id)}/code/git`;
      // Nothing picked means everything, so a first commit needs no knowledge of staging.
      if (!gitState?.staged?.length) await actionRequest(`${git}/stage`, { method: 'POST', body: { all: true } });
      await actionRequest(
        `${git}/commit`,
        { method: 'POST', body: { message: commitMsg.trim() } },
        'Could not commit these changes.'
      );
      setCommitMsg('');
      await Promise.all([loadFiles(), loadGit()]);
      return 'Committed.';
    });
  };

  const createPr = (e) => {
    e.preventDefault();
    if (!prTitle.trim()) return;
    void action.run('Making the pull request…', async () => {
      const r = await actionRequest(
        `api/workspaces/${enc(ws.id)}/code/prs`,
        { method: 'POST', body: { title: prTitle.trim(), body: prBody.trim() } },
        'Push the branch first, and sign in to the GitHub CLI (`gh auth login`).'
      );
      setPrTitle('');
      setPrBody('');
      await loadPrs();
      return `Pull request made: ${r.json?.data?.url || 'done'}`;
    });
  };

  const SIDE = [
    ['files', 'Files', 'M4 4h6l2 2h8v14H4z'],
    ['search', 'Search', 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM21 21l-5-5'],
    [
      'git',
      'Changes',
      'M6 3v12M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9a9 9 0 0 1-9 9',
    ],
    ['prs', 'Requests', 'M6 3v18M18 21V9a3 3 0 0 0-3-3h-4M13 3l-3 3 3 3'],
  ];
  const changed = gitState?.isGitRepo
    ? [...(gitState.unstaged ?? []).map((f) => f.path), ...(gitState.untracked ?? [])]
    : [];
  const staged = gitState?.staged ?? [];
  const changeCount = new Set([...changed, ...staged.map((f) => f.path)]).size;
  const startNewFile = () => {
    setSideTab('files');
    setSideOpen(true);
    setCreatingFile(true);
  };
  const readme = files.find((f) => f.kind === 'file' && /^readme\.md$/i.test(f.path));
  // VS Code's layout: activity bar, side panel, tabs over the editor with a breadcrumb, status bar.
  return html`<div class=${sideOpen ? 'code-ws' : 'code-ws side-closed'}>
    <nav class="code-activity" role="tablist" aria-label="Editor sidebar" aria-orientation="vertical">
      ${SIDE.map(
        ([k, label, d]) =>
          html`<button
            key=${k}
            type="button"
            role="tab"
            aria-selected=${sideTab === k}
            title=${sideTab === k && sideOpen ? 'Hide ' + label : label}
            class=${sideTab === k && sideOpen ? 'on' : ''}
            onClick=${() => (sideTab === k ? setSideOpen(!sideOpen) : (setSideTab(k), setSideOpen(true)))}
          >
            <svg
              width="22"
              height="22"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.7"
              aria-hidden="true"
            >
              <path d=${d} />
            </svg>
            <span>${label}</span>
            ${k === 'git' &&
            changeCount > 0 &&
            html`<i class="code-count">${changeCount > 99 ? '99+' : changeCount}</i>`}
          </button>`
      )}
    </nav>

    <aside class="code-side">
      ${sideTab === 'files' &&
      html`<div class="code-side-top">
          <div class="code-line">
            <input
              type="search"
              aria-label="Find a file by name"
              placeholder="Find a file…"
              value=${filter}
              onInput=${(e) => setFilter(e.currentTarget.value)}
            />
            <button
              type="button"
              class="btn small"
              aria-expanded=${creatingFile}
              onClick=${() => setCreatingFile((v) => !v)}
            >
              New
            </button>
          </div>
          ${creatingFile &&
          html`<form class="code-line" onSubmit=${createFile}>
            <input
              class="mono"
              autofocus
              aria-label="Name of the new file"
              placeholder="folder/name.txt"
              value=${newFilePath}
              onInput=${(e) => setNewFilePath(e.currentTarget.value)}
              required
            />
            <button type="submit" class="btn small">Create</button>
          </form>`}
        </div>
        <div class="code-tree" role="tree" aria-label="Workspace files">
          ${explorerRows(visibleFiles, openDirs, !!q)
            .slice(0, 500)
            .map(
              (r) =>
                html`<button
                  key=${r.path}
                  type="button"
                  role="treeitem"
                  aria-expanded=${r.dir ? r.open : undefined}
                  class=${'code-node' + (r.dir ? ' dir' : '') + (activePath === r.path ? ' active' : '')}
                  style=${`--depth:${r.depth}`}
                  title=${r.path}
                  onClick=${() => (r.dir ? toggleDir(r.path) : openFile(r.path))}
                >
                  <span class="code-chev" aria-hidden="true">${r.dir ? (r.open ? '▾' : '▸') : ''}</span>
                  <${Icon} name=${r.name} dir=${r.dir} open=${r.open} />
                  <span class="code-file ellipsis min-0">${r.name}</span>
                  ${r.gitStatus && html`<span class="code-git">${r.gitStatus}</span>`}
                </button>`
            )}
        </div>
        ${visibleFiles.length === 0 &&
        html`<span class="meta code-side-note">${q ? 'No file has that name.' : 'No files yet.'}</span>`}`}
      ${sideTab === 'search' &&
      html`<div class="code-side-top">
          <form class="code-line" onSubmit=${runSearch}>
            <input
              type="search"
              aria-label="Search inside all files"
              placeholder="Search inside files…"
              value=${searchQ}
              onInput=${(e) => setSearchQ(e.currentTarget.value)}
            />
            <button type="submit" class="btn small" disabled=${searchQ.trim().length < 2}>Search</button>
          </form>
          <span class="meta" role="status"
            >${searched
              ? searchMatches.length
                ? `${searchMatches.length} ${searchMatches.length === 1 ? 'line has' : 'lines have'} "${searched}"`
                : `Nothing has "${searched}".`
              : 'Type at least 2 letters.'}</span
          >
        </div>
        ${searchMatches.map(
          (m, i) =>
            html`<button
              key=${`${m.path}:${m.line}:${i}`}
              type="button"
              class="code-match"
              title=${`${m.path}, line ${m.line}`}
              onClick=${() => openFile(m.path, m.line)}
            >
              <span class="code-file ellipsis min-0"
                >${m.path.split('/').pop()} <span class="meta">line ${m.line}</span></span
              >
              <span class="code-file ellipsis min-0 mono">${m.preview}</span>
            </button>`
        )}`}
      ${sideTab === 'git' &&
      (!gitState?.isGitRepo
        ? html`<p class="meta code-note">
            ${gitState ? 'This folder does not use Git, so there is no list of changes.' : 'Loading…'}
          </p>`
        : html`<form class="code-side-top" onSubmit=${commitChanges}>
              <textarea
                rows="2"
                aria-label="What did you change?"
                placeholder="What did you change?"
                value=${commitMsg}
                onInput=${(e) => setCommitMsg(e.currentTarget.value)}
              ></textarea>
              <button
                type="submit"
                class="btn small primary"
                disabled=${!!action.busy || !commitMsg.trim() || !changeCount}
              >
                ${staged.length ? `Commit ${staged.length} picked` : 'Commit all changes'}
              </button>
              <span class="meta"
                >${changeCount
                  ? 'A commit is a saved point you can go back to. Press + to commit only some files.'
                  : 'No changes since the last commit.'}</span
              >
            </form>
            ${staged.length > 0 &&
            html`<h3 class="code-group">In the next commit</h3>
              ${staged.map(
                (f) =>
                  html`<${ChangedFile}
                    key=${'s:' + f.path}
                    path=${f.path}
                    disabled=${!!action.busy}
                    onOpen=${() => openFile(f.path)}
                    onMove=${() => unstagePaths([f.path])}
                  />`
              )}`}
            ${changed.length > 0 &&
            html`<h3 class="code-group">Changed files</h3>
              ${changed.map(
                (path) =>
                  html`<${ChangedFile}
                    key=${'u:' + path}
                    path=${path}
                    add
                    disabled=${!!action.busy}
                    onOpen=${() => openFile(path)}
                    onMove=${() => stagePaths([path])}
                  />`
              )}`}`)}
      ${sideTab === 'prs' &&
      (!prState
        ? html`<p class="meta code-note">Loading…</p>`
        : !prState.available
          ? html`<p class="meta code-note">
              Pull requests ask others on GitHub to check your work before it is merged.<br /><br />Not available here:
              ${' ' + (prState.reason || 'the GitHub CLI (gh) is not set up on this computer.')}
            </p>`
          : html`<form class="code-side-top" onSubmit=${createPr}>
                <input
                  aria-label="Title of the new pull request"
                  placeholder="Title of a new pull request"
                  value=${prTitle}
                  onInput=${(e) => setPrTitle(e.currentTarget.value)}
                  required
                />
                <textarea
                  rows="2"
                  aria-label="What it changes"
                  placeholder="What it changes (optional)"
                  value=${prBody}
                  onInput=${(e) => setPrBody(e.currentTarget.value)}
                ></textarea>
                <button type="submit" class="btn small primary" disabled=${!!action.busy || !prTitle.trim()}>
                  Create pull request
                </button>
              </form>
              <h3 class="code-group">Open pull requests</h3>
              ${(prState.prs ?? []).map(
                (pr) =>
                  html`<a key=${pr.number} class="code-match" href=${pr.url} target="_blank" rel="noopener noreferrer">
                    <span class="code-file ellipsis min-0">${pr.title}</span>
                    <span class="meta">#${pr.number} · ${String(pr.state).toLowerCase()}</span>
                  </a>`
              )}
              ${(prState.prs ?? []).length === 0 && html`<p class="meta code-note">None.</p>`}`)}
    </aside>

    <section class="code-main">
      ${openTabs.length > 0 &&
      html`<div class="code-tabs" role="tablist" aria-label="Open files">
        ${openTabs.map(
          (tab) =>
            html`<div key=${tab.path} class=${'code-tab' + (tab.path === activePath ? ' on' : '')}>
              <button type="button" class="code-tab-name" onClick=${() => setActivePath(tab.path)} title=${tab.path}>
                <${Icon} name=${tab.path.split('/').pop()} />${tab.path.split('/').pop()}${tab.content !==
                tab.savedContent
                  ? html`<i class="code-dot" aria-label="unsaved"></i>`
                  : ''}
              </button>
              <button
                type="button"
                class="code-tab-x"
                aria-label=${`Close ${tab.path}`}
                onClick=${() => closeTab(tab.path)}
              >
                ×
              </button>
            </div>`
        )}
      </div>`}
      ${activePath &&
      html`<div class="code-crumbs">
        <span class="code-path mono">${activePath.split('/').join(' › ')}</span>
        <span class="code-actions">
          ${isHtml &&
          html`<${FileAction}
            icon="preview"
            label="Preview"
            onClick=${() => navigate(`/w/${enc(ws.id)}/preview?file=${enc(activePath)}`)}
          />`}
          ${isMd &&
          viewMode !== 'diff' &&
          html`<${FileAction}
            icon=${mdSource ? 'preview' : 'edit'}
            label=${mdSource ? 'Preview' : 'Edit'}
            onClick=${() => setMdSource(!mdSource)}
          />`}
          ${(gitState?.isGitRepo || viewMode === 'diff') &&
          html`<${FileAction}
            icon=${viewMode === 'diff' ? 'edit' : 'changes'}
            label=${viewMode === 'diff' ? 'Back to file' : 'Changes'}
            title=${viewMode === 'diff' ? 'Back to the file' : 'Compare with the last commit'}
            onClick=${toggleDiffMode}
          />`}
          <${FileAction}
            icon="ask"
            label="Ask agent"
            title="Ask an agent about this file or the lines you selected"
            disabled=${!!action.busy}
            onClick=${askAgent}
          />
          <${FileAction} icon="remove" label="Delete" disabled=${!!action.busy} onClick=${deleteActiveFile} />
          <${FileAction}
            icon="save"
            label=${dirty ? 'Save' : 'Saved'}
            title="Save (Ctrl+S)"
            primary
            disabled=${!!action.busy || !dirty}
            onClick=${saveFile}
          />
        </span>
      </div>`}
      <div class="code-editor">
        ${!activePath
          ? html`<div class="code-empty">
              <h2>Open a file to start</h2>
              <p>Pick one from the list, or start here. Your agents work on these same files.</p>
              <div class="pg-actions">
                ${readme &&
                html`<button type="button" class="btn" onClick=${() => openFile(readme.path)}>Open the README</button>`}
                <button type="button" class="btn" onClick=${startNewFile}>New file</button>
                <button type="button" class="btn" onClick=${() => (setSideTab('search'), setSideOpen(true))}>
                  Search in files
                </button>
              </div>
            </div>`
          : mode === 'diff'
            ? html`<div key="monaco-diff" ref=${diffContainerRef} class="code-host"></div>`
            : mode === 'preview'
              ? html`<div class="code-host code-md">${renderMarkdown(content)}</div>`
              : monacoFailed
                ? html`<textarea
                    class="mono code-host code-fallback"
                    value=${content}
                    onInput=${(e) => updateTabContent(activePath, e.currentTarget.value)}
                  ></textarea>`
                : html`<div
                    key="monaco-edit"
                    ref=${containerRef}
                    class="code-host"
                    data-ready=${monacoReady ? '1' : '0'}
                  ></div>`}
      </div>
    </section>

    <footer class="code-status">
      ${gitState?.branch && html`<span class="mono" title="The Git branch you are on">${gitState.branch}</span>`}
      <span class="grow"><${ActionStatus} action=${action} /></span>
      ${activePath && html`<span>${dirty ? 'Not saved yet' : 'Saved'}</span>`}
    </footer>
    ${asking &&
    html`<${Sheet} title=${`Ask ${leadName || 'your agents'}`} onClose=${() => setAsking(null)}>
      <form class="stack" onSubmit=${sendQuestion}>
        <div class="field">
          <label for="code-q">What do you want to know or change?</label>
          <textarea
            id="code-q"
            rows="3"
            placeholder="For example: what does this do?"
            value=${question}
            onInput=${(e) => setQuestion(e.currentTarget.value)}
          ></textarea>
        </div>
        <p class="meta">With your question: <code>${activePath}</code>. ${asking.about}</p>
        <${ActionStatus} action=${action} />
        <div class="pg-actions">
          <button class="btn primary" disabled=${!!action.busy || !question.trim()}>Send to #general</button>
        </div>
      </form>
    <//>`}
  </div>`;
}
